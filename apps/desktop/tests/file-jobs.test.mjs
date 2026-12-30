// SPDX-License-Identifier: MPL-2.0
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { createHash, randomBytes } from 'node:crypto';
import fs, { mkdir, mkdtemp, readFile, readdir, realpath, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { createConnection, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { createFileJobs } from '../file-jobs.mjs';

test('copying a mixed selection opens no file and does not enumerate even one directory', async t => {
  const root = await mkdtemp(join(tmpdir(),'mouseroam-review-copy-'));
  const file = join(root,'sample.bin');
  const folder = join(root,'folder');
  await mkdir(folder);
  await writeFile(file,'abc');
  await writeFile(join(folder,'hidden.bin'),'content');
  const frames = [];
  const source = createFileJobs({role:'host',clipboardEnabled:true,
    sendFrame:line=>frames.push(JSON.parse(line.slice(5))),publish:()=>assert.fail('transfer during copy')});
  source.setOnline(true);
  const opened=t.mock.method(fs,'open');
  const walked=t.mock.method(fs,'readdir');
  syncBuiltinESMExports();
  try {
    await source.copyClipboard(folder);
    await source.copyClipboardBatch([file,folder]);
    assert.equal(walked.mock.callCount(),0);
    assert.equal(opened.mock.callCount(),0);
    assert.deepEqual(frames.map(f=>f.command),['clipboard-file','clipboard-clear','clipboard-batch',
      'clipboard-batch-item','clipboard-batch-item']);
    assert.equal(frames[0].folder,true);
    assert.equal(frames[0].size,0);
    assert.equal(frames[2].total,3);
    assert.equal(frames[4].size,0);
    assert.equal(frames[4].folder,true);
    assert.ok(!JSON.stringify(frames).includes('hidden.bin'));
  } finally {
    source.stop();
    walked.mock.restore();
    opened.mock.restore();
    syncBuiltinESMExports();
  }
});

test('deferred directory sizes cannot be used to substitute a file or change the batch bounds',async()=>{
  const id='a'.repeat(32);
  let state, pending;
  const peer=createFileJobs({role:'host',clipboardEnabled:true,
    sendFrame:line=>{const m=JSON.parse(line.slice(5));if(m.command==='clipboard-paste')pending=m.id;},
    publish:s=>{state=s;}});
  peer.setOnline(true);
  const frame=(command,fields)=>peer.onFrame('file '+JSON.stringify({command,id,...fields}));
  try{
    const folder={name:'dir',folder:true,size:0};
    for (const change of [{name:'renamed',folder:true,size:6},{folder:false,size:6},{folder:true,size:5}]){
      frame('clipboard-file',folder);
      const paste=peer.pasteClipboard(id,tmpdir());
      frame('offer',{id:pending,native:true,...folder,...change,sha256:'a'.repeat(64)});
      await assert.rejects(paste,{reason:'source'});
    }
    for(const total of [8,Math.floor(Number.MAX_SAFE_INTEGER/2)+4]){
      frame('clipboard-batch',{count:2,total:3});
      frame('clipboard-batch-item',{index:0,name:'plain',size:3});
      frame('clipboard-batch-item',{index:1,...folder});
      const paste=peer.pasteClipboard(id,tmpdir());
      frame('offer',{id:'b'.repeat(32),name:'plain',size:3,sha256:'a'.repeat(64),batch:{id:paste.id,index:0,count:2,total}});
      assert.equal(state.state,'failed');
      assert.equal(state.reason,total===8?'source':'limit');
      assert.equal(state.filesCompleted,0);
    }
  }finally{peer.stop();}
});

test('cancelled preparation sends no offer and releases the transfer slot', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'crossscreen-file-cancel-'));
  const path = join(directory, 'sample.txt');
  await writeFile(path, 'synthetic file');
  const frames = [];
  const tasks = [];
  const jobs = createFileJobs({ role: 'host', sendFrame: (line) => frames.push(JSON.parse(line.slice(5))),
    publish: (task) => tasks.push(task) });
  jobs.setOnline(true);
  const { id } = jobs.submit(path);
  assert.throws(() => jobs.cancel(undefined), { reason: 'source' });
  jobs.onFrame(`file ${JSON.stringify({ command: 'batch-stored', id })}`);
  assert.equal(tasks.at(-1).state, 'preparing');
  jobs.cancel(id);
  jobs.setOnline(false);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(frames, [{ command: 'fail', id, reason: 'cancelled' }]);
  assert.deepEqual(tasks.map((task) => task.state), ['preparing', 'cancelled']);
  assert.throws(() => jobs.submit(path), { reason: 'offline' });
});

