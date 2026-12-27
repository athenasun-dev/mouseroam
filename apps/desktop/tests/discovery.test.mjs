// SPDX-License-Identifier: MPL-2.0
import assert from 'node:assert/strict';
import { announceHost, isLocalIPv4, locateHost } from '../discovery.mjs';
import { test } from 'node:test';

test('keeps discovery scoped to local IPv4 and selects only the configured certificate fingerprint', async () => {
  const address = '127.0.0.1';
  const fingerprint = '1'.repeat(64);
  assert.equal(isLocalIPv4('192.168.2.3'), true);
  assert.equal(isLocalIPv4('172.32.0.3'), false);
  assert.equal(isLocalIPv4('127.0.0.1'), false);
  assert.equal(isLocalIPv4('localhost', true), false);
  const host = await announceHost({ address, port: 39510, fingerprint, listenPort: 0, multicast: false });
  const options = { addresses: [address], destination: address, port: host.port, timeout: 150 };
  try {
    assert.deepEqual(await locateHost({ ...options, fingerprint }), { address, port: 39510 });
    assert.equal(await locateHost({ ...options, fingerprint: '2'.repeat(64) }), null);
    const controller = new AbortController();
    const waiting = locateHost({ ...options, signal: controller.signal, fingerprint: '2'.repeat(64) });
    controller.abort();
    await assert.rejects(waiting, { name: 'AbortError' });
  } finally {
    host.close();
  }
});
