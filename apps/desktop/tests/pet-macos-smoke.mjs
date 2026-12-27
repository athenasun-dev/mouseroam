// SPDX-License-Identifier: MPL-2.0
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import readline from 'node:readline';
import { readFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

if (process.argv[2] === '--fixture') {
  const direction = process.argv[3];
  const write = (line) => process.stdout.write(line + '\n');
  readline.createInterface({ input: process.stdin }).on('line', (line) => {
    if (line.startsWith('offer ')) write('accepted');
    if (line === 'accepted') write('move 12 0');
    if (line === 'move 12 0') console.error('[pet fixture] received move');
  });
  process.on('SIGUSR1', () => write('offer ' + direction + ' 5000'));
  process.on('SIGUSR2', () => write('leave'));
  process.on('SIGWINCH', () => write('activity typing'));
  console.error(`[pet fixture] ${process.pid}`);
  write('ready');
} else {
  assert.equal(process.platform, 'darwin', 'The pet test needs a macOS desktop session');
  // --isolated requires a dedicated offscreen test build using a private
  // pasteboard, simulated hover and the test session from its environment.
  const isolated = process.argv.includes('--isolated');
  if (isolated) {
    assert.ok(process.env.CROSSSCREEN_TEST_PET, 'Missing isolated pet executable');
    process.env.CROSSSCREEN_APP_SESSION = randomUUID();
  }
  const fetch = (url, options = {}) => globalThis.fetch(url, !isolated ? options : {
    ...options, redirect: 'error',
    headers: { ...options.headers, 'X-CrossScreen-Session': process.env.CROSSSCREEN_APP_SESSION },
  });
  const self = fileURLToPath(import.meta.url);
  const start = fileURLToPath(new URL('../start.mjs', import.meta.url));
  const relay = fileURLToPath(new URL('../../../prototypes/dual-device-native/relay/peer.mjs', import.meta.url));
  const app = process.env.CROSSSCREEN_TEST_PET ?? fileURLToPath(new URL('../target/macos/MouseRoam%20Pet.app/Contents/MacOS/MouseRoam', import.meta.url));
  const pairing = join(mkdtempSync(join(tmpdir(), 'crossscreen-pet-smoke-')), 'pair');
  execFileSync(process.execPath, [relay, 'init', pairing]);

  async function availablePort() {
    const listener = net.createServer().listen(0, '127.0.0.1');
    await once(listener, 'listening');
    const port = listener.address().port;
    await new Promise((resolve) => listener.close(resolve));
    return String(port);
  }
  const sessionPort = await availablePort();
  const statusPort = await availablePort();
  const inbox = join(pairing, 'inbox');
  mkdirSync(inbox);
  const hostInbox = join(pairing, 'host-inbox');
  mkdirSync(hostInbox);
  const source = join(pairing, 'pet-suspended.txt');
  const body = 'Synthetic file sent while the UI is suspended';
  writeFileSync(source, body);
  const children = [];
  function launch(executable, args, env = process.env) {
    const child = spawn(executable, args, { env, stdio: ['ignore', 'pipe', 'pipe'] });
    children.push(child);
    const exited = once(child, 'close');
    exited.catch(() => {});
    let output = '';
    for (const stream of [child.stdout, child.stderr]) {
      stream.setEncoding('utf8');
      stream.on('data', (data) => { output += data; });
    }
    return { child, exited, log: () => output };
  }
  function startPeer(role, direction, port) {
    return launch(process.execPath, [start, role, join(pairing, `${role}.json`), '127.0.0.1', sessionPort,
      process.execPath, self, '--fixture', direction], { ...process.env, CROSSSCREEN_STATUS_PORT: port,
      CROSSSCREEN_SETTINGS_FILE: join(pairing, `${role}-settings.json`), CROSSSCREEN_RECEIVE_DIR: role === 'guest' ? inbox : hostInbox });
  }
  async function expect(read, pattern) {
    const deadline = Date.now() + 6500;
    while (!pattern.test(read()) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 30));
    }
    assert.match(read(), pattern);
  }
  const after = (instance, position) => () => instance.log().slice(position);
  const localVisible = /connection=online focus=local visible=true clickThrough=true key=false/;
  const hostUrl = `http://127.0.0.1:${statusPort}`;
  const hostState = async () => (await fetch(hostUrl + '/snapshot')).json();
  async function waitForState(check) {
    const deadline = Date.now() + 6500;
    do {
      if (check(await hostState())) return;
      await new Promise((resolve) => setTimeout(resolve, 30));
    } while (Date.now() < deadline);
    assert.fail('The session did not reach the expected state');
  }
  async function testFrameRecovery(petSettings) {
    const png = readFileSync(new URL('../ui/mo.png', import.meta.url));
    let mode = 200, eventStream, heldResponse, requests = 0;
    const focus = value => eventStream.write('data: ' + JSON.stringify({
      connection: 'online', focus: value, switching: false, edge: 'right', petVisible: true,
    }) + '\n\n');
    const service = createServer((request, response) => {
      if (request.headers['x-crossscreen-session'] !== process.env.CROSSSCREEN_APP_SESSION)
        return response.writeHead(403).end();
      if (request.url === '/events') {
        eventStream = response;
        response.writeHead(200, { 'Content-Type': 'text/event-stream' });
        return focus('local');
      }
      if (!request.url.startsWith('/native-pet-frame?')) return response.writeHead(204).end();
      ++requests;
      if (mode === 'stall') return; // leave the connection open until the client's timeout
      if (mode === 'hold') { heldResponse = response; return; }
      if (mode === 'ring') response.setHeader('X-CrossScreen-Pet-Ring-Only', '1');
      if (mode === 200 || mode === 'ring') return response.writeHead(200, { 'Content-Type':'image/png' }).end(png);
      response.writeHead(mode).end();
    }).listen(0, '127.0.0.1');
    await once(service, 'listening');
    const pet = launch(app, ['--status-port', String(service.address().port), '--diagnostics'], {
      ...process.env, CROSSSCREEN_SETTINGS_FILE: petSettings, MOUSEROAM_TEST_HOVER: 'on', MOUSEROAM_TEST_MOTION: 'on',
    });
    try {
      const hovered = /focus=local visible=true[^\n]*dimmed=true[^\n]*ring=false handle=true/;
      await expect(pet.log, hovered);
      await expect(() => String(requests > 2), /true/);
      let checkpoint = pet.log().length;
      mode = 503;
      await delay(200);
      assert.doesNotMatch(after(pet, checkpoint)(), /visible=false/);
      await expect(after(pet, checkpoint), /visible=false[^\n]*handle=false/);
      for (const error of [404, 'stall']) {
        checkpoint = pet.log().length;
        mode = 200;
        await expect(after(pet, checkpoint), hovered);
        checkpoint = pet.log().length;
        mode = error;
        await expect(after(pet, checkpoint), /visible=false[^\n]*handle=false/);
      }
      checkpoint = pet.log().length;
      mode = 200;
      await expect(after(pet, checkpoint), hovered);
      checkpoint = pet.log().length;
      focus('peer');
      // Even a renderer still supplying the old image must not keep the cat alive.
      await expect(after(pet, checkpoint), /focus=peer visible=false[^\n]*handle=false/);
      checkpoint = pet.log().length;
      mode = 'ring';
      await expect(after(pet, checkpoint), /focus=peer visible=true[^\n]*dimmed=false[^\n]*ring=true handle=false/);
      await delay(850);
      assert.doesNotMatch(after(pet, checkpoint)(), /visible=false|handle=true|dimmed=true/);
      checkpoint = pet.log().length;
      mode = 204;
      const clearedAt = performance.now();
      await expect(after(pet, checkpoint), /visible=false[^\n]*ring=false handle=false/);
      assert.ok(performance.now()-clearedAt < 500, '204 should hide on receipt, not at frame expiry');
      checkpoint = pet.log().length;
      focus('local');
      mode = 'hold';
      await expect(after(pet, checkpoint), /focus=local visible=false/);
      await expect(() => String(Boolean(heldResponse)), /true/);
      checkpoint = pet.log().length;
      focus('peer');
      await expect(after(pet, checkpoint), /focus=peer visible=false/);
      mode = 204;
      heldResponse.writeHead(200, { 'Content-Type':'image/png' }).end(png);
      await delay(220);
      assert.doesNotMatch(after(pet, checkpoint)(), /visible=true/, 'a delayed local frame must not restore the pet');
      checkpoint = pet.log().length;
      focus('local');
      mode = 200;
      await expect(after(pet, checkpoint), hovered);
      checkpoint = pet.log().length;
      mode = 'ring';
      await expect(after(pet, checkpoint), /visible=true[^\n]*dimmed=false[^\n]*ring=true handle=false/);
      console.log('PASS: Mac frame outage, 404 retry, stalled request, peer expiry, ring-only hover and 204 cleanup');
    } finally {
      pet.child.kill();
      service.close();
      service.closeAllConnections();
      await pet.exited;
    }
  }
  try {
    // The tray text assertions use the Simplified Chinese catalog. Never
    // inherit the real desktop's saved language or workspace setting here.
    const petSettings = join(pairing, 'pet-settings.json');
    writeFileSync(petSettings + '.language', 'zh-Hans');
    if (isolated) await testFrameRecovery(petSettings);
    const pet = launch(app, ['--status-port', statusPort, '--diagnostics', '-petHidden', 'NO', '-petOnLeft', 'YES'],
      { ...process.env, CROSSSCREEN_SETTINGS_FILE:petSettings });
    await expect(pet.log, /connection=stopped focus=none visible=false/);
    const host = startPeer('host', 'right', statusPort);
    await expect(pet.log, /connection=(waiting|starting) focus=(local|none) visible=true clickThrough=true key=false/);
    let guest = startPeer('guest', 'left', '0');
    await expect(pet.log, localVisible);
    const setPet = async (key, value) => fetch(hostUrl + '/settings', {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-CrossScreen-Settings': '1' },
      body: JSON.stringify({ key, value }),
    });
    let visibilityCheckpoint = pet.log().length;
    assert.equal((await setPet('petVisible', false)).status, 202);
    await expect(after(pet, visibilityCheckpoint), /connection=online focus=local visible=false/);
    visibilityCheckpoint = pet.log().length;
    assert.equal((await setPet('petVisible', true)).status, 202);
    await expect(after(pet, visibilityCheckpoint), localVisible);
    console.log('PASS: hide and show the Mac pet through shared settings');
    const resize = value => setPet('petScale', value);
    let sizeCheckpoint = pet.log().length;
    assert.equal((await resize(175)).status, 202);
    await expect(after(pet, sizeCheckpoint), /visible=true[^\n]*size=228x210/);
    let stored = JSON.parse(await readFile(join(pairing, 'host-settings.json'), 'utf8'));
    assert.equal(stored.values.petScale, 175);
    assert.equal((await resize(260)).status, 400);
    sizeCheckpoint = pet.log().length;
    assert.equal((await resize(100)).status, 202);
    await expect(after(pet, sizeCheckpoint), /visible=true[^\n]*size=130x120/);
    stored = JSON.parse(await readFile(join(pairing, 'host-settings.json'), 'utf8'));
    assert.equal(stored.values.petScale, 100);
    console.log('PASS: live Mac pet resize, saved scale, invalid size rejection and reset');

    const fixture = Number(/\[pet fixture\] (\d+)/.exec(host.log())?.[1]);
    assert.ok(fixture > 0);
    let checkpoint = pet.log().length;
    process.kill(fixture, 'SIGWINCH');
    await waitForState(({ typing }) => typing);
    await expect(after(pet, checkpoint), /visible=true clickThrough=true key=false dimmed=false/);
    await waitForState(({ typing }) => !typing);
    assert.doesNotMatch(after(pet, checkpoint)(), /dimmed=true/);

    checkpoint = pet.log().length;
    process.kill(fixture, 'SIGUSR1');
    await expect(after(pet, checkpoint), /connection=online focus=peer visible=false clickThrough=true key=false/);
    checkpoint = pet.log().length;
    process.kill(fixture, 'SIGUSR2');
    await expect(after(pet, checkpoint), localVisible);

    checkpoint = pet.log().length;
    guest.child.kill();
    await guest.exited;
    await expect(after(pet, checkpoint), /connection=disconnected focus=local visible=true clickThrough=true key=false/);
    checkpoint = pet.log().length;
    guest = startPeer('guest', 'left', '0');
    await expect(after(pet, checkpoint), localVisible);

    assert.ok(pet.child.kill('SIGSTOP'));
    try {
      await expect(() => execFileSync('ps', ['-o', 'state=', '-p', String(pet.child.pid)], { encoding: 'utf8' }), /^T/m);
      const guestCheckpoint = guest.log().length;
      process.kill(fixture, 'SIGUSR1');
      await waitForState(({ connection, focus }) => connection === 'online' && focus === 'peer');
      await expect(after(guest, guestCheckpoint), /\[pet fixture\] received move/);
      const submitted = await fetch(hostUrl + '/send-file', { method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-CrossScreen-Native': '1' }, body: JSON.stringify({ path: source }) });
      assert.equal(submitted.status, 202);
      const { id } = await submitted.json();
      await waitForState(({ transfer }) => transfer?.id === id && transfer.state === 'completed');
      assert.equal(readFileSync(join(inbox, 'pet-suspended.txt'), 'utf8'), body);
      process.kill(fixture, 'SIGUSR2');
      await waitForState(({ focus }) => focus === 'local');
      await expect(() => execFileSync('ps', ['-o', 'state=', '-p', String(pet.child.pid)], { encoding: 'utf8' }), /^T/m);
      console.log('PASS: focus handoff, forwarded input and file delivery while the native pet process is suspended');
    } finally {
      pet.child.kill('SIGCONT');
    }

    const guestUrl = /\[desktop\] (http:\/\/127\.0\.0\.1:\d+)/.exec(guest.log())?.[1];
    assert.ok(guestUrl);
    checkpoint = pet.log().length;
    process.kill(fixture, 'SIGUSR1');
    await waitForState(({ focus }) => focus === 'peer');
    const incoming = await fetch(guestUrl + '/send-file', { method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-CrossScreen-Native': '1' }, body: JSON.stringify({ path: source }) });
    assert.equal(incoming.status, 202);
    await expect(after(pet, checkpoint), /\[pet\] tray=键鼠在 对侧设备 · 文件已接收/);
    if (isolated) await expect(after(pet, checkpoint), /focus=peer visible=true[^\n]*ring=true handle=false/);
    assert.equal(readFileSync(join(hostInbox, 'pet-suspended.txt'), 'utf8'), body);
    process.kill(fixture, 'SIGUSR2');
    await waitForState(({ focus }) => focus === 'local');
    console.log('PASS: the Mac menu shows a completed incoming file while focus is on the peer');

    pet.child.kill();
    await pet.exited;
    assert.equal((await hostState()).connection, 'online');
    console.log('PASS: native pet visibility, nonactivating click-through panel, opacity unchanged while typing, handoff, reconnect, and independent exit');
  } finally {
    for (const child of children) if (child.exitCode === null && child.signalCode === null) child.kill();
  }
}