for (const stage of ['opening', 'reading']) {
  test(`clipboard paste releases both ends if the source stalls while ${stage}`, async (t) => {
    const directory = await mkdtemp(join(tmpdir(), 'crossscreen-clipboard-stall-'));
    const path = join(directory, 'source.zip');
    await writeFile(path, 'synthetic archive');
    const originalOpen = fs.open;
    const schedule = globalThis.setTimeout;
    let onSourceTimeout;
    const timer = t.mock.method(globalThis, 'setTimeout', (callback, ms, ...args) => {
      if (ms !== 15_000) return schedule(callback, ms, ...args);
      onSourceTimeout = () => callback(...args);
      return schedule(callback, ms, ...args);
    });
    const blocked = Promise.withResolvers();
    const entered = Promise.withResolvers();
    const closed = Promise.withResolvers();
    const offered = Promise.withResolvers();
    let simulateStall = true;
    const frames = [];
    let senderState;
    let receiverState;
    let source;
    let receiver;
    const opener = t.mock.method(fs, 'open', async (name, ...options) => {
      const openSource = () => originalOpen(name, ...options);
      if (name !== path || !simulateStall) return openSource();
      if (stage === 'opening') {
        entered.resolve();
        await blocked.promise;
      }
      const file = await openSource();
      return {
        stat: () => file.stat(),
        async read(...args) {
          entered.resolve();
          await blocked.promise;
          return file.read(...args);
        },
        async close() {
          await file.close();
          closed.resolve();
        },
      };
    });
    syncBuiltinESMExports();
    try {
      source = createFileJobs({ role: 'guest', clipboardEnabled: true,
        sendFrame(line) {
          const frame = JSON.parse(line.slice(5));
          frames.push(frame);
          if (frame.command === 'offer') offered.resolve(frame);
          else queueMicrotask(() => receiver.onFrame(line));
        },
        publish(task) { senderState = task; } });
      receiver = createFileJobs({ role: 'host', clipboardEnabled: true,
        sendFrame: (line) => queueMicrotask(() => source.onFrame(line)),
        publish(task) { receiverState = task; } });
      source.setOnline(true);
      receiver.setOnline(true);
      const { id: selection } = await source.copyClipboard(path);
      const paste = receiver.pasteClipboard(selection, directory);
      const rejected = assert.rejects(paste, { reason: 'source' });
      await entered.promise;
      assert.equal(senderState.state, 'preparing');
      assert.equal(typeof onSourceTimeout, 'function');
      onSourceTimeout();
      await rejected;
      assert.equal(senderState.sourceStall, stage);
      assert.equal(receiverState.state, 'failed');
      assert.equal(receiverState.id, senderState.id);
      assert.deepEqual(frames.map(({ command }) => command), ['clipboard-file', 'fail']);

      simulateStall = false;
      const retry = source.submit(path);
      assert.equal((await offered.promise).id, retry.id);
      blocked.resolve();
      await closed.promise;
      assert.equal(frames.filter(({ command }) => command === 'offer').length, 1);
    } finally {
      source?.stop();
      receiver?.stop();
      blocked.resolve();
      opener.mock.restore();
      timer.mock.restore();
      syncBuiltinESMExports();
    }
  });
}

test('retries a rejected desktop send once with the original file identity', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'crossscreen-send-retry-'));
  const first = join(directory, 'first.txt');
  const second = join(directory, 'second.txt');
  await writeFile(first, 'first');
  await writeFile(second, 'second');
  const offers = [];
  let state;
  const jobs = createFileJobs({ role: 'host', publish(task) { state = task; }, sendFrame(line) {
    const frame = JSON.parse(line.slice(5));
    if (frame.command === 'offer') offers.push(frame);
  } });
  async function waitFor(expected) {
    const deadline = Date.now() + 3000;
    while (state.state !== expected) {
      assert.ok(Date.now() < deadline);
      await delay(15);
    }
  }
  const reject = (reason) => jobs.onFrame(`file ${JSON.stringify({ command: 'fail', id: offers.at(-1).id, reason })}`);
  try {
    jobs.setOnline(true);
    const single = jobs.submit(first);
    await waitFor('waiting');
    reject('receive-disabled');
    assert.equal(state.canRetry, true);
    assert.throws(() => jobs.retry('0'.repeat(32)), { reason: 'source' });
    const retry = jobs.retry(single.id);
    await waitFor('waiting');
    assert.notEqual(retry.id, single.id);
    assert.equal(offers[0].sha256, offers[1].sha256);
    assert.throws(() => jobs.retry(single.id), { reason: 'source' });
    reject('transfer');
    assert.equal(state.canRetry, undefined, 'an ambiguous delivery must not be offered again');

    const batch = jobs.submitBatch([first, second]);
    await waitFor('waiting');
    reject('busy');
    assert.equal(state.canRetry, true);
    await writeFile(second, 'changed file');
    const previouslyOffered = offers.length;
    jobs.retry(batch.id);
    await waitFor('failed');
    assert.equal(state.reason, 'source');
    assert.equal(offers.length, previouslyOffered, 'a changed selection must fail before the first offer');
  } finally { jobs.stop(); }
});

