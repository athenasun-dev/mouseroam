// SPDX-License-Identifier: MPL-2.0
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setImmediate as tick } from 'node:timers/promises';
import { createClipboardHistory } from '../clipboard-history.mjs';
import { desktopGroup } from '../desktop-group.mjs';
import { createCopyOrder } from '../group-session.mjs';
import { createFileJobs } from '../file-jobs.mjs';
import { openPreferences } from '../preferences.mjs';
import { openStatusServer } from '../status-server.mjs';

const id = 'a'.repeat(32);
const next = 'b'.repeat(32);
const filters = () => ({ send: true, receive: true, history: true });

test('direct copies converge despite ties, delayed arrivals, duplicate IDs and clock changes',()=>{
  let now=1_800_000_000_000;
  const a=createCopyOrder(()=>now), b=createCopyOrder(()=>now);
  const left=a.next(), right=b.next();
  assert.equal(left,right);
  assert.ok(a.accept('a',id,left));
  assert.ok(b.accept('b',next,right));
  assert.ok(a.accept('b',next,right));
  assert.equal(b.accept('a',id,left),false);
  assert.equal(a.accept('b',next,right+1),false);
  for (const invalid of [0,-1,1.5,'1',null,NaN,Number.MAX_SAFE_INTEGER])
    assert.equal(a.accept('a','c'.repeat(32),invalid),false);
  now-=1000;
  const follow=a.next();
  assert.ok(follow>right);
  assert.ok(b.accept('a','c'.repeat(32),follow));
  assert.equal(b.accept('z','d'.repeat(32),right),false);
  now-=600_000;
  assert.ok(b.accept('b','e'.repeat(32),b.next()));
  assert.ok(b.accept('legacy','f'.repeat(32)));
  assert.equal(b.accept('legacy','f'.repeat(32)),false);
});

test('a local copy supersedes a pending image from a faster clock without committing partial offers',()=>{
  const local=createCopyOrder(()=>1_800_000_000_000);
  const remote=createCopyOrder(()=>1_800_000_001_000);
  const prior=local.next(), offer=remote.next();
  assert.ok(local.newer('b',id,offer));
  assert.ok(local.newer('a',next,prior));
  const edit=local.next();
  assert.ok(edit>offer);
  assert.ok(local.accept('a',next,edit));
  assert.equal(local.accept('b',id,offer),false);
  assert.equal(local.newer('b',id,Number.MAX_SAFE_INTEGER),false);
  assert.equal(local.next(),edit+1);
});

test('a later selection wins over slow file manifests, invalid descriptors and unsolicited history',t=>{
  const order=createCopyOrder(()=>1_800_000_000_000);
  const files=[];
  const receiver=createFileJobs({role:'host',clipboardEnabled:true,sendFrame(){},publish(){},
    onClipboard:(_,item)=>files.push(item.id),allowHistorical:()=>false,
    newerCopy:(id,stamp)=>order.newer('peer',id,stamp),
    acceptCopy:(id,stamp)=>order.accept('peer',id,stamp)});
  receiver.setOnline(true);
  t.after(()=>receiver.stop());
  const frame=(command,body)=>receiver.onFrame('file '+JSON.stringify({command,id,...body}));
  const stamp=order.next();
  frame('clipboard-batch',{count:2,total:5,stamp});
  frame('clipboard-batch-item',{index:0,name:'one.txt',size:2});
  assert.ok(order.accept('another',next,order.next()));
  frame('clipboard-batch-item',{index:1,name:'two.txt',size:3});
  frame('clipboard-file',{stamp,name:'old.txt',size:2});
  frame('clipboard-file',{stamp:stamp+3,name:'../invalid.txt',size:2});
  frame('clipboard-file',{historical:true,name:'history.txt',size:1});
  assert.deepEqual(files,[]);
  assert.equal(receiver.clipboardState().file,null);
  frame('clipboard-file',{stamp:stamp+2,name:'current.txt',size:2});
  assert.deepEqual(files,[id]);
});

function fixture(options = {}) {
  let state;
  const history = createClipboardHistory({
    savedFiles: () => null, saveFiles() {}, send() {}, filters,
    publish: value => { state = value; }, ...options,
  });
  return { history, state: () => state };
}

test('a late file restore cannot replace a later selection from another peer', async () => {
  const slow = Promise.withResolvers();
  let cancelled = 0;
  const selected = 'c'.repeat(32);
  const group = {
    restore: key => key === id ? slow.promise : Promise.resolve(selected),
    cancelRestore() { cancelled++; },
  };
  const { history } = fixture({ groupFile: () => group });
  history.setSession(true, 'local');
  history.remember('file', 'peer', { id });
  history.remember('file', 'peer', { id: next });
  const first = history.select(id, 1);
  await history.select(next, 2);
  assert.equal(cancelled, 1);
  slow.resolve('d'.repeat(32));
  await assert.rejects(first, { reason: 'clipboard-unavailable' });
  assert.deepEqual(history.consume(), { kind: 'remote-file', content: Buffer.from(selected), popup: 2 });
  assert.equal(history.consume(), undefined);
});

