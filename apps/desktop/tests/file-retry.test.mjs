// SPDX-License-Identifier: MPL-2.0
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { mkdtemp, mkdir, readdir, readFile, writeFile, rename, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { createFileJobs } from '../file-jobs.mjs';
import { fileWaitMs } from '../file-channel.mjs';

const relay = fileURLToPath(new URL('../../../prototypes/dual-device-native/relay/peer.mjs', import.meta.url));

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'mouseroam-review-retry-'));
  const pairing = join(root,'pair');
  const directory = join(root,'inbox');
  const missing = join(root,'missing');
  const folder = join(root,'folder');
  const child = join(folder,'nested.txt');
  const file = join(root,'sample.txt');
  await Promise.all([mkdir(directory), mkdir(folder)]);
  await Promise.all([writeFile(child,'nested'), writeFile(file,'data')]);
  execFileSync(process.execPath, [relay, 'init', pairing]);
  const peers = {}, latest = {}, access = { host:true, guest:true, clipboard:true };
  const frames = [];
  for (const role of ['host','guest']) {
    const pair = JSON.parse(await readFile(join(pairing, role+'.json')));
    const peer = role === 'host' ? 'guest' : 'host';
    peers[role] = createFileJobs({ role, pair, address:'127.0.0.1', clipboardEnabled:true,
      allowFiles:() => access[role], allowClipboardReceive:() => access.clipboard, allowClipboardSend:() => access.clipboard,
      sendFrame(line) {
        assert.ok(!line.includes(root), 'the local destination path must not be sent');
        const frame = JSON.parse(line.slice(5));
        frames.push(frame);
        if (access.intercept?.(role, frame, () => peers[peer].onFrame(line))) return;
        if (frame.command === 'retry-native' && access.hold) {
          access.release = () => peers[peer].onFrame(line);
          return;
        }
        queueMicrotask(() => peers[peer].onFrame(line));
      },
      publish(task) { latest[role] = task; },
    });
    peers[role].setOnline(true);
  }
  t.after(() => { for (const peer of Object.values(peers)) peer.stop(); });
  const wait = async (id,state) => {
    const deadline = Date.now()+3000;
    while (![latest.host,latest.guest].every(item => item?.id === id && item.state === state)) {
      assert.ok(Date.now()<deadline,'transfer did not converge');
      await delay(5);
    }
  };
  async function reject(kind) {
    let task;
    if (kind === 'paste') {
      const {id} = await peers.host.copyClipboardBatch([file,folder]);
      task = peers.guest.pasteClipboard(id,missing);
    } else if (kind === 'batch') {
      task = await peers.host.previewBatch([folder,file]);
      await assert.rejects(peers.guest.commitDragItem(task.id,1,join(missing,'stage.tmp'),true),{reason:'destination'});
    } else {
      task = await peers.host.previewFile(file);
      await assert.rejects(peers.guest.commitDrag(task.id,join(missing,'promise.txt')),{reason:'destination'});
    }
    await wait(task.id,'failed');
    assert.equal(latest.guest.canRetry,true);
    assert.equal(latest.host.canRetry,undefined);
    const {id,retryReceipt} = latest.guest;
    return () => peers.guest.retry(id,directory,retryReceipt);
  }
  return {directory,child,file,folder,latest,peers,access,frames,wait,reject};
}

for (const kind of ['drag','batch','paste']) {
  test(kind+' retries only once in the newly chosen folder, preserving existing files', async t => {
    const {directory,latest,peers,wait,reject} = await fixture(t);
    const retry = await reject(kind);
    await writeFile(join(directory,'sample.txt'),'already here');
    const previous = latest.guest.id;
    assert.throws(() => peers.guest.retry(previous,directory,'0'.repeat(32)),{reason:'source'});
    await assert.rejects(peers.guest.retry(previous,undefined,latest.guest.retryReceipt),{reason:'destination'});
    const results = await Promise.allSettled([retry(),retry()]);
    assert.equal(results.filter(r => r.status==='fulfilled').length,1);
    const {id} = results.find(r => r.status==='fulfilled').value;
    assert.notEqual(id,previous);
    await wait(id,'completed');
    assert.throws(retry,{reason:'source'});
    assert.equal(await readFile(join(directory,'sample.txt'),'utf8'),'already here');
    assert.equal(await readFile(join(directory,'sample (2).txt'),'utf8'),'data');
    if(kind !== 'drag') assert.equal(await readFile(join(directory,'folder','nested.txt'),'utf8'),'nested');
    assert.equal((await readdir(directory)).length,kind === 'drag' ? 2 : 3);
  });
}