test('preflights the whole batch, retries only before acceptance and uses the newly selected inbox',
  { timeout: 10000 }, async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'crossscreen-capacity-'));
    const pairing = join(root, 'pair');
    const relay = fileURLToPath(new URL('../../../prototypes/dual-device-native/relay/peer.mjs', import.meta.url));
    execFileSync(process.execPath, [relay, 'init', pairing]);
    const inbox = join(root, 'inbox'), replacement = join(root, 'replacement');
    await Promise.all([mkdir(inbox), mkdir(replacement)]);
    const files = [join(root, 'first.txt'), join(root, 'second.txt')];
    await Promise.all([writeFile(files[0], '1234'), writeFile(files[1], '567890')]);
    const blocked = await realpath(inbox);
    const notices = [];
    const jobs = {};
    const latest = {};
    for (const role of ['host', 'guest']) {
      const pair = JSON.parse(await readFile(join(pairing, role + '.json')));
      jobs[role] = createFileJobs({ role, pair, address: '127.0.0.1', receiveDirectory: inbox,
        sendFrame(line) {
          if (role === 'guest') notices.push(JSON.parse(line.slice(5)));
          queueMicrotask(() => jobs[role === 'host' ? 'guest' : 'host'].onFrame(line));
        },
        publish(state) { latest[role] = state; } });
      jobs[role].setOnline(true);
    }
    const wait = async (id, state) => {
      const deadline = Date.now() + 2500;
      while (![latest.host, latest.guest].every(item => item?.id === id && item.state === state)) {
        assert.ok(Date.now() < deadline, 'transfer status did not converge');
        await delay(10);
      }
    };
    let available = 9n;
    const readStats = fs.statfs;
    const capacity = t.mock.method(fs, 'statfs', async (directory, opts) => {
      if (directory !== blocked) return readStats(directory, opts);
      if (available === null) throw new Error('not mounted');
      return { bsize: 1n, bavail: available };
    });
    syncBuiltinESMExports();
    try {
      const first = jobs.host.submitBatch(files);
      await wait(first.id, 'failed');
      assert.equal(latest.guest.filesCompleted, 0);
      assert.equal(latest.host.reason, 'full');
      assert.equal(latest.host.canRetry, true);
      assert.deepEqual(notices, [{ command: 'batch-fail', id: first.id, reason: 'destination', detail: 'full' }]);
      assert.deepEqual(await readdir(inbox), []);
      available = null;
      const next = jobs.host.retry(first.id);
      await wait(next.id, 'failed');
      assert.equal(latest.guest.reason, 'capacity-unknown');
      assert.equal(latest.host.reason, 'capacity-unknown');
      assert.equal(latest.host.canRetry, true);
      jobs.guest.setReceiveDirectory(replacement);
      const retry = jobs.host.retry(next.id);
      await wait(retry.id, 'completed');
      assert.deepEqual(await readdir(inbox), []);
      assert.equal(await readFile(join(replacement, 'first.txt'), 'utf8'), '1234');
      assert.equal(await readFile(join(replacement, 'second.txt'), 'utf8'), '567890');

      jobs.guest.setReceiveDirectory(inbox);
      // Space disappears between the acceptance and the actual data stream.
      available = 0n;
      capacity.mock.mockImplementationOnce(async () => ({ bsize: 1n, bavail: 4n }));
      const last = jobs.host.submit(files[0]);
      await wait(last.id, 'failed');
      assert.equal(latest.guest.reason, 'full');
      assert.equal(latest.host.canRetry, undefined);
      assert.throws(() => jobs.host.retry(last.id), { reason: 'source' });
      assert.deepEqual(await readdir(inbox), []);
    } finally {
      jobs.host.stop();
      jobs.guest.stop();
      capacity.mock.restore();
      syncBuiltinESMExports();
    }
  });

