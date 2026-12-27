// SPDX-License-Identifier: MPL-2.0
import assert from 'node:assert/strict';
import { mkdtemp, readdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createDiagnostics, networkScope } from '../diagnostics.mjs';
import { openStatusServer } from '../status-server.mjs';

test('uses observed interface masks without assuming a different subnet is unreachable', () => {
  const interfaces = { en0: [{ address: '192.168.44.12', netmask: '255.255.255.128', internal: false }] };
  assert.equal(networkScope('guest', '192.168.44.120', interfaces), 'on-link');
  assert.equal(networkScope('guest', '192.168.44.134', interfaces), 'routed');
  assert.equal(networkScope('host', '192.168.44.12', interfaces), 'local-address');
  assert.equal(networkScope('host', '192.168.44.120', interfaces), 'address-unavailable');
  assert.equal(networkScope('guest', '127.0.0.1', {}), 'loopback');
  assert.equal(networkScope('guest', '192.168.44.12', {}), 'no-lan-address');
  assert.equal(networkScope('guest', 'invalid', interfaces), 'invalid-address');
});

const syntheticLan = () => ({ en0: [{ address: '192.168.44.12', netmask: '255.255.255.0', internal: false }] });

test('separates discovery, accessibility, transport and authenticated sessions without guessing a firewall', async () => {
  let probes = 0, online = false, answer = 'not-found';
  const diagnostics = createDiagnostics({ role: 'guest', address: null, interfaces: syntheticLan,
    isConnected: () => online,
    async discoverPeer() {
      probes++;
      if (answer instanceof Error) throw answer;
      return answer;
    },
  });
  assert.equal(diagnostics.read().discovery, 'unchecked');
  assert.equal(probes, 0, 'reading status must not start discovery');
  diagnostics.record('transport', 'timed-out');
  const missing = await diagnostics.check();
  assert.equal(missing.network, 'unconfirmed');
  assert.equal(missing.discovery, 'not-found');
  assert.equal(missing.reachability, 'timed-out');
  answer = Object.assign(new Error('private diagnostic message'), { code: 'EPERM' });
  const denied = await diagnostics.check();
  assert.equal(denied.network, 'permission');
  assert.equal(JSON.stringify(denied).includes('private'), false);
  answer = 'found';
  const found = await diagnostics.check();
  assert.equal(found.network, 'available');
  assert.equal(found.discovery, 'found');
  assert.equal(found.reachability, 'responded');
  assert.equal(found.transport, 'timed-out');
  assert.equal(found.pairing, 'waiting');
  online = true;
  assert.equal((await diagnostics.check()).reachability, 'connected');
  assert.equal(probes, 3, 'the existing connection should be left alone');
  online = false;
  diagnostics.record('transport', 'not-listening');
  assert.equal(diagnostics.read().reachability, 'refused');
  answer = { address: '192.168.44.111', port: 11111 };
  const sanitized = await diagnostics.check();
  assert.equal(sanitized.discovery, 'unavailable');
  assert.equal(JSON.stringify(sanitized).includes('192.168'), false);
});

test('coalesces checks and discards late responses after changing network endpoint or directory', async () => {
  const calls = [];
  const diagnostics = createDiagnostics({ role: 'guest', address: null, interfaces: syntheticLan,
    discoverPeer(signal) {
      const pending = Promise.withResolvers();
      calls.push({ signal, resolve: pending.resolve });
      return pending.promise;
    },
  });
  const old = [diagnostics.check(), diagnostics.check()];
  assert.equal(calls.length, 1);
  diagnostics.setEndpoint('192.168.44.11');
  assert.equal(calls[0].signal.aborted, true);
  const second = diagnostics.check();
  diagnostics.setDirectory(undefined);
  assert.equal(calls[1].signal.aborted, true);
  const current = diagnostics.check();
  calls[2].resolve('not-found');
  await current;
  calls[0].resolve('found');
  calls[1].resolve('found');
  await Promise.all([...old, second]);
  assert.equal(diagnostics.read().discovery, 'not-found');
  assert.equal(diagnostics.read().reachability, 'unconfirmed');
});

