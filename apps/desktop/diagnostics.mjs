// SPDX-License-Identifier: MPL-2.0
import { mkdtemp, open, realpath, rmdir, stat, unlink } from 'node:fs/promises';
import { isIP } from 'node:net';
import { networkInterfaces } from 'node:os';
import { join } from 'node:path';
import { isLocalIPv4 } from './discovery.mjs';
import { requireReceiveCapacity } from './file-receipt.mjs';

const results = {
  adapter: new Set(['starting', 'ready', 'input-monitoring', 'accessibility', 'permission', 'missing', 'failed', 'stopped']),
  transport: new Set(['waiting', 'listening', 'connecting', 'reached', 'disconnected', 'not-listening', 'invalid-port',
    'timed-out', 'unreachable', 'port-in-use', 'address-unavailable', 'permission', 'protocol', 'failed']),
  pairing: new Set(['waiting', 'verified', 'expired', 'not-yet-valid', 'untrusted', 'rejected', 'invalid', 'failed']),
};

function ipv4Value(address) {
  return address.split('.').reduce((value, octet) => (value << 8) | Number(octet), 0) >>> 0;
}

export function networkScope(role, address, interfaces = networkInterfaces()) {
  if (address === null) return 'awaiting-host';
  if (isIP(address) !== 4) return 'invalid-address';
  if (address.startsWith('127.')) return 'loopback';
  const local = Object.values(interfaces).flat().filter((entry) => !entry.internal && isIP(entry.address) === 4);
  if (role === 'host') return local.some((entry) => entry.address === address) ? 'local-address' : 'address-unavailable';
  if (!local.length) return 'no-lan-address';
  const remote = ipv4Value(address);
  return local.some((entry) => {
    if (isIP(entry.netmask) !== 4) return false;
    const mask = ipv4Value(entry.netmask);
    return (remote & mask) === (ipv4Value(entry.address) & mask);
  }) ? 'on-link' : 'routed';
}

const directoryError = {
  ENOENT: 'missing', ENOTDIR: 'not-folder', EACCES: 'permission', EPERM: 'permission',
  ENOSPC: 'full', EDQUOT: 'full', EROFS: 'read-only',
};

export async function checkDirectory(directory) {
  if (!directory) return 'not-configured';
  let scratch;
  let candidate;
  let handle;
  let result = 'ready';
  try {
    const target = await realpath(directory);
    if (!(await stat(target)).isDirectory()) return 'not-folder';
    await requireReceiveCapacity(target, 1);
    scratch = await mkdtemp(join(target, '.mouseroam-check-'));
    candidate = join(scratch, 'write-check');
    handle = await open(candidate, 'wx', 0o600);
    await handle.writeFile('1');
    await handle.sync();
  } catch (error) {
    result = error.reason === 'full' ? 'full' : directoryError[error.code] ?? 'failed';
  } finally {
    if (handle) {
      try { await handle.close(); } catch { result = 'cleanup-failed'; }
      try { await unlink(candidate); } catch { result = 'cleanup-failed'; }
    }
    if (scratch) {
      try { await rmdir(scratch); } catch { result = 'cleanup-failed'; }
    }
  }
  return result;
}

const discoveryResults = new Set(['connected', 'advertising', 'found', 'not-found', 'unavailable']);

export function createDiagnostics({ role, address, receiveDirectory, discoverPeer, isConnected,
  interfaces = networkInterfaces }) {
  const state = { adapter: 'starting', transport: 'waiting', pairing: 'waiting' };
  let receive = receiveDirectory ? 'unchecked' : 'not-configured';
  let checkedAt = null;
  let pending;
  let discovery = 'unchecked';
  let denied = false;

  function reset() {
    pending?.controller.abort();
    pending = undefined;
    checkedAt = null;
    receive = receiveDirectory ? 'unchecked' : 'not-configured';
    discovery = 'unchecked';
    denied = false;
  }

  function localNetwork() {
    let adapters;
    try { adapters = interfaces(); } catch { return { subnet: 'unavailable', network: 'unconfirmed' }; }
    const subnet = networkScope(role, address, adapters);
    if (subnet === 'loopback') return { subnet, network: 'local-only' };
    const hasLan = Object.values(adapters).flat().some(entry => !entry.internal && isLocalIPv4(entry.address));
    return { subnet, network: hasLan ? 'unchecked' : 'no-lan-address' };
  }

  // Discovery only identifies a candidate. Report a working session only after
  // the application confirms it. No extra TCP connection is opened for a probe.
  function read() {
    let { network, subnet } = localNetwork();
    const online = isConnected?.() ?? (state.transport === 'reached' && state.pairing === 'verified');
    const seen = online ? 'connected' : discovery === 'connected' ? 'unchecked' : discovery;
    let reachability = checkedAt ? 'unconfirmed' : 'unchecked';
    if (online) reachability = 'connected';
    else if (seen === 'found' || state.transport === 'reached') reachability = 'responded';
    else if (state.transport === 'not-listening') reachability = 'refused';
    else if (['timed-out', 'unreachable'].includes(state.transport)) reachability = state.transport;
    if (network === 'unchecked') {
      if (['connected', 'responded', 'refused'].includes(reachability)) network = 'available';
      else if (denied || state.transport === 'permission') network = 'permission';
      else if (checkedAt) network = 'unconfirmed';
    }
    return { ...state, subnet, network, discovery: seen, reachability, receive, checkedAt };
  }

  async function probe(signal) {
    if (isConnected?.()) return { discovery: 'connected' };
    if (!discoverPeer || localNetwork().network !== 'unchecked') return { discovery: 'unavailable' };
    try {
      const result = await discoverPeer(signal);
      return { discovery: discoveryResults.has(result) ? result : 'unavailable' };
    } catch (error) {
      return { discovery: 'unavailable', denied: ['EPERM', 'EACCES'].includes(error?.code) };
    }
  }

  return {
    read,
    adapter:()=>state.adapter,
    setEndpoint(endpoint) {
      address = endpoint;
      reset();
      state.adapter = 'starting';
      state.transport = 'waiting';
      state.pairing = 'waiting';
    },
    setDirectory(directory) {
      receiveDirectory = directory;
      reset();
    },
    record(check, result) {
      if (check === 'adapter' && ['failed', 'stopped'].includes(result)
        && ['input-monitoring', 'accessibility', 'permission', 'missing'].includes(state.adapter)) return;
      if (Object.hasOwn(results, check) && results[check].has(result)) state[check] = result;
    },
    async check() {
      if (!pending) {
        const controller = new AbortController();
        const result = Promise.all([checkDirectory(receiveDirectory), probe(controller.signal)]).then(([folder, peer]) => {
          if (controller.signal.aborted) return;
          receive = folder;
          discovery = peer.discovery;
          denied = Boolean(peer.denied);
          checkedAt = new Date().toISOString();
          pending = undefined;
        });
        pending = { controller, result };
      }
      await pending.result;
      return read();
    },
  };
}
