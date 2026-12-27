// SPDX-License-Identifier: MPL-2.0
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const start = fileURLToPath(new URL('../start.mjs', import.meta.url));
const relay = fileURLToPath(new URL('../../../prototypes/dual-device-native/relay/peer.mjs', import.meta.url));
const folder = mkdtempSync(join(tmpdir(), 'crossscreen-layout-'));
const pairing = join(folder, 'pair');
execFileSync(process.execPath, [relay, 'init', pairing]);
const reserve = createServer().listen(0, '127.0.0.1');
await once(reserve, 'listening');
const port = String(reserve.address().port);
await new Promise((resolve) => reserve.close(resolve));
const children = [];
const settingsFile = (role) => join(folder, `${role}-settings.json`);
const adapter = join(folder, 'input-fixture');
writeFileSync(adapter, `#!${process.execPath}
const readline = require('node:readline');
let edge = process.argv[2];
let blocked = false;
let incoming;
let outgoing;
console.error('layout-fixture pid ' + process.pid);
process.on('SIGUSR1', () => {
  console.error('layout-fixture requested ' + edge + ' blocked=' + blocked);
  console.log('offer ' + edge + ' 5000');
});
process.on('SIGUSR2', () => console.log('leave'));
console.log('ready');
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  console.error('layout-fixture ' + line);
  if (line === 'layout-block') blocked = true;
  if (line.startsWith('layout-edge ')) {
    edge = line.split(' ')[1];
    blocked = false;
  }
  if (line.startsWith('drag-arm incoming ')) incoming = line.split(' ')[2];
  if (line.startsWith('drag-arm outgoing ')) {
    outgoing = line.split(' ')[2];
    if (!blocked) console.log('offer ' + edge + ' 4700 ' + outgoing);
  }
  if (line === 'accepted' && outgoing) {
    outgoing = undefined;
    console.log('button 0 1');
    console.log('move 0 6');
    console.log('button 0 0');
  }
  const opposite = { left: 'right', right: 'left', up: 'down', down: 'up' };
  if (line === 'offer ' + opposite[edge] + ' 5000' && !blocked) console.log('accepted');
  if (incoming && line === 'offer ' + opposite[edge] + ' 4700 ' + incoming && !blocked) console.log('accepted');
});
`, { mode: 0o700 });

async function until(check, message) {
  const deadline = Date.now() + 6500;
  do {
    const value = await check();
    if (value) return value;
    await delay(25);
  } while (Date.now() < deadline);
  assert.fail(typeof message === 'function' ? message() : message);
}

async function launch(role) {
  const child = spawn(process.execPath, [start, role, join(pairing, `${role}.json`), '127.0.0.1', port, adapter, 'right'],
    { stdio: ['ignore', 'ignore', 'pipe'], env: { ...process.env, CROSSSCREEN_STATUS_PORT: '0',
      CROSSSCREEN_RECEIVE_DIR: '', CROSSSCREEN_SETTINGS_FILE: settingsFile(role) } });
  children.push(child);
  let log = '';
  child.fixtureLog = () => log;
  child.stderr.setEncoding('utf8').on('data', (chunk) => { log += chunk; });
  const url = await until(() => /\[desktop\] (http:\/\/127\.0\.0\.1:\d+\/)/.exec(log)?.[1], () => log);
  const pid = await until(() => Number(/layout-fixture pid (\d+)/.exec(log)?.[1]), () => log);
  return { child, url, pid, log: () => log };
}

async function state(peer) {
  return (await fetch(new URL('/snapshot', peer.url))).json();
}

async function ready(peer, edge) {
  await until(async () => {
    const snapshot = await state(peer);
    return snapshot.layout?.phase === 'ready' && snapshot.edge === edge;
  }, () => `Expected layout ${edge} for ${peer.url}\n${children.map((child) => child.fixtureLog?.() ?? '').join('\n')}`);
}

const request = (peer, edge, origin = new URL(peer.url).origin) => fetch(new URL('/layout', peer.url), {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', 'X-CrossScreen-Layout': '1', Origin: origin },
  body: JSON.stringify({ edge }),
});

