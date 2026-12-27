// SPDX-License-Identifier: MPL-2.0
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, readdir, readFile, writeFile, rename, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { createFileJobs } from '../file-jobs.mjs';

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
  assert.deepEqual(frames,[]);
  const parent=directory+'-link';
  await symlink(directory,parent,'junction');
  const throughAlias=join(parent,'synthetic.txt');
  await writeFile(throughAlias,'allowed');
  peers.guest.setReceiveDirectory(parent);
  const {id}=peers.host.submit(throughAlias);
  await wait(id,'completed');
  assert.equal(await readFile(join(directory,'synthetic (2).txt'),'utf8'),'allowed');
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
