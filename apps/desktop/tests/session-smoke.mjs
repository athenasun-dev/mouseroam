// SPDX-License-Identifier: MPL-2.0
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';

const self = fileURLToPath(import.meta.url);
const adapterTest = process.argv[2] === '--fixture';
if (adapterTest) {
  const role = process.argv[3];
  let first = true;
  let menuHandoff = false;
  const write = (line) => process.stdout.write(line + '\n');
  if (role === 'host') process.on('SIGUSR1', () => {
    menuHandoff = true;
    write('offer right 6500');
  });
  if (role === 'host') process.on('SIGUSR2', () => write('control-toggle-pause'));
  process.on('SIGWINCH', () => write('history-open'));
  console.error(`[session fixture] ${process.pid}`);
  write('ready');
  readline.createInterface({ input: process.stdin }).on('line', (line) => {
    console.error(`fixture ${role} ${line}`);
    if (role === 'host') {
      if (first && line === 'online') {
        first = false;
        write('activity typing');
        write('screen-lock 1\noffer right 5002\nscreen-lock 0\noffer right 5000');
        write('key 220 1'); // The session must drop input before the offer is accepted.
      }
      if (line === 'accepted') {
        if (menuHandoff) write('button 0 1');
        else {
          write('screen-lock 1\nmove 7 3\nbutton 0 1\nkey 4 1\nkey 4 0');
          write('key 88 1\nkey 88 0\nkey 89 1\nkey 89 0\nkey 98 1\nkey 98 0\nkey 99 1\nkey 99 0');
          write('button 0 0');
        }
      }
      if (line === 'offer left 4000') write('accepted');
      if (line === 'leave') write('offer right 3000');
    } else {
      if (line === 'offer right 5000' || line === 'offer right 6500') write('accepted');
      if (line === 'button 0 0') write('return\noffer left 4000');
      if (line === 'accepted') write('move -8 4\nwheel 1 0\nleave');
    }
  });
} else {
  const start = fileURLToPath(new URL('../start.mjs', import.meta.url));
  const relay = fileURLToPath(new URL('../../../prototypes/dual-device-native/relay/peer.mjs', import.meta.url));
  const folder = mkdtempSync(join(tmpdir(), 'crossscreen-session-'));
  const pairing = join(folder, 'pair');
  execFileSync(process.execPath, [relay, 'init', pairing]);
  const server = net.createServer();
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  const port = String(server.address().port);
  await new Promise((resolve) => server.close(resolve));
  const children = [];
  function startPeer(role, config, executable = process.execPath) {
    const child = spawn(process.execPath, [start, role, join(pairing, config), '127.0.0.1', port,
      executable, self, '--fixture', role], { stdio: ['ignore', 'ignore', 'pipe'],
      env: { ...process.env, CROSSSCREEN_SETTINGS_FILE: join(folder, `${role}-settings.json`) } });
    children.push(child);
    let output = '';
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => { output += chunk; });
    return { child, log: () => output };
  }
  async function expect(read, pattern) {
    const deadline = Date.now() + 5000;
    while (!pattern.test(read()) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 30));
    }
    assert.match(read(), pattern);
  }
  async function diagnosticsFor(instance) {
    await expect(instance.log, /\[desktop\] http:\/\/127\.0\.0\.1:\d+\//);
    const url = /\[desktop\] (http:\/\/127\.0\.0\.1:\d+\/)/.exec(instance.log())[1];
    const read = (path) => fetch(new URL(path, url)).then((response) => response.json());
    return read;
  }

  async function waitState(read, path, key, expected) {
    const deadline = Date.now() + 5000;
    let state;
    do {
      state = await read(path);
      if (state[key] === expected) return state;
      await new Promise((resolve) => setTimeout(resolve, 30));
    } while (Date.now() < deadline);
    assert.equal(state[key], expected);
  }
  try {
    const host = startPeer('host', 'host.json');
    await expect(host.log, /已监听/);
    const invalid = JSON.parse(readFileSync(join(pairing, 'guest.json'), 'utf8'));
    invalid.token = '0'.repeat(64);
    writeFileSync(join(pairing, 'invalid.json'), JSON.stringify(invalid), { mode: 0o600, flag: 'wx' });
    const rejected = startPeer('guest', 'invalid.json');
    await expect(rejected.log, /fixture guest offline/);
    assert.doesNotMatch(rejected.log(), /fixture guest online/);
    await waitState(await diagnosticsFor(rejected), '/diagnostics', 'pairing', 'rejected');
    rejected.child.kill();

    const guest = startPeer('guest', 'guest.json');
    await expect(host.log, /fixture host wheel 1 0/);
    assert.match(host.log(), /"event":"activity","state":"typing"/);
    assert.doesNotMatch(guest.log(), /activity typing|"event":"activity"/);
    const statusUrl = /\[desktop\] (http:\/\/127\.0\.0\.1:\d+\/)/.exec(host.log())?.[1];
    assert.ok(statusUrl, 'host starts an independent UI subscription endpoint');
    assert.equal((await (await fetch(new URL('/snapshot', statusUrl))).json()).connection, 'online');
    assert.equal((await (await diagnosticsFor(host))('/diagnostics')).pairing, 'verified');
    assert.match(host.log(), /fixture host move -8 4/);
    assert.match(guest.log(), /fixture guest move 7 3/);
    assert.doesNotMatch(guest.log(), /fixture guest offer right 5002/);
    assert.match(host.log(), /"state":"local","locked":true[\s\S]*"state":"offering","locked":false/);
    assert.match(guest.log(), /fixture guest screen-lock 1[\s\S]*"state":"local","locked":false/);
    assert.match(host.log(), /"state":"remote","locked":true[\s\S]*"state":"local","locked":false/);
    assert.match(guest.log(), /fixture guest key 4 0/);
    for (const usage of [88, 89, 98, 99]) {
      assert.match(guest.log(), new RegExp(`fixture guest key ${usage} 1[\\s\\S]*fixture guest key ${usage} 0`));
    }
    assert.doesNotMatch(guest.log(), /fixture guest key 220/);
    await expect(guest.log, /fixture guest offer right 3000[\s\S]*(fixture guest leave|fixture guest offline[\s\S]*fixture guest online)/);
    await expect(host.log, /fixture host leave[\s\S]*"state":"offering"[\s\S]*"state":"local"/);
    const fixture = Number(/\[session fixture\] (\d+)/.exec(host.log())?.[1]);
    const guestUrl = /\[desktop\] (http:\/\/127\.0\.0\.1:\d+\/)/.exec(guest.log())?.[1];
    assert.ok(fixture && guestUrl);
    const readHost = await diagnosticsFor(host);
    const readGuest = await diagnosticsFor(guest);
    const snapshot = () => readHost('/snapshot');
    const control = async (action, headers = { 'Content-Type': 'application/json', 'X-CrossScreen-Native': '1' }) =>
      (await fetch(new URL('/input-control', statusUrl), { method: 'POST', headers, body: JSON.stringify({ action }) })).status;
    const browser = { 'Content-Type': 'application/json', Origin: 'https://example.test' };
    assert.equal(await control('pause', browser), 403);
    assert.equal(await control('unsupported'), 400);
    assert.equal((await snapshot()).paused, false);

    const checkpoint = host.log().length;
    const historySignal = async (url) => {
      const reply = await fetch(new URL('/native-clipboard-history-selection', url), {
        headers: { 'X-CrossScreen-Native': '1' },
      });
      assert.equal(reply.status, 200);
      return reply.text();
    };
    async function expectHistory(at, other, source = fixture) {
      process.kill(source, 'SIGWINCH');
      let response = '';
      for (const limit = Date.now() + 2500; !response && Date.now() < limit;) {
        await new Promise(resolve => setTimeout(resolve, 25));
        response = await historySignal(at);
      }
      assert.equal(response, 'open\n');
      assert.equal(await historySignal(other), '');
      assert.equal(await historySignal(at), '');
    }
    await expectHistory(statusUrl, guestUrl);
    process.kill(fixture, 'SIGUSR1');
    await expect(() => host.log().slice(checkpoint), /"state":"remote"/);
    await expectHistory(guestUrl, statusUrl);
    const guestFixture = Number(/\[session fixture\] (\d+)/.exec(guest.log())?.[1]);
    const settings = await fetch(new URL('/settings', guestUrl), {
      method:'POST', headers:{'Content-Type':'application/json','X-CrossScreen-Settings':'1'},
      body:JSON.stringify({key:'historyBinding',value:{mask:5,key:69,winV:false}}),
    });
    assert.equal(settings.status, 202);
    await expect(guest.log, /fixture guest history-key 5 69 0 0 0/);
    assert.doesNotMatch(host.log(), /fixture host history-key 5 69/);
    await expectHistory(guestUrl, statusUrl, guestFixture);
    assert.equal((await fetch(new URL('/history-shortcut.mjs',guestUrl))).status,200);
    console.log('PASS: history opens once on the focused computer before and after handoff');
    assert.equal(await control('return'), 202);
    await expect(() => host.log().slice(checkpoint), /fixture host reset-control/);
    await expect(() => host.log().slice(checkpoint), /"state":"local"/);
    assert.equal((await snapshot()).paused, false);

    const beforePause = host.log().length;
    process.kill(fixture, 'SIGUSR1');
    await expect(() => host.log().slice(beforePause), /"state":"remote"/);
    assert.equal(await control('pause'), 202);
    await expect(() => host.log().slice(beforePause), /fixture host local-paused 1[\s\S]*fixture host reset-control/);
    await expect(guest.log, /fixture guest peer-paused 1/);
    await expect(guest.log, /"peerPaused":true/);
    await expect(() => host.log().slice(beforePause), /"state":"local","locked":false,"paused":true/);
    const peer = await waitState(readGuest, '/snapshot', 'peerPaused', true);
    assert.equal(peer.connection, 'online');
    assert.equal((await waitState(readHost, '/snapshot', 'paused', true)).focus, 'local');
    assert.equal(await control('return'), 202);
    assert.equal((await snapshot()).paused, true);

    const attempts = guest.log().match(/fixture guest offer right 6500/g)?.length;
    process.kill(fixture, 'SIGUSR1');
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.equal(guest.log().match(/fixture guest offer right 6500/g)?.length, attempts);
    const beforeDisconnect = host.log().length;
    guest.child.kill();
    await expect(() => host.log().slice(beforeDisconnect), /fixture host offline/);
    await waitState(readHost, '/snapshot', 'connection', 'disconnected');
    const rejoined = startPeer('guest', 'guest.json');
    await expect(rejoined.log, /fixture guest online/);
    await waitState(readHost, '/snapshot', 'connection', 'online');
    await expect(rejoined.log, /fixture guest peer-paused 1/);
    assert.equal((await snapshot()).paused, true);
    assert.equal(await control('resume'), 202);
    await expect(rejoined.log, /fixture guest peer-paused 0/);
    await expect(host.log, /"paused":true[\s\S]*"paused":false/);
    await waitState(readHost, '/snapshot', 'paused', false);
    const shortcut = host.log().length;
    process.kill(fixture, 'SIGUSR2');
    await expect(() => host.log().slice(shortcut), /"paused":true/);
    process.kill(fixture, 'SIGUSR2');
    await expect(() => host.log().slice(shortcut), /"paused":true[\s\S]*"paused":false/);

    const portConflict = await diagnosticsFor(startPeer('host', 'host.json'));
    await waitState(portConflict, '/snapshot', 'connection', 'stopped');
    assert.equal((await portConflict('/diagnostics')).transport, 'port-in-use');
    const missing = await diagnosticsFor(startPeer('host', 'host.json', join(folder, 'missing-input')));
    await waitState(missing, '/snapshot', 'connection', 'stopped');
    assert.equal((await missing('/diagnostics')).adapter, 'missing');
    const badPair = await diagnosticsFor(startPeer('host', 'missing-pair.json'));
    await waitState(badPair, '/snapshot', 'connection', 'stopped');
    assert.equal((await badPair('/diagnostics')).pairing, 'invalid');
    console.log('PASS: paired handoff, lock, pause without disconnecting, menu return and pause across reconnect');
  } finally {
    for (const child of children) if (child.exitCode === null) child.kill();
  }
}