test('a source cancellation rejects a native commit already in flight', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'crossscreen-drag-cancel-'));
  const path = join(directory, 'sample.txt');
  await writeFile(path, 'synthetic file');
  const fromSource = [];
  const fromReceiver = [];
  const source = createFileJobs({ role: 'host', sendFrame: (line) => fromSource.push(line), publish() {} });
  const receiver = createFileJobs({ role: 'guest', sendFrame: (line) => fromReceiver.push(line), publish() {} });
  source.setOnline(true);
  receiver.setOnline(true);

  const { id } = await source.previewFile(path);
  receiver.onFrame(fromSource.shift());
  const pending = receiver.commitDrag(id, join(directory, 'destination.txt'));
  const rejected = assert.rejects(pending, { reason: 'cancelled' });
  source.cancelDrag(id);
  source.onFrame(fromReceiver.shift());
  assert.deepEqual(fromSource.map((line) => JSON.parse(line.slice(5)).command), ['drag-cancel', 'fail']);
  receiver.onFrame(fromSource[0]);
  await rejected;
  assert.equal(receiver.nativePreview(), null);
});

test('an armed edge preview briefly keeps its slot after leaving before a retry can succeed', async () => {
  const folder = await mkdtemp(join(tmpdir(), 'crossscreen-drag-reentry-'));
  const path = join(folder, 'sample.txt');
  await writeFile(path, 'file dragged across the edge');
  const commands = [];
  const source = createFileJobs({ role: 'host', sendFrame() {}, publish() {},
    nativeControl: (line) => commands.push(line) });
  source.setOnline(true);
  try {
    const first = await source.previewFile(path, true);
    source.onFrame(`file ${JSON.stringify({ command: 'drag-ready', id: first.id })}`);
    assert.equal(commands.at(-1), `drag-arm outgoing ${first.id}`);
    source.leaveEdge(first.id);
    await assert.rejects(source.previewFile(path, true), { reason: 'busy' });

    const deadline = Date.now() + 1000;
    while (commands.at(-1) !== `drag-disarm ${first.id}`) {
      assert.ok(Date.now() < deadline, 'previous preview did not release its slot');
      await delay(20);
    }
    const next = await source.previewFile(path, true);
    assert.notEqual(next.id, first.id);
  } finally {
    source.stop();
  }
});

test('a clipboard batch becomes available only after its complete manifest and accepts only that selection', () => {
  let state;
  const receiver = createFileJobs({ role: 'host', clipboardEnabled: true, sendFrame() {},
    publish(task) { state = task; } });
  const id = 'a'.repeat(32);
  const frame = (command, fields) => receiver.onFrame(`file ${JSON.stringify({ command, id, ...fields })}`);
  receiver.setOnline(true);
  try {
    frame('clipboard-batch', { count: 2, total: 3 });
    frame('clipboard-batch-item', { index: 0, name: '第一.txt', size: 3 });
    assert.deepEqual(receiver.clipboardState(), { enabled: true, file: null });
    frame('clipboard-batch-item', { index: 0, name: '第二.txt', size: 0 });
    frame('clipboard-batch-item', { index: 1, name: '第二.txt', size: 0 });
    assert.equal(receiver.clipboardState().file, null);
    frame('clipboard-batch', { count: 2, total: 3 });
    frame('clipboard-batch-item', { index: 0, name: '第一.txt', size: 3 });
    frame('clipboard-batch-item', { index: 1, name: '第二.txt', size: 0 });
    assert.deepEqual(receiver.clipboardState().file, { id, name: '第一.txt', size: 3, count: 2 });
    const { id: pasteId } = receiver.pasteClipboard(id, tmpdir());
    frame('offer', { id: 'b'.repeat(32), name: '非本次选区.txt', size: 3, sha256: '0'.repeat(64),
      batch: { id: pasteId, index: 0, count: 2, total: 3 } });
    assert.equal(state.state, 'failed');
    assert.equal(state.reason, 'source');
    assert.equal(state.filesCompleted, 0);
    frame('clipboard-clear', {});
    assert.throws(() => receiver.pasteClipboard(id, tmpdir()), { reason: 'source' });
  } finally {
    receiver.stop();
  }
});