test('a regular copy expires both a pending restore and a queued history paste', async () => {
  const slow = Promise.withResolvers();
  let cancelled = 0;
  const group = { restore: () => slow.promise, cancelRestore() { cancelled++; } };
  const { history } = fixture({ groupFile: () => group });
  history.setSession(true, 'local');
  history.remember('file', 'peer', { id });
  const pending = history.select(id);
  history.remember('text', 'local', { id: next, body: Buffer.from('new') });
  assert.equal(cancelled, 1);
  slow.resolve('c'.repeat(32));
  await assert.rejects(pending, { reason: 'clipboard-unavailable' });
  assert.equal(history.consume(), undefined);
  await history.select(next);
  history.remember('image', 'peer', { id: 'd'.repeat(32), body: Buffer.alloc(8) });
  assert.equal(history.consume(), undefined);
});

test('a slow local file check cannot replace a newer text selection', async () => {
  const { history } = fixture();
  history.setSession(true, 'local');
  history.remember('file', 'local', { id, paths: [import.meta.filename] });
  history.remember('text', 'local', { id: next, body: Buffer.from('chosen') });
  const pending = history.select(id);
  await history.select(next);
  await assert.rejects(pending, { reason: 'clipboard-unavailable' });
  assert.deepEqual(history.consume(), { kind: 'text', content: Buffer.from('chosen') });
});

test('an earlier peer media reply cannot replace the selected local text', async () => {
  const { history } = fixture();
  history.setSession(true, 'peer');
  await history.receive({ command: 'clipboard-history-epoch', epoch: id, capacity: 10 });
  await history.receive({ command: 'clipboard-history-index', epoch: id, id, kind: 'image',
    direction: 'local', label: 'image', available: true });
  history.remember('text', 'local', { id: next, body: Buffer.from('chosen') });
  const first = assert.rejects(history.select(id), { reason: 'clipboard-unavailable' });
  await history.select(next);
  history.receiveMedia('image', { id, body: Buffer.alloc(8) });
  await first;
  assert.deepEqual(history.consume(), { kind: 'text', content: Buffer.from('chosen') });
});

test('clear waits for disk and queues behind a first file save even before it becomes readable', async () => {
  const gate = Promise.withResolvers();
  const writes = [];
  const { history, state } = fixture({ saveFiles(value) {
    writes.push(value);
    if (!value) return gate.promise;
  }});
  history.setSession(true, 'local');
  history.remember('file', 'local', { id, paths: [join(tmpdir(), 'example')] });
  history.open();
  let done = false;
  const clear = history.resetGroup().then(() => { done = true; });
  await tick();
  assert.equal(done, false);
  assert.equal(writes.length, 2);
  assert.equal(writes[1], null);
  assert.deepEqual(state().entries, []);
  assert.equal(history.consume(), undefined);
  gate.resolve();
  await clear;
  assert.ok(done);
});

test('failed disk clear returns 503, local retry survives restart and leaves the source and other space alone', async t => {
  const root = await mkdtemp(join(tmpdir(), 'mouseroam-review-history-test-'));
  const item = join(root, 'sample.txt');
  const path = join(root, 'settings.json');
  const other = join(root, 'settings.json.space-test');
  await writeFile(item, 'keep');
  const load = path => openPreferences({ path, defaults: {}, apply() {} });
  const prefs = await load(path);
  const writes = [];
  let blocked = false;
  const { history, state } = fixture({
    savedFiles: () => prefs.read().clipboardFileRefs,
    saveFiles: value => {
      if (blocked) throw Error('private diagnostic');
      const write = prefs.set('clipboardFileRefs', value);
      writes.push(write);
      return write;
    },
  });
  history.setSession(true, 'local');
  history.remember('file', 'local', { id, paths: [item] });
  await writes.at(-1);
  const refs = (await load(path)).read().clipboardFileRefs;
  assert.equal(refs.entries[0].paths[0], item);
  await (await load(other)).set('clipboardFileRefs', refs);
  history.remember('text', 'local', { id: next, body: Buffer.from('test') });
  history.setCapacity(1);
  assert.equal(state().entries.length, 1);
  assert.deepEqual((await load(path)).read().clipboardFileRefs, refs);
  const server = await openStatusServer({ role: 'host', clipboardHistory: history });
  t.after(() => server.close());
  const post = action => fetch(new URL('/clipboard-history', server.url), {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-CrossScreen-History': '1' },
    body: JSON.stringify({ action }),
  });
  blocked = true;
  const result = await post('clear');
  assert.equal(result.status, 503);
  assert.deepEqual(await result.json(), { reason: 'settings-unavailable' });
  assert.equal(state().fileRefsError, true);
  assert.deepEqual(state().entries, []);
  assert.ok(!JSON.stringify(state()).includes(root));
  assert.deepEqual((await load(path)).read().clipboardFileRefs, refs);
  history.setSession(false, null);
  assert.equal((await post('retry-file-refs')).status, 503);
  blocked = false;
  assert.equal((await post('retry-file-refs')).status, 202);
  assert.ok(!state().fileRefsError);
  assert.equal((await load(path)).read().clipboardFileRefs, null);
  assert.deepEqual((await load(other)).read().clipboardFileRefs, refs);
  assert.equal(await readFile(item, 'utf8'), 'keep');
});