const nativePost = (peer, route, body) => fetch(new URL(route, peer.url), {
  method: 'POST', headers: { 'Content-Type': 'application/json', 'X-CrossScreen-Native': '1' }, body: JSON.stringify(body),
});

try {
  let host = await launch('host');
  let guest = await launch('guest');
  await Promise.all([ready(host, 'right'), ready(guest, 'left')]);
  assert.equal((await request(guest, 'right', 'https://example.test')).status, 403);
  process.kill(host.pid, 'SIGUSR1');
  await until(async () => (await state(host)).focus === 'peer', host.log);
  assert.equal((await request(guest, 'right')).status, 202);
  await Promise.all([ready(host, 'left'), ready(guest, 'right')]);
  assert.equal((await state(host)).focus, 'local');
  assert.equal((await state(guest)).focus, 'local');
  assert.match(host.log(), /layout-fixture accepted[\s\S]*layout-fixture reset-control[\s\S]*layout-fixture layout-edge left/);
  assert.equal(JSON.parse(readFileSync(settingsFile('host'))).values.hostEdge, 'left');
  const native = await (await fetch(new URL('/native-state-v4', guest.url))).text();
  assert.match(native, /^v4 online local .* right\n$/);
  process.kill(host.pid, 'SIGUSR1');
  await until(async () => (await state(host)).focus === 'peer', host.log);
  assert.match(guest.log(), /layout-fixture offer left 5000/);

  const ended = once(guest.child, 'close');
  guest.child.kill();
  await ended;
  await until(async () => (await state(host)).connection === 'disconnected', host.log);
  guest = await launch('guest');
  await Promise.all([ready(host, 'left'), ready(guest, 'right')]);
  const hostEnded = once(host.child, 'close');
  host.child.kill();
  await hostEnded;
  await until(async () => (await state(guest)).connection === 'disconnected', guest.log);
  host = await launch('host');
  await Promise.all([ready(host, 'left'), ready(guest, 'right')]);
  assert.equal((await request(host, 'up')).status, 202);
  await Promise.all([ready(host, 'up'), ready(guest, 'down')]);
  process.kill(host.pid, 'SIGUSR1');
  await until(async () => (await state(host)).focus === 'peer', host.log);
  assert.match(guest.log(), /layout-fixture offer up 5000/);
  assert.equal((await request(guest, 'up')).status, 202);
  await Promise.all([ready(host, 'down'), ready(guest, 'up')]);
  process.kill(guest.pid, 'SIGUSR1');
  await until(async () => (await state(guest)).focus === 'peer', guest.log);
  assert.match(host.log(), /layout-fixture offer up 5000/);
  process.kill(guest.pid, 'SIGUSR2');
  await until(async () => (await state(guest)).focus === 'local', guest.log);

  const source = join(folder, 'vertical.txt');
  const destination = join(folder, 'vertical received.txt');
  writeFileSync(source, 'vertical drag payload');
  const preview = await nativePost(host, '/preview-edge-drag', { path: source });
  assert.equal(preview.status, 202);
  const { id } = await preview.json();
  await until(async () => {
    const response = await fetch(new URL('/native-drag', guest.url), { headers: { 'X-CrossScreen-Native': '1' } });
    return (await response.json())?.id === id;
  }, guest.log);
  assert.equal((await nativePost(guest, '/arm-drag', { id })).status, 202);
  await until(() => guest.log().includes('layout-fixture button 0 0'), guest.log);
  assert.ok(guest.log().includes(`layout-fixture offer down 4700 ${id}`));
  assert.match(guest.log(), /layout-fixture button 0 1[\s\S]*layout-fixture move 0 6[\s\S]*layout-fixture button 0 0/);
  assert.equal((await nativePost(guest, '/commit-drag', { id, path: destination })).status, 202);
  assert.equal(readFileSync(destination, 'utf8'), 'vertical drag payload');
  console.log('PASS: horizontal and vertical layout, safe reconnect, and held vertical drag over paired TLS');
} finally {
  for (const child of children) if (child.exitCode === null && child.signalCode === null) child.kill();
}
