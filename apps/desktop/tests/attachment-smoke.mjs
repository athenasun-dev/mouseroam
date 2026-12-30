// SPDX-License-Identifier: MPL-2.0
// Exercise the real desktop workers, Rust sessions and TLS file channels on
// loopback. The native clipboard and chat apps are never opened in this test.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { lstat, mkdir, mkdtemp, readFile, readdir, realpath, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, isAbsolute, join, sep } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { makeIdentity } from '../pairing.mjs';

const worker = process.env.CROSSSCREEN_TEST_START ?? fileURLToPath(new URL('../start.mjs', import.meta.url));
const root = await realpath(await mkdtemp(join(tmpdir(), 'mouseroam-review-attachments-')));
const adapter = join(root, 'adapter.mjs');
await writeFile(adapter, `
  import {watchFile,readFileSync} from 'node:fs';
  const signal = process.env.HOME + '/test-release';
  watchFile(signal,{interval:20,persistent:false},item=>{
    if (item.size) console.error('[native-drag] '+readFileSync(signal,'utf8'));
  });
  console.log('ready');process.stdin.resume();
`);
const loop = '127.0.0.1';
const reservation = createServer().listen(0, loop);
await once(reservation, 'listening');
const port = String(reservation.address().port);
await new Promise(resolve => reservation.close(resolve));
const identity = await makeIdentity();
const workers = new Set();
const paste = 'paste-attachment-clipboard';
const native = { 'X-CrossScreen-Native': '1' };

async function until(check, reason, timeout = 10000) {
  for (const limit = Date.now() + timeout; Date.now() < limit;) {
    const result = await check();
    if (result) return result;
    await delay(25);
  }
  assert.fail(reason);
}

async function start(role) {
  const home = join(root, role);
  const temp = join(home, 'temp');
  const inbox = join(home, 'inbox');
  const settings = join(home, 'settings.json');
  await mkdir(home);
  await mkdir(temp);
  await mkdir(inbox);
  const session = randomUUID();
  const record = role === 'host' ? identity : { cert: identity.cert, token: identity.token };
  await writeFile(settings + '.pair-' + role + '.json', JSON.stringify(record), { mode: 0o600 });
  const child = spawn(process.execPath, [worker, role, '-', loop, port, process.execPath, adapter], {
    stdio: ['ignore', 'ignore', 'pipe'],
    env: { ...process.env, HOME: home, TMPDIR: temp, TMP: temp, TEMP: temp,
      CROSSSCREEN_SETTINGS_FILE: settings, CROSSSCREEN_RECEIVE_DIR: inbox,
      CROSSSCREEN_APP_SESSION: session, CROSSSCREEN_DESKTOP_LOOPBACK: '1',
      CROSSSCREEN_STATUS_PORT: '0', CROSSSCREEN_FILE_CLIPBOARD: '1', CROSSSCREEN_SPACE_DEFAULT: '1' },
  });
  const ended = once(child, 'close');
  const stop = async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await ended;
    workers.delete(stop);
  };
  workers.add(stop);
  let buffer = '', url;
  let leaked = false;
  child.stderr.setEncoding('utf8').on('data', chunk => {
    if (chunk.includes('[native-drag] released') || chunk.includes('-12345')) leaked=true;
    if (!url) {
      buffer = (buffer + chunk).slice(-4096);
      url = /\[desktop\] (http:\/\/127\.0\.0\.1:\d+\/)/.exec(buffer)?.[1];
    }
  });
  await until(() => url, 'isolated worker did not start');
  const auth = { 'X-CrossScreen-Session': session };
  const request = (route, options) => fetch(url + route, { signal: AbortSignal.timeout(15000), ...options });
  const get = async route => {
    const response = await request(route, { headers: { ...auth, ...native } });
    assert.equal(response.status, 200);
    return response.json();
  };
  const post = (route, body, headers = {}, signal) => request(route, {
    method: 'POST', headers: { ...auth, ...native, 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body), ...(signal && { signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]) }),
  });
  const copyText = text => request('native-text-clipboard', {
    method: 'POST', headers: { ...auth, ...native, 'Content-Type': 'text/plain; charset=utf-8' }, body: text,
  });
  return { child, temp, home, inbox, post, copyText, get, leaked:()=>leaked, read: route => request(route, {headers:{...auth,...native}}), state: () => get('snapshot'),
    selection: async () => (await get('native-file-clipboard')).file };
}