test('peer cleanup failure has a local retry that cannot clear the group or replay stale references', async () => {
  const cached = { epoch: id, entries: [{ id, paths: [join(tmpdir(), 'old')] }] };
  const writes = [];
  let blocked = true;
  const { history, state } = fixture({
    savedFiles: () => cached,
    async saveFiles(value) {
      writes.push(value);
      if (blocked) throw Error('write failed');
    },
  });
  history.setSession(true, 'peer');
  await history.receive({ command: 'clipboard-history-epoch', epoch: id, capacity: 10 });
  assert.equal(writes.length, 0);
  history.setSession(false, null);
  history.setSession(true, 'peer');
  await history.receive({ command: 'clipboard-history-epoch', epoch: next, capacity: 10 });
  await tick();
  assert.ok(state().fileRefsError);
  await assert.rejects(history.resetGroup(), { reason: 'controller-unavailable' });
  blocked = false;
  await history.retryFileRefs();
  assert.deepEqual(writes, [null, null]);
  assert.ok(!state().fileRefsError);
  await history.receive({ command: 'clipboard-history-index', epoch: id, id, kind: 'file', direction: 'peer',
    label: 'old', available: true });
  assert.deepEqual(state().entries, []);
});

test('retry always uses the current history, including copies made after a failed clear', async () => {
  let saved;
  let blocked = true;
  const { history, state } = fixture({ async saveFiles(value) {
    if (blocked) throw Error();
    saved = value;
  }});
  history.setSession(true, 'local');
  await assert.rejects(history.resetGroup(), { reason: 'settings-unavailable' });
  history.remember('file', 'local', { id: next, paths: [join(tmpdir(), 'new')] });
  await tick();
  blocked = false;
  await history.retryFileRefs();
  assert.deepEqual(saved.entries.map(entry => entry.id), [next]);
  assert.equal(state().entries[0].id, next);
  assert.ok(!state().fileRefsError);
});

test('a group owner waits for the coordinator and disk, then catches up once per missed epoch', async t => {
  const gate = Promise.withResolvers();
  const writes = [];
  const { history, state } = fixture({ saveFiles(value) {
    writes.push(value);
    if (writes.length === 1) return gate.promise;
  }});
  const frames = [];
  const group = desktopGroup({
    role: 'guest', pair: { token: crypto.randomUUID() }, ipc: msg => frames.push(msg.data?.type), initialOwner: 'first',
    history, filters, preferences: { read: () => ({}), set: async () => {} },
    permissions: Object.assign(() => ({}), { blockedControl: () => [] }),
    status: { publishGroup() {}, publishGroupError() {} },
    localDisplays: () => ({}), onRoster() {}, onText() {}, activate: () => history.setSession(true, 'local'),
  });
  t.after(() => group.stop());
  const deliver = data => group.handle({ type: 'group:packet', data });
  const roster = historyEpoch => deliver({ type: 'roster', historyEpoch, self: 'first',
    owner: 'first', focus: 'first', capacity: 10, devices: [
      { id: 'first', online: true, origin: [0, 0], screens: [[0, 0, 800, 600]] },
    ] });
  deliver({ type: 'activate', id: 'first' });
  roster(id);
  let returned = false;
  const result = group.request({ action: 'clear' }).finally(() => { returned = true; });
  assert.ok(frames.includes('clear'));
  await tick();
  assert.equal(returned, false);
  assert.deepEqual(writes, []);
  deliver({ type: 'clear', epoch: next });
  await tick();
  assert.equal(returned, false);
  gate.reject(Error());
  await assert.rejects(result, { reason: 'settings-unavailable' });
  assert.ok(state().fileRefsError);
  await history.retryFileRefs();
  history.remember('text', 'local', { id, body: Buffer.from('keep until next clear') });
  roster(next);
  assert.equal(state().entries.length, 1);
  roster('c'.repeat(32));
  assert.equal(state().entries.length, 0);
  assert.deepEqual(writes, [null, null, null]);
  const second = group.request({ action: 'clear' });
  deliver({ type: 'clear', epoch: 'd'.repeat(32) });
  assert.deepEqual(await second, {});
  const interrupted = group.request({ action: 'clear' });
  group.stop();
  await assert.rejects(interrupted, { reason: 'offline' });
});