test('a changed child in an unrequested folder blocks the entire retry before any file is sent', async t => {
  const {reject,child,wait,directory,frames} = await fixture(t);
  const retry = await reject('batch');
  await writeFile(child,'edited');
  const {id} = await retry();
  await wait(id,'failed');
  assert.deepEqual(await readdir(directory),[]);
  assert.equal(frames.filter(item => item.command==='offer').length,1);
});

test('reconnect replays both the final stored item and the Explorer result of a batch', async t => {
  const {peers, access, file, child, directory, latest, wait} = await fixture(t);
  const {id} = await peers.host.previewBatch([file,child]);
  await peers.guest.commitDragItem(id, 0, join(directory,'stage-one'), true);
  let blocked = false;
  access.intercept = (role, frame) => {
    if (!blocked && role === 'guest' && frame.command === 'batch-stored') {
      blocked = true; // Break only the control connection after the separate file channel has committed.
      return true;
    }
  };
  await peers.guest.commitDragItem(id, 1, join(directory,'stage-two'), true);
  assert.ok(blocked);
  peers.host.setOnline(false);
  peers.guest.setOnline(false);
  peers.guest.reportShellDrop(id,true);
  assert.equal(latest.guest.state,'completed');
  peers.host.setOnline(true);
  peers.guest.setOnline(true);
  await wait(id,'completed');
  assert.equal(latest.host.filesCompleted,2);
  assert.equal((await readdir(directory)).length,2);
});

test('the first approved destination cannot be replaced between preflight and opening the file channel', async t => {
  const {peers, access, file, directory, wait} = await fixture(t);
  let deliver;
  const accepted=Promise.withResolvers();
  access.intercept=(role,frame,forward) => {
    if (role==='guest' && frame.command==='accept') {
      deliver=forward;
      accepted.resolve();
      return true;
    }
  };
  peers.guest.setReceiveDirectory(directory);
  const {id}=peers.host.submit(file);
  await accepted.promise;
  const original=directory+'-original';
  await rename(directory,original);
  await mkdir(directory);
  deliver();
  await wait(id,'failed');
  assert.deepEqual(await readdir(original),[]);
  assert.deepEqual(await readdir(directory),[]);
});

test('a selected symbolic link cannot expose another file, while parent directory aliases still work', async t => {
  const {peers, file, directory, wait, frames} = await fixture(t);
  const alias=file+'-link';
  try { await symlink(file,alias,'file'); }
  catch (error) {
    if (process.platform==='win32' && error.code==='EPERM') return t.skip('file symlinks unavailable');
    throw error;
  }
  await assert.rejects(peers.host.previewFile(alias),{reason:'source'});
  await assert.rejects(peers.host.copyClipboard(alias),{reason:'source'});
  assert.match(frames[0]?.id,/^[a-f0-9]{32}$/);
  assert.deepEqual(frames,[{command:'clipboard-rejected',id:frames[0].id,reason:'source'}]);
  assert.equal(peers.guest.clipboardState().file,null);
  assert.equal(peers.guest.clipboardState().failure.reason,'source');
  const parent=directory+'-link';
  await symlink(directory,parent,'junction');
  const throughAlias=join(parent,'synthetic.txt');
  await writeFile(throughAlias,'allowed');
  peers.guest.setReceiveDirectory(parent);
  const {id}=peers.host.submit(throughAlias);
  await wait(id,'completed');
  assert.equal(await readFile(join(directory,'synthetic (2).txt'),'utf8'),'allowed');
});

test('rejected clipboard replacement invalidates stale files, sends no local names and expires on the next copy',async t=>{
  const {peers,file,frames,directory}=await fixture(t);
  const {id}=await peers.host.copyClipboard(file);
  assert.equal(peers.guest.clipboardState().file.id,id);
  await assert.rejects(peers.host.copyClipboardBatch(Array(65).fill(file)),{reason:'limit'});
  const failure=peers.guest.clipboardState().failure;
  assert.deepEqual(frames.slice(-2),[{command:'clipboard-clear',id},
    {command:'clipboard-rejected',id:failure.id,reason:'limit'}]);
  for(const stale of [id,failure.id]) assert.throws(()=>peers.guest.pasteClipboard(stale,directory),{reason:'source'});
  const fresh=await peers.host.copyClipboard(file);
  assert.equal(peers.guest.clipboardState().failure,undefined);
  assert.equal(peers.guest.clipboardState().file.id,fresh.id);
  await assert.rejects(peers.host.copyClipboardBatch([],false,undefined,'source'),{reason:'source'});
  assert.equal(peers.guest.clipboardState().failure.reason,'source');
  assert.deepEqual(await readdir(directory),[]);
});