test('a batch preserves completed files when a later source changes or the receiver cancels', { timeout: 10000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'crossscreen-batch-'));
  const pairing = join(root, 'pair');
  const relay = fileURLToPath(new URL('../../../prototypes/dual-device-native/relay/peer.mjs', import.meta.url));
  execFileSync(process.execPath, [relay, 'init', pairing]);
  const address = '127.0.0.1';
  for (const cancel of [false, true]) {
    const inbox = join(root, cancel ? 'cancelled' : 'failed');
    const first = join(root, 'first.txt');
    const second = join(root, 'second.txt');
    await mkdir(inbox);
    await writeFile(first, 'first');
    await writeFile(second, 'second');
    let host;
    let guest;
    let senderState;
    let receiverState;
    let interrupted = false;
    const terminal = cancel ? 'cancelled' : 'failed';
    const hostPair = JSON.parse(await readFile(join(pairing, 'host.json')));
    const guestPair = JSON.parse(await readFile(join(pairing, 'guest.json')));
    host = createFileJobs({ role: 'host', pair: hostPair, address,
      sendFrame: (line) => queueMicrotask(() => guest.onFrame(line)),
      publish: (state) => { senderState = state; } });
    guest = createFileJobs({ role: 'guest', pair: guestPair, address, receiveDirectory: inbox,
      sendFrame: (line) => queueMicrotask(() => host.onFrame(line)),
      publish(state) {
        receiverState = state;
        if (!interrupted && state.state === 'waiting' && state.filesCompleted === 1) {
          interrupted = true;
          if (cancel) queueMicrotask(() => guest.cancel(state.id));
          else writeFileSync(second, 'second file changed after selection');
        }
      } });
    try {
      host.setOnline(true);
      guest.setOnline(true);
      const { id } = host.submitBatch([first, second]);
      const deadline = Date.now() + 4000;
      while (senderState?.state !== terminal || receiverState?.state !== terminal) {
        assert.ok(Date.now() < deadline, JSON.stringify({ senderState, receiverState }));
        await delay(20);
      }
      assert.equal(senderState.id, id);
      assert.equal(receiverState.id, id);
      assert.equal(receiverState.filesCompleted, 1);
      assert.equal(senderState.filesCompleted, 1);
      assert.deepEqual(await readdir(inbox), ['first.txt']);
      assert.equal(await readFile(join(inbox, 'first.txt'), 'utf8'), 'first');
    } finally {
      host.stop();
      guest.stop();
    }
  }
});