test('skips LAN discovery entirely on loopback or without a usable interface', async () => {
  let called = 0;
  for (const [address, expected] of [['127.0.0.1', 'local-only'], [null, 'no-lan-address']]) {
    const diagnostics = createDiagnostics({ role: 'guest', address, interfaces: () => ({}),
      discoverPeer: () => { called++; return 'found'; } });
    const state = await diagnostics.check();
    assert.equal(state.network, expected);
    assert.equal(state.discovery, 'unavailable');
  }
  assert.equal(called, 0);
});

test('requires the local diagnostic action and cleans only its own probe', async () => {
  const inbox = await mkdtemp(join(tmpdir(), 'crossscreen-diagnostics-'));
  const retained = join(inbox, 'keep.txt');
  await writeFile(retained, 'fixture');
  const diagnostics = createDiagnostics({ role: 'host', address: '127.0.0.1', receiveDirectory: inbox });
  diagnostics.record('adapter', 'input-monitoring');
  diagnostics.record('adapter', 'stopped');
  diagnostics.record('transport', 'port-in-use');
  diagnostics.record('pairing', 'raw pair contents must never reach the browser');
  const status = await openStatusServer({ platform: 'mac', role: 'host', edge: 'right', diagnostics });
  const probe = new URL('/diagnostics/check', status.url);
  try {
    const before = await (await fetch(new URL('/diagnostics', status.url))).json();
    assert.equal(before.receive, 'unchecked');
    assert.equal(before.adapter, 'input-monitoring');
    assert.equal(before.transport, 'port-in-use');
    assert.equal(before.pairing, 'waiting');
    assert.equal(JSON.stringify(before).includes(inbox), false);
    assert.equal((await fetch(probe, { method: 'POST' })).status, 403);
    assert.equal((await fetch(probe, { method: 'POST', headers: {
      'X-CrossScreen-Diagnostics': '1', Origin: 'https://example.test',
    } })).status, 403);
    assert.deepEqual(await readdir(inbox), ['keep.txt']);
    const result = await fetch(probe, { method: 'POST', headers: { 'X-CrossScreen-Diagnostics': '1' } });
    const checked = await result.json();
    assert.equal(checked.receive, 'ready');
    assert.match(checked.checkedAt, /^\d{4}-\d\d-\d\dT/);
    assert.deepEqual(await readdir(inbox), ['keep.txt']);
  } finally {
    status.close();
  }
  for (const [path, expected] of [[undefined, 'not-configured'], [retained, 'not-folder'], [join(inbox, 'absent'), 'missing']]) {
    const probe = createDiagnostics({ role: 'host', address: '127.0.0.1', receiveDirectory: path });
    assert.equal((await probe.check()).receive, expected);
  }
});

test('opens only the Mac permission category selected by diagnostics', async () => {
  const diagnostics = createDiagnostics({ role: 'host', address: '127.0.0.1' });
  const opened = [];
  const status = await openStatusServer({ platform: 'mac', role: 'host', diagnostics,
    openPermission: async (category) => { opened.push(category); } });
  const url = new URL('/diagnostics/permission', status.url);
  const request = (origin = url.origin, headers = {}) => fetch(url, { method: 'POST',
    headers: { 'X-CrossScreen-Diagnostics': '1', Origin: origin, ...headers }, body: 'ignored pane name' });
  try {
    assert.equal((await request()).status, 409);
    diagnostics.record('adapter', 'input-monitoring');
    assert.equal((await request('https://example.test')).status, 403);
    assert.equal((await request(url.origin, { 'X-CrossScreen-Diagnostics': '0' })).status, 403);
    assert.equal((await request()).status, 204);
    diagnostics.record('adapter', 'accessibility');
    assert.equal((await request()).status, 204);
    diagnostics.record('adapter', 'ready');
    assert.equal((await request()).status, 409);
    assert.deepEqual(opened, ['input-monitoring', 'accessibility']);
  } finally { status.close(); }
});