async function sample(app, name, bytes) {
  const dir = await mkdtemp(join(app.home, 'source-'));
  const path = join(dir, name);
  await writeFile(path, bytes);
  return { path, bytes };
}

async function copy(from, to, files) {
  const response = await from.post('copy-file-clipboard', { paths: files.map(f => f.path) });
  assert.equal(response.status, 202);
  const { id } = await response.json();
  assert.match(id, /^[a-f0-9]{32}$/);
  await until(async () => (await to.selection())?.id === id, 'missing remote file selection');
  return id;
}

async function denied(response, status) {
  assert.ok(status ? response.status === status : response.status >= 400, 'request must be rejected');
  assert.doesNotMatch(response.headers.get('content-type') ?? '', /octet-stream/);
  const body = await response.text();
  assert.ok(!body.includes(root) && !body.includes(JSON.stringify(root).slice(1, -1)), 'error leaked a path');
}

async function verified(response, to, files) {
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type'), /^application\/octet-stream/);
  assert.match(response.headers.get('cache-control'), /no-store/);
  const payload = await response.arrayBuffer();
  assert.ok(payload.byteLength > 0 && payload.byteLength <= 128 * 1024);
  const paths = new TextDecoder('utf-8', { fatal: true }).decode(payload).split('\0');
  assert.equal(paths.length, files.length);
  assert.equal(new Set(paths).size, files.length);
  for (const [index, target] of paths.entries()) {
    assert.ok(isAbsolute(target) && (await realpath(target)).startsWith(to.temp + sep), 'outside receiver temp');
    assert.ok((await lstat(target)).isFile(), 'only ordinary files can become attachments');
    const { bytes, path } = files[index];
    assert.ok((await readFile(target)).equals(bytes), 'attachment was incomplete, modified or out of order');
    assert.ok((await readFile(path)).equals(bytes), 'source changed during paste');
  }
  assert.deepEqual(await readdir(to.inbox), [], 'preparing an attachment also saved to the inbox');
  const state = await to.state();
  assert.equal(state.transfer?.state, 'completed');
  assert.ok(!state.transfer.canReveal, 'temporary paths must not be published as an inbox');
  const snapshot = JSON.stringify(state);
  assert.ok(!snapshot.includes(JSON.stringify(root).slice(1, -1)), 'public snapshot leaked a path');
  return paths;
}