for (const sender of ['host', 'guest']) {
  test(`recovers a ${sender}-initiated job after both connections are interrupted`, { timeout: 12000 }, async () => {
    const root = await mkdtemp(join(tmpdir(), 'crossscreen-control-resume-'));
    const pairDir = join(root, 'pair');
    const inbox = join(root, 'inbox');
    await mkdir(inbox);
    const relay = fileURLToPath(new URL('../../../prototypes/dual-device-native/relay/peer.mjs', import.meta.url));
    execFileSync(process.execPath, [relay, 'init', pairDir]);
    const address = '127.0.0.1';
    const name = '双连接续传.bin';
    const file = join(root, name);
    const body = randomBytes(2 * 1024 * 1024 + 1);
    await writeFile(file, body);
    const jobs = {};
    const states = { host: [], guest: [] };
    const revealPaths = { host: [], guest: [] };
    let targetPort;
    let dataSockets = [];
    let connections = 0;
    let online = true;
    let cutoff;
    let restored;
    const proxy = createServer({ allowHalfOpen: true }, (client) => {
      if (!online) {
        client.destroy();
        return;
      }
      connections += 1;
      const target = createConnection({ port: targetPort, host: address, allowHalfOpen: true });
      dataSockets = [client, target];
      for (const [socket, peer] of [[client, target], [target, client]]) {
        socket.on('error', () => peer.destroy());
      }
      client.pipe(target).pipe(client);
    });
    try {
      await new Promise((resolve, reject) => {
        proxy.once('error', reject);
        proxy.listen(0, address, resolve);
      });
      for (const role of ['host', 'guest']) {
        const peer = role === 'host' ? 'guest' : 'host';
        const pair = JSON.parse(await readFile(join(pairDir, `${role}.json`)));
        jobs[role] = createFileJobs({ role, address, pair, receiveDirectory: inbox,
          sendFrame(line) {
            if (!online) return;
            const frame = JSON.parse(line.slice(5));
            if (frame.command === 'ready') {
              targetPort = frame.port;
              frame.port = proxy.address().port;
              line = `file ${JSON.stringify(frame)}`;
            }
            queueMicrotask(() => { if (online) jobs[peer].onFrame(line); });
          },
          publish(task, location) {
            states[role].push(task);
            if (location) revealPaths[role].push(location);
            if (cutoff === undefined && task.direction === 'incoming' && task.state === 'receiving'
              && task.bytes > 0 && task.bytes < task.total) {
              cutoff = task.bytes;
              online = false;
              for (const job of Object.values(jobs)) job.setOnline(false);
              for (const socket of dataSockets) socket.destroy();
              restored = delay(1000).then(() => {
                online = true;
                for (const job of Object.values(jobs)) job.setOnline(true);
              });
            }
          },
        });
      }
      for (const job of Object.values(jobs)) job.setOnline(true);
      const { id } = jobs[sender].submit(file);
      const deadline = Date.now() + 10000;
      while (Object.values(states).some((items) => items.at(-1)?.state !== 'completed')) {
        for (const items of Object.values(states)) assert.notEqual(items.at(-1)?.state, 'failed', JSON.stringify(items.at(-1)));
        assert.ok(Date.now() < deadline, 'file job did not finish after control recovery');
        await delay(20);
      }
      await restored;
      assert.ok(cutoff > 0);
      assert.equal(connections, 2, 'the same data endpoint should be used exactly once again');
      for (const items of Object.values(states)) {
        assert.ok(items.some((task) => task.id === id && task.recovering));
        assert.equal(items.at(-1).id, id);
        assert.equal(items.at(-1).bytes, body.length);
        assert.equal(items.at(-1).recovering, false);
      }
      assert.deepEqual(await readFile(join(inbox, name)), body);
      assert.deepEqual(await readdir(inbox), [name]);
      assert.deepEqual(revealPaths[sender], []);
      assert.deepEqual(revealPaths[sender === 'guest' ? 'host' : 'guest'], [await realpath(inbox)]);
    } finally {
      await restored;
      for (const job of Object.values(jobs)) job.stop();
      for (const socket of dataSockets) socket.destroy();
      proxy.close();
    }
  });
}

test('native return drag needs an armed matching file and disarms on disconnect', async () => {
  const commands = [], frames = [];
  const receiver = createFileJobs({role:'host', sendFrame:line=>frames.push(JSON.parse(line.slice(5))),
    nativeControl:line=>commands.push(line), publish(){}});
  const id = 'c'.repeat(32);
  receiver.setOnline(true);
  try {
    receiver.onFrame('file '+JSON.stringify({command:'drag-preview', id, name:'sample.txt', size:12, handoff:true}));
    assert.throws(()=>receiver.armIncoming('a'.repeat(32)));
    receiver.armIncoming(id);
    receiver.armIncoming(id);
    assert.deepEqual(commands,['drag-arm incoming '+id]);
    assert.equal(frames.filter(f=>f.command==='drag-ready').length,1);
    assert.equal(frames.find(f=>f.command==='drag-ready').returnReady === true,['darwin','win32'].includes(process.platform));
    receiver.setOnline(false);
    assert.equal(commands.at(-1),'drag-disarm '+id);
    assert.equal(receiver.nativePreview(),null);
  } finally { receiver.stop(); }
});

