// SPDX-License-Identifier: MPL-2.0
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { randomInt } from 'node:crypto';
import { mkdtemp, writeFile, readFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import tls from 'node:tls';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { createPairing } from '../pairing.mjs';
import { ipv4Interfaces } from '../discovery.mjs';


const directory = await mkdtemp(join(tmpdir(), 'crossscreen-pairing-'));
const adapter = join(directory, 'adapter.mjs');
await writeFile(adapter, "console.log('ready'); process.stdin.resume();");
const start = fileURLToPath(new URL('../start.mjs', import.meta.url));
const children = new Set();
const lan = process.argv.includes('--lan');
const address = lan ? ipv4Interfaces()[0] : '127.0.0.1';
assert.ok(address, 'A private IPv4 network interface is required for --lan');
async function reservePort() {
  const reservation = createServer().listen(0, address);
  await once(reservation, 'listening');
  const available = reservation.address().port;
  await new Promise((resolve) => reservation.close(resolve));
  return available;
}
// A status server bound to port 0 must not take the neighboring pairing port.
let port;
for (;;) {
  const candidate = randomInt(20000, 30000);
  const reservations = [createServer().listen(candidate, address), createServer().listen(candidate + 1, address)];
  const results = await Promise.allSettled(reservations.map((server) => once(server, 'listening')));
  await Promise.all(reservations.filter((server) => server.listening)
    .map((server) => new Promise((resolve) => server.close(resolve))));
  if (results.every((result) => result.status === 'fulfilled')) { port = candidate; break; }
}

async function until(check) {
  for (const deadline = Date.now() + 8500; Date.now() < deadline;) {
    const value = await check();
    if (value) return value;
    await delay(30);
  }
  assert.fail('Timed out waiting for the pairing state');
}

async function launch(role, servicePort = port, namespace = '', entry = start) {
  const settings = join(directory, namespace + role + '.json');
  const child = spawn(process.execPath, [entry, role, '-', role === 'host' ? address : 'auto', String(servicePort),
    process.execPath, adapter], { env: { ...process.env, CROSSSCREEN_STATUS_PORT: '0', CROSSSCREEN_SETTINGS_FILE: settings,
      ...(entry !== start && process.env.CROSSSCREEN_PREVIOUS_SESSION_BIN && {
        CROSSSCREEN_SESSION_BIN: process.env.CROSSSCREEN_PREVIOUS_SESSION_BIN,
      }) },
    stdio: ['ignore', 'ignore', 'pipe'] });
  children.add(child);
  const ended = once(child, 'close');
  let log = '';
  child.stderr.on('data', (part) => { log += part; });
  return { url: await until(() => log.match(/\[desktop\] (http:\/\/127\.0\.0\.1:\d+\/)/)?.[1]),
    settings, stop: async () => { child.kill(); await ended; children.delete(child); } };
}

const state = async (device) => (await fetch(device.url + 'snapshot')).json();
const phase = (device, expected) => until(async () => {
  const current = await state(device);
  return current.pairing?.phase === expected && current.pairing;
});
async function post(device, payload, origin = new URL(device.url).origin) {
  return fetch(device.url + 'pairing', { method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-CrossScreen-Pairing': '1', Origin: origin }, body: JSON.stringify(payload) });
}
async function command(device, action, fields) {
  const response = await post(device, { action, ...fields });
  const result = await response.json();
  assert.equal(response.status, 202, 'Pairing command failed: ' + action);
  return result;
}
const noFile = (device, role) => assert.rejects(readFile(device.settings + '.pair-' + role + '.json'), { code: 'ENOENT' });
const online = (device) => until(async () => (await state(device)).connection === 'online');
const errorIs = async (device, payload, reason) => {
  const response = await post(device, payload);
  assert.ok(response.status >= 400);
  assert.equal((await response.json()).reason, reason);
};

try {
  let host = await launch('host');
  let guest = await launch('guest');
  await phase(host, 'listening');
  assert.equal((await post(host, { action: 'details' }, 'https://example.test')).status, 403);
  let details = await command(host, 'details');
  assert.equal(details.address, address);
  assert.match(details.code, /^[0-9]{6}$/);
  assert.deepEqual((await state(host)).pairing, { phase: 'listening' });
  await host.stop();
  host = await launch('host');
  await phase(host, 'listening');
  let restarted = await command(host, 'details');
  while (restarted.code === details.code) {
    await host.stop();
    host = await launch('host');
    restarted = await command(host, 'details');
  }
  await errorIs(guest, { action: 'join', ...details }, 'invalid-code');
  details = restarted;
  await noFile(host, 'host');
  await noFile(guest, 'guest');
  await errorIs(guest, { action: 'join', ...details, address: '8.8.8.8' }, 'invalid-endpoint');
  await command(guest, 'join', details);
  await Promise.all([online(host), online(guest)]);
  assert.ok((await state(host)).trust.peerName && (await state(guest)).trust.peerName);
  const guestSettings = guest.settings + '.pair-guest.json';
  await until(async () => !JSON.parse(await readFile(guestSettings)).pending);
  await errorIs(guest, { action: 'join', ...details }, 'busy');
  await Promise.all([host.stop(), guest.stop()]);
  host = await launch('host');
  guest = await launch('guest');
  await Promise.all([online(host), online(guest)]);
  await errorIs(host, { action: 'details' }, 'busy');
  if (lan) {
    const relocated = await reservePort();
    await host.stop();
    await until(async () => (await state(guest)).connection === 'disconnected');
    host = await launch('host', relocated);
    await Promise.all([online(host), online(guest)]);
  }
  await Promise.all([host.stop(), guest.stop()]);
  console.log('PASS: IP and code pairing, old code rejected after host restart, saved trust and automatic reconnect');

  // A valid JSON object with missing fields must not re-enable enrollment.
  for (const role of ['host','guest']) {
    const record = join(directory, 'incomplete-' + role + '.json.pair-' + role + '.json');
    const contents = role === 'host' ? '{}' : '{"pending":true}';
    await writeFile(record,contents,{flag:'wx'});
    const blocked = await launch(role,port,'incomplete-');
    assert.equal((await state(blocked)).trust.phase,'unavailable');
    const res = await post(blocked,{action:role==='host'?'invite':'join'});
    assert.ok(res.status >= 400);
    await blocked.stop();
    assert.equal(await readFile(record,'utf8'),contents);
  }
  console.log('PASS: incomplete managed records block pairing and are preserved');

  const localPort = port;
  const localDetails = { address, code: '001234' };
  const options = { address, port: localPort, publish() {} };
  let hostWrites = 0;
  let canSaveHost = false;
  let guestStored = false;
  let canSaveGuest = false;
  const directHost = createPairing({ ...options, role: 'host', generateCode: () => localDetails.code,
    attemptsPerWindow: 4, rateWindow: 3000, async commit() {
      assert.ok(guestStored, 'The guest must save its candidate before host commits');
      hostWrites += 1;
      if (!canSaveHost) throw new Error('injected host storage error');
    } });
  const directGuest = createPairing({ ...options, role: 'guest', async prepare() {
    if (!canSaveGuest) throw new Error('injected guest storage error');
    guestStored = true;
  }, async commit() {} });
  try {
    await directHost.enable();
    await assert.rejects(directGuest.request({ action: 'join', ...localDetails }), { reason: 'storage' });
    assert.equal(hostWrites, 0);
    canSaveGuest = true;
    await assert.rejects(directGuest.request({ action: 'join', ...localDetails }), { reason: 'storage' });
    assert.equal(hostWrites, 1);
    for (let i = 0; i < 2; i++) {
      await assert.rejects(directGuest.request({ action: 'join', ...localDetails, code: '000000' }), { reason: 'invalid-code' });
    }
    await assert.rejects(directGuest.request({ action: 'join', ...localDetails }), { reason: 'rate-limited' });
    await delay(3050);
    canSaveHost = true;
    await directGuest.request({ action: 'join', ...localDetails });
    assert.equal(hostWrites, 2);
  } finally { directGuest.close(); directHost.close(); }
  console.log('PASS: leading zero, rate limit and retry, guest and host storage failures');

  const relay = fileURLToPath(new URL('../../../prototypes/dual-device-native/relay/peer.mjs', import.meta.url));
  const oldFiles = join(directory, 'legacy-pair');
  execFileSync(process.execPath, [relay, 'init', oldFiles]);
  const legacyHost = JSON.parse(await readFile(join(oldFiles, 'host.json')));
  const legacyGuest = JSON.parse(await readFile(join(oldFiles, 'guest.json')));
  const previousEntry = process.env.CROSSSCREEN_PREVIOUS_START;
  if (previousEntry) {
    host = await launch('host', port, 'upgrade-', previousEntry);
    guest = await launch('guest', port, 'upgrade-', previousEntry);
    if (process.argv.includes('--previous-code')) {
      await phase(host,'listening');
      await command(guest,'join',await command(host,'details'));
    } else {
      const invitation = await command(host, 'invite');
      await command(guest, 'join', { address, ...invitation });
      await phase(host, 'confirm');
      await command(guest, 'confirm', { confirmed: true });
      await command(host, 'confirm', { confirmed: true });
    }
    await Promise.all([online(host), online(guest)]);
    await until(async () => !JSON.parse(await readFile(guest.settings + '.pair-guest.json')).pending);
    await Promise.all([host.stop(), guest.stop()]);
  } else {
    await writeFile(join(directory, 'upgrade-host.json.pair-host.json'),
      JSON.stringify({ ...legacyHost, peerName: 'Legacy guest' }));
    await writeFile(join(directory, 'upgrade-guest.json.pair-guest.json'),
      JSON.stringify({ ...legacyGuest, address, port, peerName: 'Legacy host' }));
  }
  const hostRecord = join(directory, 'upgrade-host.json.pair-host.json');
  const guestRecord = join(directory, 'upgrade-guest.json.pair-guest.json');
  const trustedRecords = await Promise.all([readFile(hostRecord, 'utf8'), readFile(guestRecord, 'utf8')]);
  host = await launch('host', port, 'upgrade-');
  guest = await launch('guest', port, 'upgrade-');
  await Promise.all([online(host), online(guest)]);
  assert.deepEqual(await Promise.all([readFile(hostRecord, 'utf8'), readFile(guestRecord, 'utf8')]), trustedRecords);
  await Promise.all([host.stop(), guest.stop()]);
  console.log(previousEntry ? 'PASS: actual previous-version enrollment upgrades and reconnects without rewriting trust'
    : 'PASS: previous-version trust files upgrade and reconnect without rewriting trust');

  const pinnedHost = createPairing({ ...options, role: 'host', generateCode: () => localDetails.code,
    commit() { assert.fail('TLS substitution must not save trust'); } });
  await pinnedHost.enable();
  // Forward PAKE messages across two distinct TLS channels with different certificates.
  const proxy = tls.createServer({ ...legacyHost, minVersion: 'TLSv1.3' }, (client) => {
    const upstream = tls.connect({ host: address, port: port + 1, rejectUnauthorized: false });
    for (const [source, destination] of [[client, upstream], [upstream, client]]) {
      source.on('error', () => destination.destroy());
      source.on('close', () => destination.destroy());
      source.pipe(destination);
    }
  });
  proxy.listen(0, address);
  await once(proxy, 'listening');
  const proxyGuest = createPairing({ ...options, port: proxy.address().port - 1, role: 'guest',
    prepare() { assert.fail('TLS substitution must not save a candidate'); },
    commit() { assert.fail('TLS substitution must not connect'); } });
  try {
    await assert.rejects(proxyGuest.request({ action: 'join', ...localDetails }), { reason: 'untrusted' });
  } finally {
    proxyGuest.close();
    proxy.close();
    pinnedHost.close();
  }

  const silent = tls.createServer({ ...legacyHost, minVersion: 'TLSv1.3' });
  const pending = new Set();
  silent.on('secureConnection', (socket) => { pending.add(socket); socket.once('close', () => pending.delete(socket)); });
  silent.listen(port + 1, address);
  await once(silent, 'listening');
  const blocked = createPairing({ ...options, role: 'guest', timeout: 750,
    prepare() { assert.fail('Unauthenticated candidate'); }, commit() { assert.fail('Unauthenticated commit'); } });
  try {
    const waiting = blocked.request({ action: 'join', ...localDetails });
    const cancelled = assert.rejects(waiting, { reason: 'cancelled' });
    await until(() => pending.size > 0);
    await blocked.request({ action: 'cancel' });
    await cancelled;
    await assert.rejects(blocked.request({ action: 'join', ...localDetails }), { reason: 'timeout' });
  } finally {
    blocked.close();
    for (const socket of pending) socket.destroy();
    silent.close();
  }
  console.log('PASS: TLS substitution, cancellation and timeout leave no candidate');
} finally {
  for (const child of children) child.kill();
}
