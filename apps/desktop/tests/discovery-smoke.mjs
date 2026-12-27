// SPDX-License-Identifier: MPL-2.0
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { ipv4Interfaces } from '../discovery.mjs';

const relay = fileURLToPath(new URL('../../../prototypes/dual-device-native/relay/peer.mjs', import.meta.url));
const app = fileURLToPath(new URL('../start.mjs', import.meta.url));
const root = mkdtempSync(join(tmpdir(), 'crossscreen-discovery-smoke-'));
const fixture = join(root, 'input-fixture.mjs');
writeFileSync(fixture, "console.log('ready'); process.stdin.resume();\n");
const children = [];

async function until(read, description) {
  const deadline = Date.now() + 8000;
  do {
    const result = await read();
    if (result) return result;
    await delay(35);
  } while (Date.now() < deadline);
  assert.fail(typeof description === 'function' ? description() : description);
}

async function availablePort(address) {
  const reservation = createServer().listen(0, address);
  await once(reservation, 'listening');
  const port = String(reservation.address().port);
  await new Promise((resolve) => reservation.close(resolve));
  return port;
}

async function launch({ role, address, port, pair, inbox, settings = join(root, `${children.length}-settings.json`) }) {
  const child = spawn(process.execPath, [app, role, pair, address, port, process.execPath, fixture], {
    stdio: ['ignore', 'ignore', 'pipe'],
    env: { ...process.env, CROSSSCREEN_STATUS_PORT: '0', CROSSSCREEN_RECEIVE_DIR: inbox ?? '',
      CROSSSCREEN_SETTINGS_FILE: settings },
  });
  children.push(child);
  let log = '';
  child.stderr.setEncoding('utf8').on('data', (chunk) => { log += chunk; });
  const url = await until(() => /\[desktop\] (http:\/\/127\.0\.0\.1:\d+\/)/.exec(log)?.[1], () => log);
  return { url, child, settings, log: () => log };
}

const snapshot = (peer) => fetch(new URL('/snapshot', peer.url)).then((response) => response.json());
const phase = async (peer) => (await snapshot(peer)).join?.phase;
const joinHost = (peer, address, origin = new URL(peer.url).origin) => fetch(new URL('/join', peer.url), {
  method: 'POST', headers: { 'Content-Type': 'application/json', 'X-CrossScreen-Join': '1', Origin: origin },
  body: JSON.stringify({ action: 'connect', address }),
});

const revoke = (peer, confirmed = true, origin = new URL(peer.url).origin) => fetch(new URL('/trust/revoke', peer.url), {
  method: 'POST', headers: { 'Content-Type': 'application/json', 'X-CrossScreen-Trust': '1', Origin: origin },
  body: JSON.stringify({ confirmed }),
});

async function stoppedWithRevocation(peer) {
  let last;
  await until(async () => {
    last = await snapshot(peer);
    return last.trust?.phase === 'revoked' && last.connection === 'stopped';
  }, () => `Expected persisted revocation: ${JSON.stringify(last)}\n${peer.log()}`);
}

async function stop(peer) {
  if (peer.child.exitCode !== null || peer.child.signalCode !== null) return;
  const closed = once(peer.child, 'close');
  peer.child.kill();
  await closed;
}