test('a direct native paste waits for the final result and can be cancelled while waiting for a single or batch offer',async t=>{
  const {peers,file,folder,latest,directory,access}=await fixture(t);
  access.intercept=(_,frame)=>frame.command==='clipboard-paste';
  for(const paths of [[file],[file,folder]]) {
    const {id}=await peers.host.copyClipboardBatch(paths);
    const pending=peers.guest.pasteClipboard(id,directory,undefined,{waitForCompletion:true});
    const task=latest.guest;
    assert.equal(task.directPaste,true);
    assert.equal(task.state,'waiting');
    assert.notEqual(task.id,id);
    peers.guest.cancel(task.id);
    await assert.rejects(pending,{reason:'cancelled'});
    assert.equal(latest.guest.state,'cancelled');
    assert.deepEqual(await readdir(directory),[]);
  }
});

for (const role of ['guest','host']) {
  test(`${role} refuses delayed item zero after cancellation, then permits a new paste and a direct send`,async t=>{
    const {peers,file,folder,latest,directory,access,frames,wait}=await fixture(t);
    const sender=role==='guest'?'host':'guest';
    const peer=peers[role];
    const fallback=directory+'-fallback';
    await mkdir(fallback);
    peer.setReceiveDirectory(fallback);
    const {id}=await peers[sender].copyClipboardBatch([file,folder]);
    let deliver, late;
    access.intercept=(from,frame,release)=>{
      if(from!==sender || frame.command!=='offer' || deliver) return false;
      late=frame;
      deliver=release;
      return true;
    };
    const paste=()=>peer.pasteClipboard(id,directory,undefined,{waitForCompletion:true});
    const pending=paste();
    const cancelled=latest[role].id;
    for(let i=0;!deliver && i<300;i++) await delay(10);
    assert.equal(late?.batch?.id,cancelled);
    assert.equal(late.batch.index,0);
    assert.equal(late.retry,1);
    peer.cancel(cancelled);
    await assert.rejects(pending,{reason:'cancelled'});
    await wait(cancelled,'cancelled');
    const count=frames.length;
    deliver();
    deliver();
    const legacy={...late};
    delete legacy.retry;
    peer.onFrame('file '+JSON.stringify(legacy));
    await delay(25);
    assert.equal(latest[role].state,'cancelled');
    assert.equal(peer.transferring(),false);
    assert.ok(!frames.slice(count).some(f=>['ready','accept'].includes(f.command)));
    const fresh=paste();
    deliver();
    let current;
    access.intercept=(from,frame,release)=>{
      if (from!==sender || frame.command!=='offer') return false;
      release();
      if (frame.batch.index===0) {
        current=frame;
        release(); // Same live job; a busy reply would abort the sender.
      } else {
        peer.onFrame('file '+JSON.stringify(current)); // Already stored item.
      }
      return true;
    };
    const transfer=await fresh;
    assert.notEqual(transfer.id,cancelled);
    await wait(transfer.id,'completed');
    assert.deepEqual(await readdir(fallback),[]);
    assert.equal(await readFile(join(directory,'folder','nested.txt'),'utf8'),'nested');
    access.intercept=undefined;
    const direct=peers[sender].submitBatch([file,folder]);
    await wait(direct.id,'completed');
    assert.equal(await readFile(join(fallback,'sample.txt'),'utf8'),'data');
    const first=frames.find(f=>f.command==='offer' && f.batch?.id===direct.id);
    peer.onFrame('file '+JSON.stringify(first));
    assert.equal(peer.transferring(),false);
    assert.equal(latest[role].state,'completed');
  });
}

test('timed out or disconnected paste cannot turn into a default-directory delivery',async t=>{
  const {peers,file,folder,latest,directory,access}=await fixture(t);
  const peer=peers.guest;
  peer.setReceiveDirectory(directory);
  access.intercept=(_,frame)=>frame.command==='clipboard-paste';
  const {id}=await peers.host.copyClipboardBatch([file,folder]);
  t.mock.timers.enable({apis:['setTimeout']});
  const pending=peer.pasteClipboard(id,directory,undefined,{waitForCompletion:true});
  const task=latest.guest;
  const expired=assert.rejects(pending,{reason:'transfer'});
  t.mock.timers.tick(fileWaitMs(task.total)+1);
  await expired;
  peer.setOnline(false);
  peer.setOnline(true);
  const offer={command:'offer',id:'1'.repeat(32),name:'late.bin',size:4,sha256:'2'.repeat(64),
    batch:{id:task.id,count:2,index:0,total:10}};
  peer.onFrame('file '+JSON.stringify(offer));
  assert.equal(peer.transferring(),false);
  peer.onFrame('file '+JSON.stringify({...offer,retry:1,batch:{...offer.batch,id:'3'.repeat(32)}}));
  assert.equal(peer.transferring(),false);
  assert.equal(latest.guest.state,'failed');
  assert.deepEqual(await readdir(directory),[]);
});