// Opt in inside an isolated TMPDIR. The destination retains 13 GiB of
// committed synthetic files. The source consists of sparse, marked fixtures.
if (process.env.MOUSEROAM_TEST_LARGE_FILES === '1') {
  test('3 and 10 GiB ordinary files stream in one batch with SHA-256 across 4 GiB',
    { timeout: 15 * 60_000 }, async () => {
      const root = await mkdtemp(join(tmpdir(), 'mouseroam-review-stream-'));
      const inbox = join(root, 'inbox');
      await mkdir(inbox);
      const GiB = 1024 ** 3;
      const free = await fs.statfs(inbox, { bigint: true });
      assert.ok(free.bavail * (free.frsize || free.bsize) > 30n * BigInt(GiB), 'insufficient isolated test storage');
      const pairing = join(root, 'pair');
      const relay = fileURLToPath(new URL('../../../prototypes/dual-device-native/relay/peer.mjs', import.meta.url));
      execFileSync(process.execPath, [relay, 'init', pairing]);
      const files = [];
      for (const gib of [3, 10]) {
        const name = 'synthetic-' + gib + '.bin';
        const size = gib * GiB;
        const path = join(root, name);
        const file = await fs.open(path, 'wx');
        try {
          await file.truncate(size);
          for (const pos of [0, 2 * GiB - 3, 4 * GiB - 3, 8 * GiB + 23, size - 16]) {
            if (pos + 16 <= size) await file.write(Buffer.alloc(16, gib + (pos % 251)), 0, 16, pos);
          }
        } finally { await file.close(); }
        files.push({ path, name, size });
      }
      const jobs = {}, last = {}, offers = [];
      const started = performance.now();
      let peakRss = 0;
      for (const role of ['host', 'guest']) {
        const pair = JSON.parse(await readFile(join(pairing, role + '.json')));
        jobs[role] = createFileJobs({ role, pair, address: '127.0.0.1', receiveDirectory: inbox,
          sendFrame(line) {
            const frame = JSON.parse(line.slice(5));
            if (frame.command === 'offer') offers.push(frame);
            queueMicrotask(() => jobs[role === 'host' ? 'guest' : 'host'].onFrame(line));
          },
          publish(state) {
            last[role] = state;
            peakRss = Math.max(peakRss, process.memoryUsage.rss());
          } });
        jobs[role].setOnline(true);
      }
      try {
        const task = jobs.host.submitBatch(files.map(file => file.path));
        while (last.host?.state !== 'completed' || last.guest?.state !== 'completed') {
          for (const state of Object.values(last)) {
            assert.ok(['waiting','sending','receiving','preparing','completed'].includes(state.state),
              'unexpected transfer state ' + state.state + ' ' + state.reason);
          }
          await delay(50);
        }
        for (const role of ['host', 'guest']) {
          assert.equal(last[role].id, task.id);
          assert.equal(last[role].filesCompleted, 2);
          assert.equal(last[role].bytes, 13 * GiB);
        }
        const seconds = (performance.now() - started) / 1000;
        assert.equal(offers.length, 2);
        for (const [i, {name, size}] of files.entries()) {
          assert.equal(offers[i].size, size);
          const received = await fs.open(join(inbox, name), 'r');
          const hash = createHash('sha256');
          try {
            assert.equal((await received.stat()).size, size);
            for await (const chunk of received.createReadStream({ autoClose: false, highWaterMark: 1024 * 1024 })) hash.update(chunk);
          } finally { await received.close(); }
          assert.equal(hash.digest('hex'), offers[i].sha256);
        }
        console.log('Verified 13 GiB loopback, 2 file hashes, wall seconds through final receipt',
          seconds.toFixed(2), 'peak sampled combined process RSS MiB', (peakRss / 1024 ** 2).toFixed(1));
      } finally {
        jobs.host.stop();
        jobs.guest.stop();
      }
    });
}

test('64 ordinary files preserve order with bounded metadata reads, 65 fail early, and unreadable paths stay source failures',
  async t => {
    const root = await mkdtemp(join(tmpdir(), 'mouseroam-review-selection-'));
    const paths = Array.from({ length: 64 }, (_, i) => join(root, String(i) + '.txt'));
    for (const path of paths) await writeFile(path, 'x');
    const outgoing = [], peer = createFileJobs({ role: 'host', clipboardEnabled: true,
      sendFrame: line => outgoing.push(JSON.parse(line.slice(5))), publish() {} });
    const original = fs.lstat;
    let active = 0, peak = 0;
    const lstat = t.mock.method(fs, 'lstat', async (...args) => {
      peak = Math.max(peak, ++active);
      try { return await original(...args); } finally { active--; }
    });
    syncBuiltinESMExports();
    try {
      peer.setOnline(true);
      const tooMany = [...paths, paths[0]];
      assert.throws(() => peer.submitBatch(tooMany), { reason: 'limit' });
      await assert.rejects(peer.previewBatch(tooMany), { reason: 'limit' });
      await assert.rejects(peer.copyClipboardBatch(tooMany), { reason: 'limit' });
      assert.equal(peak, 0);
      await assert.rejects(peer.copyClipboard(join(root, 'missing')), { reason: 'source' });
      await peer.copyClipboardBatch(paths);
      const items = outgoing.filter(item => item.command === 'clipboard-batch-item');
      assert.deepEqual(items.map(item => item.name), paths.map((_, i) => String(i) + '.txt'));
      assert.ok(peak > 0 && peak <= 4);
      const metadata = await original(paths[0]);
      lstat.mock.mockImplementationOnce(async () => Object.assign(metadata, { size: Number.MAX_SAFE_INTEGER }));
      await assert.rejects(peer.copyClipboardBatch(paths.slice(0, 2)), { reason: 'limit' });
      const preview = await peer.previewBatch(paths);
      assert.equal(outgoing.filter(item => item.command === 'drag-batch-item' && item.id === preview.id).length, 64);
    } finally { peer.stop(); lstat.mock.restore(); syncBuiltinESMExports(); }
  });

