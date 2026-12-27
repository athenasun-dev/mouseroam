// SPDX-License-Identifier: MPL-2.0
// Multiplex authenticated members in a single Node worker. No per-peer subprocess.
import { createHmac, timingSafeEqual, X509Certificate } from 'node:crypto';
import { once } from 'node:events';
import tls from 'node:tls';
import { isLocalIPv4 } from './discovery.mjs';

const maxFrame = 96 * 1024;
const label = 'EXPORTER-CrossScreen-group-v1';
function mac(token, value) {
  if (!/^[a-f0-9]{64}$/.test(token)) throw new Error('invalid credential');
  return createHmac('sha256', Buffer.from(token,'hex')).update(value).digest('hex');
}
export const memberId = pair => mac(pair.token, 'CrossScreen member v1');
const proof = (pair, socket) => mac(pair.token, socket.exportKeyingMaterial(32, label));

function channel(socket, receive, closed) {
  let pending = Buffer.alloc(0);
  let pulse;
  const deadline = setTimeout(() => socket.destroy(), 5000).unref();
  socket.setNoDelay();
  socket.on('error', () => socket.destroy());
  socket.once('close', () => { clearTimeout(deadline); clearInterval(pulse); closed(); });
  function send(data) {
    if (socket.destroyed) return false;
    const frame = Buffer.from(JSON.stringify(data) + '\n');
    if (frame.length > maxFrame || socket.writableLength + frame.length > 4 * maxFrame) {
      socket.destroy();
      return false;
    }
    socket.write(frame);
    return true;
  }
  function ready() {
    clearTimeout(deadline);
    socket.setTimeout(3600, () => socket.destroy());
    pulse = setInterval(() => send({ type: 'ping' }), 1000).unref();
  }
  socket.on('data', bytes => {
    pending = Buffer.concat([pending, bytes]);
    while (!socket.destroyed) {
      const end = pending.indexOf(10);
      if (end < 0) {
        if (pending.length > maxFrame) socket.destroy();
        return;
      }
      if (end >= maxFrame) return socket.destroy();
      try {
        const message = JSON.parse(pending.subarray(0, end).toString());
        pending = pending.subarray(end + 1);
        if (!message || typeof message.type !== 'string') return socket.destroy();
        if (message.type !== 'ping') receive(message);
      } catch { socket.destroy(); }
    }
  });
  return { send, ready, close: () => socket.destroy() };
}

export async function listenGroup({ address, port = 0, identity, capacity = 8, lookup,
  connected = () => {}, disconnected = () => {}, receive }) {
  if (!isLocalIPv4(address, true) || !Number.isSafeInteger(capacity) || capacity < 2) throw new Error('invalid group');
  const peers = new Map();
  const sockets = new Set();
  let closing = false;
  const server = tls.createServer({ key: identity.key, cert: identity.cert, minVersion: 'TLSv1.3', handshakeTimeout: 5000 }, socket => {
    if (closing || !isLocalIPv4(socket.remoteAddress, true)) return socket.destroy();
    let id;
    const link = channel(socket, message => {
      if (id) {
        if (peers.get(id) === link) receive(id, message);
        return;
      }
      const pair = message.type === 'join' && typeof message.id === 'string' && /^[a-f0-9]{64}$/.test(message.id)
        && lookup(message.id);
      if (!pair || memberId(pair) !== message.id || typeof message.proof !== 'string'
          || !/^[a-f0-9]{64}$/.test(message.proof)
          || !timingSafeEqual(Buffer.from(proof(pair, socket)), Buffer.from(message.proof))) return socket.destroy();
      if (peers.has(message.id) || peers.size >= capacity - 1) {
        socket.end(JSON.stringify({ type: peers.has(message.id) ? 'duplicate' : 'full' }) + '\n');
        return;
      }
      id = message.id;
      peers.set(id, link);
      link.ready();
      link.send({ type: 'joined' });
      connected(id,{local:address,peer:socket.remoteAddress});
    }, () => {
      if (id && peers.get(id) === link) { peers.delete(id); disconnected(id); }
    });
  });
  server.maxConnections = capacity * 3;
  server.on('connection', socket => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  });
  server.listen(port, address);
  await once(server,'listening');
  return {
    port: server.address().port,
    members: () => [...peers.keys()],
    send: (id, data) => peers.get(id)?.send(data) ?? false,
    disconnect(id) { peers.get(id)?.close(); },
    async close() {
      closing = true;
      const done = once(server, 'close');
      server.close();
      for (const socket of sockets) socket.destroy();
      await done;
    },
  };
}

export async function joinGroup({ address, port, pair, receive, disconnected = () => {}, signal }) {
  if (!isLocalIPv4(address, true)) throw new Error('invalid address');
  const socket = tls.connect({ host: address, port, ca: pair.cert, servername: 'cross-screen-prototype',
    minVersion: 'TLSv1.3', rejectUnauthorized: true, signal });
  const timeout = setTimeout(() => socket.destroy(new Error('timeout')), 5000).unref();
  try { await once(socket, 'secureConnect'); } finally { clearTimeout(timeout); }
  if (!socket.getPeerCertificate()?.raw?.equals(new X509Certificate(pair.cert).raw)) {
    socket.destroy();
    throw new Error('Unexpected group identity');
  }
  return new Promise((resolve, reject) => {
    let joined = false;
    const link = channel(socket, message => {
      if (joined) return receive(message);
      if (message.type !== 'joined') {
        reject(new Error(['duplicate','full'].includes(message.type) ? message.type : 'refused'));
        return link.close();
      }
      joined = true;
      link.ready();
      resolve({ send: link.send, close: link.close, endpoint:{local:socket.localAddress,peer:address} });
    }, () => joined ? disconnected() : reject(new Error('not authorized')));
    link.send({ type: 'join', id: memberId(pair), proof: proof(pair, socket) });
  });
}