try {
  const pair = join(root, 'manual-pair');
  execFileSync(process.execPath, [relay, 'init', pair]);
  const port = await availablePort('127.0.0.1');
  const guest = await launch({ role: 'guest', address: 'auto', port, pair: join(pair, 'guest.json') });
  assert.equal((await joinHost(guest, '127.0.0.1', 'https://example.test')).status, 403);
  assert.equal((await joinHost(guest, '8.8.8.8')).status, 400);
  assert.equal((await joinHost(guest, '127.0.0.2')).status, 202);
  await until(async () => (await phase(guest)) === 'failed', guest.log);
  const manualHost = await launch({ role: 'host', address: '127.0.0.1', port, pair: join(pair, 'host.json') });
  assert.equal((await joinHost(guest, '127.0.0.1')).status, 202);
  await until(async () => (await phase(guest)) === 'connected', guest.log);
  assert.equal((await joinHost(guest, '127.0.0.2')).status, 409);
  console.log('PASS: manual IPv4 retries safely replace an unreachable endpoint and require paired TLS');

  assert.equal((await revoke(guest, true, 'https://example.test')).status, 403);
  assert.equal((await revoke(guest, false)).status, 400);
  const hostPair = join(pair, 'host.json');
  const guestPair = join(pair, 'guest.json');
  const originalHost = readFileSync(hostPair);
  const originalGuest = readFileSync(guestPair);
  assert.equal((await revoke(guest)).status, 202);
  await Promise.all([stoppedWithRevocation(guest), stoppedWithRevocation(manualHost)]);
  assert.equal((await snapshot(manualHost)).trust.remote, true);
  assert.deepEqual(readFileSync(hostPair), originalHost);
  assert.deepEqual(readFileSync(guestPair), originalGuest);
  assert.equal((await joinHost(guest, '127.0.0.1')).status, 400);
  await Promise.all([stop(guest), stop(manualHost)]);

  const blockedHost = await launch({ role: 'host', address: '127.0.0.1', port, pair: hostPair, settings: manualHost.settings });
  const blockedGuest = await launch({ role: 'guest', address: 'auto', port, pair: guestPair, settings: guest.settings });
  await Promise.all([stoppedWithRevocation(blockedHost), stoppedWithRevocation(blockedGuest)]);
  assert.equal((await joinHost(blockedGuest, '127.0.0.1')).status, 400);
  assert.doesNotMatch(blockedHost.log(), /已监听/);
  await Promise.all([stop(blockedHost), stop(blockedGuest)]);

  const fresh = join(root, 'fresh-pair');
  execFileSync(process.execPath, [relay, 'init', fresh]);
  const renewedHost = await launch({ role: 'host', address: '127.0.0.1', port,
    pair: join(fresh, 'host.json'), settings: manualHost.settings });
  const renewedGuest = await launch({ role: 'guest', address: 'auto', port,
    pair: join(fresh, 'guest.json'), settings: guest.settings });
  assert.equal((await joinHost(renewedGuest, '127.0.0.1')).status, 202);
  await until(async () => (await phase(renewedGuest)) === 'connected', renewedGuest.log);
  assert.equal((await revoke(renewedHost)).status, 202);
  await Promise.all([stoppedWithRevocation(renewedHost), stoppedWithRevocation(renewedGuest)]);
  assert.equal((await snapshot(renewedGuest)).trust.remote, true);
  console.log('PASS: either peer can revoke without editing credentials, old pairs stay blocked on restart, and new pairing still connects');

  if (process.argv.includes('--lan')) {
    const lan = ipv4Interfaces()[0];
    assert.ok(lan, 'A local IPv4 interface is required for the multicast smoke test');
    const lanPort = await availablePort(lan);
    const discoveryPair = join(root, 'discovery-pair');
    const inbox = join(root, 'inbox');
    mkdirSync(inbox);
    execFileSync(process.execPath, [relay, 'init', discoveryPair]);
    const host = await launch({ role: 'host', address: lan, port: lanPort, pair: join(discoveryPair, 'host.json'), inbox });
    await until(() => host.log().includes('已监听'), host.log);
    const discovered = await launch({ role: 'guest', address: 'auto', port, pair: join(discoveryPair, 'guest.json') });
    await until(async () => (await phase(discovered)) === 'connected', discovered.log);
    const source = join(root, '发现后传输.txt');
    writeFileSync(source, 'delivery over the discovered endpoint');
    const submitted = await fetch(new URL('/send-file', discovered.url), {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-CrossScreen-Native': '1' },
      body: JSON.stringify({ path: source }),
    });
    assert.equal(submitted.status, 202);
    const { id } = await submitted.json();
    await until(async () => {
      const { transfer } = await (await fetch(new URL('/snapshot', host.url))).json();
      return transfer?.id === id && transfer.state === 'completed';
    }, host.log);
    assert.equal(readFileSync(join(inbox, '发现后传输.txt'), 'utf8'), 'delivery over the discovered endpoint');
    console.log('PASS: local multicast discovery chooses the advertised TLS port and transfers a file');
  }
} finally {
  for (const child of children) if (child.exitCode === null && child.signalCode === null) child.kill();
}