test('a batch returns a late capacity failure to the native paste request without leaving a partial file',async t=>{
  const {peers,file,folder,latest,directory}=await fixture(t);
  const {id}=await peers.host.copyClipboardBatch([file,folder]);
  const check=t.mock.method(fs,'statfs',async()=>({bavail:0n,bsize:4096n}));
  syncBuiltinESMExports();
  try {
    await assert.rejects(peers.guest.pasteClipboard(id,directory,undefined,{waitForCompletion:true}),{reason:'full'});
    assert.equal(latest.guest.reason,'full');
    assert.deepEqual(await readdir(directory),[]);
  } finally {check.mock.restore();syncBuiltinESMExports();}
});

test('stopping after the first receipt retains exactly the confirmed batch prefix',async t=>{
  const {peers,file,folder,latest,directory,access}=await fixture(t);
  const {id}=await peers.host.copyClipboardBatch([file,folder]);
  access.intercept=(side,frame)=>{
    if (side!=='guest' || frame.command!=='batch-stored') return false;
    queueMicrotask(()=>peers.guest.cancel(latest.guest.id));
    return true;
  };
  await assert.rejects(peers.guest.pasteClipboard(id,directory,undefined,{waitForCompletion:true}),{reason:'cancelled'});
  assert.deepEqual(await readdir(directory),['sample.txt']);
  assert.equal(await readFile(join(directory,'sample.txt'),'utf8'),'data');
  assert.equal(latest.guest.filesCompleted,1);
});

test('withdrawn file permissions reject the pending preview and clipboard before creating any file job', async t => {
  const {peers, access, file, directory, frames} = await fixture(t);
  const copy=await peers.host.copyClipboard(file);
  const drag=await peers.host.previewFile(file);
  access.guest=false;
  assert.throws(()=>peers.guest.commitDrag(drag.id,join(directory,'drop.txt')),{reason:'receive-disabled'});
  assert.throws(()=>peers.guest.pasteClipboard(copy.id,directory),{reason:'receive-disabled'});
  access.host=false;
  await assert.rejects(peers.host.copyClipboard(file),{reason:'receive-disabled'});
  assert.equal(frames.filter(f=>['offer','drag-commit','clipboard-paste'].includes(f.command)).length,0);
  assert.deepEqual(await readdir(directory),[]);
});

test('both sender roles recheck local permission before starting a pending file stream', async t => {
  const {peers, access, file, directory, latest, wait} = await fixture(t);
  for (const sender of ['host','guest']) {
    const receiver = sender === 'host' ? 'guest' : 'host';
    const confirmation = sender === 'host' ? 'accept' : 'ready';
    peers[receiver].setReceiveDirectory(directory);
    access.intercept = (role, frame) => {
      if (role === receiver && frame.command === confirmation) access[sender] = false;
    };
    const {id} = peers[sender].submit(file);
    await wait(id,'failed');
    assert.equal(latest[sender].reason,'receive-disabled');
    assert.deepEqual(await readdir(directory),[]);
    access[sender] = true;
  }
});

test('retries pin source, receiving directory, permissions, clipboard selection and live link', async t => {
  const {reject,access,latest,directory,file,wait,peers,frames} = await fixture(t);
  let retry = await reject('drag');
  access.guest = false;
  await assert.rejects(retry(),{reason:'receive-disabled'});
  access.guest = true;
  access.host = false;
  const refused = await retry();
  await delay(0);
  assert.equal(latest.guest.id, refused.id);
  assert.equal(latest.guest.state,'failed');
  assert.notEqual(latest.host.id, refused.id);
  access.host = true;
  retry = await reject('paste');
  access.clipboard = false;
  await assert.rejects(retry(),{reason:'receive-disabled'});
  access.clipboard = true;
  await peers.host.copyClipboard(file);
  assert.throws(retry,{reason:'source'});
  retry = await reject('drag');
  peers.guest.setOnline(false);
  peers.guest.setOnline(true);
  assert.throws(retry,{reason:'source'});
  retry = await reject('drag');
  await writeFile(file,'replaced');
  await wait((await retry()).id,'failed');
  assert.equal(latest.guest.reason,'source');
  retry = await reject('drag');
  const previous = directory+'-before';
  // Swap the folder after confirmation but before receiving the new offer.
  access.hold = true;
  const { id } = await retry();
  await rename(directory,previous);
  await mkdir(directory);
  access.release();
  await wait(id,'failed');
  assert.equal(latest.guest.reason,'destination');
  assert.deepEqual(await readdir(previous),[]);
  assert.deepEqual(await readdir(directory),[]);
  assert.equal(frames.filter(item => item.command==='retry-native').length,3);
});