try {
  const host = await start('host');
  const guest = await start('guest');
  for (const app of [host, guest]) {
    await until(async () => (await app.state()).connection === 'online', 'pair did not connect');
  }

  const doc = await sample(guest, '会议 纪要 #1.txt', Buffer.from('会议纪要\nHello 🌏'));
  const first = await copy(guest, host, [doc]);
  await denied(await host.post(paste, { id: first }, { 'X-CrossScreen-Session': randomUUID() }), 403);
  await denied(await host.post(paste, { id: first }, { 'X-CrossScreen-Native': '0' }), 403);
  await denied(await host.post(paste, { id: first }, { Origin: 'https://invalid.example' }), 403);
  for (const payload of [{}, { id: [] }, { id: first, directory: host.inbox }, { id: first, path: doc.path }]) {
    await denied(await host.post(paste, payload));
  }
  assert.equal((await host.state()).transfer, undefined, 'copy or rejected paste started a transfer');
  const [target] = await verified(await host.post(paste, { id: first }), host, [doc]);
  assert.equal(basename(target), basename(doc.path));
  console.log('PASS: guest to host, native-only requests, on-demand verified Unicode document');

  const originalTask = (await guest.state()).transfer.id;
  const repeat = await verified(await host.post(paste,{id:first}),host,[doc]);
  assert.deepEqual(repeat,[target]);
  const directory = await mkdtemp(join(host.home,'save-'));
  const save = async (to,id,directory) => {
    const response = await to.post('paste-file-clipboard',{id,directory});
    assert.equal(response.status,202);
    const task = await response.json();
    await until(async()=>{
      const {transfer} = await to.state();
      if (transfer?.id!==task.id) return false;
      assert.notEqual(transfer.state,'failed');
      return transfer.state==='completed';
    },'directory paste failed to finish');
  };
  await save(host,first,directory);
  assert.deepEqual(await readFile(join(directory,basename(doc.path))),doc.bytes);
  assert.equal((await guest.state()).transfer.id,originalTask);
  assert.notEqual((await lstat(join(directory,basename(doc.path)))).ino,(await lstat(target)).ino);
  await writeFile(target,'replaced');
  const [newTarget]=await verified(await host.post(paste,{id:first}),host,[doc]);
  assert.notEqual(newTarget,target);
  assert.equal(await readFile(target,'utf8'),'replaced');
  assert.deepEqual(await readFile(join(directory,basename(doc.path))),doc.bytes);
  console.log('PASS: reuse and local re-paste, no writable link, invalidated cache re-fetches without touching edited copies');

  const batch = [
    await sample(host, '双向附件.bin', randomBytes(512 * 1024 + 1)),
    await sample(host, '双向附件.bin', Buffer.alloc(0)),
    ...await Promise.all(Array.from({ length: 14 }, (_, i) => sample(host, 'part-' + i + '.txt', Buffer.from([i])))),
  ];
  const reverse = await copy(host, guest, batch);
  const firstSave=await mkdtemp(join(guest.home,'first-'));
  await save(guest,reverse,firstSave);
  const sourceTask=(await host.state()).transfer.id;
  const secondSave=await mkdtemp(join(guest.home,'second-'));
  await save(guest,reverse,secondSave);
  assert.equal((await readdir(secondSave)).length,16);
  await verified(await guest.post(paste, { id: reverse }), guest, batch);
  assert.equal((await host.state()).transfer.id,sourceTask);
  console.log('PASS: host to guest, same names, zero bytes and 16 files in source order');

  const replacement = await copy(guest, host, [doc]);
  await denied(await host.post(paste, { id: first }));
  assert.equal((await guest.post('copy-file-clipboard', { paths: null })).status, 202);
  await until(async () => !(await host.selection()), 'withdrawn selection remained available');
  await denied(await host.post(paste, { id: replacement }));
  const superseded = await copy(guest, host, [doc]);
  assert.equal((await guest.copyText('replacement text')).status, 202);
  await until(async () => !(await host.selection()), 'new text did not supersede files');
  await denied(await host.post(paste, { id: superseded }));
  const folder = await mkdtemp(join(guest.home, 'folder-'));
  const inner=join(folder,'inner');
  await mkdir(inner);
  const child=join(inner,'item.txt');
  await writeFile(child, 'inside');
  for (const files of [[{ path: folder }], [doc, { path: folder }]]) {
    const id = await copy(guest, host, files);
    const descriptor=await host.selection();
    assert.equal(descriptor.folder,true);
    assert.equal(descriptor.size,files.length===1?0:doc.bytes.length);
    await denied(await host.post(paste, { id }));
    const dest=await mkdtemp(join(host.home,'paste-'));
    const content='changed between copy and paste '+files.length;
    await writeFile(child,content);
    await save(host,id,dest);
    assert.equal(await readFile(join(dest,basename(folder),'inner','item.txt'),'utf8'),content);
    if(files.length>1)assert.deepEqual(await readFile(join(dest,basename(doc.path))),doc.bytes);
  }
  console.log('PASS: mixed and folder-only clipboard walks begin at paste, legacy endpoint rejects folders');
  const mutable = await sample(guest, 'last.txt', Buffer.from('before'));
  const changed = await copy(guest, host, [doc, mutable]);
  await writeFile(mutable.path, 'after modification');
  await denied(await host.post(paste, { id: changed }));
  console.log('PASS: stale IDs, withdrawn selections, folders and modified last item release no partial paths');

  // Simulate a macOS shortcut arriving ahead of the pet process. A second
  // selection, then text, must not revoke the two explicit claims.
  const a = await copy(guest, host, [doc]);
  await denied(await host.post('relay-press',{id:a,sequence:1,extra:true}),400);
  await denied(await host.post('relay-clipboard',{id:a},{Origin:'https://example.invalid'}),403);
  assert.equal((await host.post('relay-press',{id:a,sequence:1})).status,202);
  const notices = await host.get('native-relay-press');
  assert.equal(notices[0].id,a);
  assert.equal(notices[0].sequence,1);
  assert.deepEqual(await host.get('native-relay-press'),[]);
  const relayFolder = await mkdtemp(join(guest.home,'project-'));
  await writeFile(join(relayFolder,'notes.txt'),'folder contents');
  const b = await copy(guest,host,[doc,{path:relayFolder}]);
  assert.equal((await host.read('native-file-clipboard-text')).headers.get('x-mr-count'),'2');
  assert.equal((await host.post('relay-press',{id:b,sequence:2})).status,202);
  assert.equal((await guest.copyText('keep text')).status,202);
  await until(async () => !(await host.selection()),'text did not supersede clipboard');
  const [replyA,replyB] = await Promise.all([a,b].map(id=>host.post('relay-clipboard',{id})));
  assert.equal(replyA.status,200);
  assert.equal(replyB.status,200);
  const pathA = await replyA.text();
  const pathsB = (await replyB.text()).split('\0');
  assert.deepEqual(await readFile(pathA),doc.bytes);
  assert.deepEqual(await readFile(pathsB[0]),doc.bytes);
  assert.equal(await readFile(join(pathsB[1],'notes.txt'),'utf8'),'folder contents');
  assert.equal(await host.selection(),null);
  assert.equal(await (await host.post('relay-clipboard',{id:a})).text(),pathA);
  assert.match(await (await host.read('native-relay-state')).text(),new RegExp(a+' ready 100'));
  for (const id of [a,b]) assert.equal((await host.post('cancel-relay',{id})).status,202);
  assert.equal(await (await host.read('native-relay-state')).text(),'');
  assert.deepEqual(await readFile(pathA),doc.bytes);
  const back = await sample(host,'feedback.txt',Buffer.from('drag'));
  const preview = await host.post('preview-drag',{path:back.path});
  assert.equal(preview.status,202);
  const {id:drop} = await preview.json();
  await until(async ()=>(await guest.get('native-drag'))?.id===drop,'missing drag preview');
  await denied(await guest.post('relay-clipboard',{id:drop}));
  await verified(await guest.post('relay-drag',{id:drop}),guest,[back]);
  assert.equal(await guest.get('native-drag'),null);
  assert.equal((await guest.post('cancel-relay',{id:drop})).status,202);
  console.log('PASS: two pinned selections, later text, concurrent mixed folder transfer, reverse drag, cancellation');

  if (process.platform === 'darwin') {
    const edge = await host.post('preview-edge-drag',{path:back.path});
    assert.equal(edge.status,202);
    const {id} = await edge.json();
    await until(async ()=>(await guest.get('native-drag'))?.id===id,'no handoff');
    assert.equal((await guest.post('arm-drag',{id})).status,202);
    await denied(await guest.post('relay-drag',{id}),400);
    await writeFile(join(guest.home,'test-release'),'released '+id+' remote -12345 66');
    await until(async ()=>(await guest.get('native-drag'))?.releaseX===-12345,'missing local release');
    assert.ok(!guest.leaked());
    assert.ok(!JSON.stringify(await guest.state()).includes('-12345'));
    await verified(await guest.post('relay-drag',{id}),guest,[back]);
    assert.equal(await guest.get('native-drag'),null);
    assert.equal((await guest.post('cancel-relay',{id})).status,202);
    console.log('PASS: signed release coordinates via local adapter IPC, verified single delivery, no public status or log leakage');
  }

  const parallel = await copy(guest, host, [doc]);
  const replies = await Promise.all([host.post(paste, { id: parallel }), host.post(paste, { id: parallel })]);
  const successes = replies.filter(r => r.status === 200);
  assert.ok(successes.length > 0, 'concurrent paste lost both requests');
  for (const reply of replies) {
    if (reply.status !== 200) await denied(reply, 409);
  }
  const results = await Promise.all(successes.map(r => verified(r, host, [doc])));
  assert.ok(results.every(paths => paths[0] === results[0][0]), 'duplicate request created duplicate files');

  // Restoring permissions must not silently re-authorize a pre-pause attachment.
  for (const key of ['fileClipboardReceive', 'fileClipboardSend', 'paused']) {
    const id = await copy(guest, host, [doc]);
    const owner = key === 'fileClipboardReceive' ? host : guest;
    const set = enabled => key === 'paused'
      ? owner.post('clipboard-history', { action: 'mode', mode: enabled ? 'shared' : 'paused' },
        { 'X-CrossScreen-History': '1' })
      : owner.post('settings', { key, value: enabled }, { 'X-CrossScreen-Settings': '1' });
    assert.equal((await set(false)).status, 202);
    await until(async () => !(await host.selection()), 'retained old selection on ' + key);
    assert.equal((await set(true)).status, 202);
    await denied(await host.post(paste, { id }));
  }
  console.log('PASS: restoring receive, send or shared mode requires a fresh selection');

  // Stall only the isolated sender so even a fast loopback cannot finish before cancellation.
  // Test cancelling a single file, and losing the HTTP client or revoking sharing mid-batch.
  const disable = () => host.post('file-clipboard-setting', { enabled: false });
  if (process.platform !== 'win32') {
    const extra = await sample(guest, 'extra.bin', randomBytes(100));
    for (const action of ['cancel', 'abort', 'disable']) {
      const id = await copy(guest, host, action === 'cancel' ? [doc] : [doc, extra]);
      const previous = (await host.state()).transfer?.id;
      const controller = new AbortController();
      assert.ok(guest.child.kill('SIGSTOP'));
      try {
        const pending = host.post(paste, { id }, {}, controller.signal);
        const task = await until(async () => {
          const { transfer } = await host.state();
          return transfer?.id && transfer.id !== previous && transfer;
        }, 'missing cancellable task', 1500);
        if (action === 'abort') {
          controller.abort();
          await assert.rejects(pending, { name: 'AbortError' });
        } else {
          const reply = action === 'disable' ? await disable() : await host.post('cancel-file', { id: task.id });
          assert.equal(reply.status, 202);
          await denied(await pending);
        }
        await until(async () => (await host.state()).transfer?.state === 'cancelled',
          'pending attachment survived ' + action, 1500);
      } finally {
        guest.child.kill('SIGCONT');
      }
      if (action === 'disable') await denied(await host.post(paste, { id }));
    }
    console.log('PASS: cancelled, abandoned and disabled in-flight requests release no attachments');
  } else {
    const id = await copy(guest, host, [doc]);
    assert.equal((await disable()).status, 202);
    await denied(await host.post(paste, { id }));
  }
  assert.equal(await host.selection(), null);
  assert.ok((await readFile(doc.path)).equals(doc.bytes), 'a later operation damaged the source');
  assert.deepEqual(await readdir(host.inbox), []);
  console.log('PASS: duplicate paste protection, sharing disabled, no writes to user-selected destinations');
} finally {
  await Promise.all([...workers].map(stop => stop()));
}