test('ordinary limits fail closed with a legacy-compatible detail and preserve unspecific old peer errors', async () => {
  const frames = [], states = [];
  const peer = createFileJobs({ role: 'guest', receiveDirectory: tmpdir(), clipboardEnabled: true,
    sendFrame: line => frames.push(JSON.parse(line.slice(5))), publish: state => states.push(state) });
  const id = 'a'.repeat(32);
  const frame = (command, fields) => peer.onFrame('file ' + JSON.stringify({ command, id, ...fields }));
  peer.setOnline(true);
  try {
    for (const batch of [{ count: 65, total: 1 }, { count: 2, total: Number.MAX_SAFE_INTEGER + 1 }]) {
      frame('offer', { name: 'one', size: 1, sha256: 'b'.repeat(64), batch: { ...batch, index: 0, id: 'c'.repeat(32) } });
      assert.deepEqual(frames.at(-1), { command: 'fail', id, reason: 'source', detail: 'limit' });
      assert.equal(peer.transferring(), false);
    }
    for (const detail of ['limit', undefined]) {
      frame('clipboard-file', { name: 'one', size: 10 * 1024 ** 3 });
      const paste = peer.pasteClipboard(id, tmpdir());
      const transferId = frames.at(-1).id;
      frame('fail', { id: transferId, reason: 'source', detail });
      await assert.rejects(paste, { reason: detail ?? 'source' });
      assert.equal(states.at(-1).reason, detail ?? 'source');
      assert.equal(peer.transferring(), false);
    }
  } finally { peer.stop(); }
});

test('cancelling a manifest scan stops further groups and never offers a file', async t => {
  const root = await mkdtemp(join(tmpdir(), 'mouseroam-review-cancel-scan-'));
  const path = join(root, 'sample');
  await writeFile(path, 'x');
  const original = fs.lstat;
  const paused = Promise.withResolvers(), entered = Promise.withResolvers();
  const lstat = t.mock.method(fs, 'lstat', async (...args) => {
    entered.resolve();
    await paused.promise;
    return original(...args);
  });
  syncBuiltinESMExports();
  const messages = [], sender = createFileJobs({ role: 'guest', publish() {},
    sendFrame: line => messages.push(JSON.parse(line.slice(5)).command) });
  try {
    sender.setOnline(true);
    const { id } = sender.submitBatch(Array(64).fill(path));
    await entered.promise;
    sender.cancel(id);
    paused.resolve();
    await Promise.all(lstat.mock.calls.map(call => call.result));
    await delay(10);
    assert.ok(lstat.mock.callCount() <= 4);
    assert.equal(sender.transferring(), false);
    assert.ok(!messages.includes('offer'));
  } finally { paused.resolve(); sender.stop(); lstat.mock.restore(); syncBuiltinESMExports(); }
});

test('preparation progress renews the file timer without extending the 15-second stall protection', async t => {
  const root = await mkdtemp(join(tmpdir(), 'mouseroam-review-prepare-timer-'));
  const path = join(root, 'sample');
  await writeFile(path, Buffer.alloc(1024 * 1024));
  const original = globalThis.setTimeout, refreshes = new Map();
  const timers = t.mock.method(globalThis, 'setTimeout', (cb, ms, ...args) => {
    const timer = original(cb, ms, ...args);
    if ([300_000,15_000].includes(ms)) {
      const refresh = timer.refresh.bind(timer);
      timer.refresh = () => { refreshes.set(ms,(refreshes.get(ms) ?? 0) + 1); return refresh(); };
    }
    return timer;
  });
  const offered = Promise.withResolvers();
  const sender = createFileJobs({ role: 'host', publish() {},
    sendFrame: line => { if (JSON.parse(line.slice(5)).command === 'offer') offered.resolve(); } });
  try {
    sender.setOnline(true);
    sender.submit(path);
    await offered.promise;
    assert.ok(refreshes.get(300_000) >= 4);
    assert.ok(refreshes.get(15_000) >= 4);
  } finally { sender.stop(); timers.mock.restore(); }
});
