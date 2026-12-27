// SPDX-License-Identifier: MPL-2.0
import { X509Certificate, randomBytes } from 'node:crypto';
import { createSocket } from 'node:dgram';
import { isIP } from 'node:net';
import { networkInterfaces } from 'node:os';

const group = '239.255.39.11';
const beaconPort = 39511;
const wireVersion = 'CROSSSCREEN/1';
const fingerprintPattern = '[a-f0-9]{64}';
const noncePattern = '[a-f0-9]{32}';
const query = new RegExp(`^${wireVersion} find (${noncePattern}) (${fingerprintPattern})$`);
const reply = new RegExp(`^${wireVersion} host (${noncePattern}) (${fingerprintPattern}) ([0-9]{4,5})$`);

export function isLocalIPv4(address, loopback = false) {
  return typeof address === 'string' && isIP(address) === 4
    && (/^(10\.|192\.168\.|172\.(1[6-9]|2[0-9]|3[01])\.)/.test(address) || (loopback && address.startsWith('127.')));
}

export function isServicePort(port) {
  return Number.isInteger(port) && port >= 1024 && port <= 65535;
}

export function discoveryFingerprint(cert) {
  try { return new X509Certificate(cert).fingerprint256.replaceAll(':', '').toLowerCase(); }
  catch { return null; }
}

export function ipv4Interfaces() {
  return [...new Set(Object.values(networkInterfaces()).flat()
    .filter((entry) => !entry.internal && isLocalIPv4(entry.address)).map((entry) => entry.address))].slice(0, 8);
}

function bind(socket, port, address) {
  return new Promise((resolve, reject) => {
    socket.once('error', reject);
    socket.bind(port, address, () => {
      socket.off('error', reject);
      resolve();
    });
  });
}

function close(socket) {
  try { socket.close(); } catch { /* A failed bind can already have closed the handle. */ }
}

export async function announceHost({ address, port, fingerprint, listenPort = beaconPort, multicast = true }) {
  if (!isLocalIPv4(address, !multicast) || !isServicePort(port) || !/^[a-f0-9]{64}$/.test(fingerprint)) {
    throw new Error('Invalid discovery host');
  }
  const listener = createSocket({ type: 'udp4', reuseAddr: multicast });
  const sender = createSocket('udp4');
  const stop = () => { close(listener); close(sender); };
  listener.on('error', stop);
  sender.on('error', stop);
  try {
    await bind(sender, 0, address);
    await bind(listener, listenPort, multicast ? '0.0.0.0' : address);
    if (multicast) listener.addMembership(group, address);
    let windowStarted = 0;
    let responses = 0;
    listener.on('message', (data, remote) => {
      if (data.length > 128 || !isLocalIPv4(remote.address, !multicast)) return;
      const match = query.exec(data.toString('ascii'));
      if (!match || match[2] !== fingerprint) return;
      const now = Date.now();
      if (now - windowStarted >= 1000) { windowStarted = now; responses = 0; }
      if (responses >= 12) return;
      responses += 1;
      const message = `${wireVersion} host ${match[1]} ${fingerprint} ${port}`;
      sender.send(message, remote.port, remote.address, () => {});
    });
    return { port: listener.address().port, close: stop };
  } catch (error) {
    stop();
    throw error;
  }
}

export async function locateHost({ fingerprint, signal, addresses = ipv4Interfaces(), destination = group,
  port = beaconPort, timeout = 2200 }) {
  const multicast = destination === group;
  if (!/^[a-f0-9]{64}$/.test(fingerprint) || !addresses.length) throw new Error('Discovery unavailable');
  signal?.throwIfAborted();
  const nonce = randomBytes(16).toString('hex');
  const outbound = `${wireVersion} find ${nonce} ${fingerprint}`;
  const sockets = [];
  const retries = [];
  try {
    return await new Promise((resolve, reject) => {
      const timer = setTimeout(() => done(null), timeout);
      const abort = () => done(undefined, signal.reason);
      function done(endpoint, error) {
        clearTimeout(timer);
        signal?.removeEventListener('abort', abort);
        for (const retry of retries) clearTimeout(retry);
        if (error) reject(error);
        else resolve(endpoint);
      }
      signal?.addEventListener('abort', abort, { once: true });
      for (const address of addresses) {
        if (!isLocalIPv4(address, !multicast)) continue;
        const socket = createSocket('udp4');
        sockets.push(socket);
        socket.on('error', () => close(socket));
        socket.on('message', (data, remote) => {
          if (data.length > 128 || !isLocalIPv4(remote.address, !multicast)) return;
          const match = reply.exec(data.toString('ascii'));
          const servicePort = Number(match?.[3]);
          if (match?.[1] === nonce && match[2] === fingerprint && isServicePort(servicePort)) {
            done({ address: remote.address, port: servicePort });
          }
        });
        socket.bind(0, address, () => {
          try {
            if (multicast) {
              socket.setMulticastInterface(address);
              socket.setMulticastTTL(1);
            }
            const send = () => socket.send(outbound, port, destination, () => {});
            send();
            retries.push(setTimeout(send, Math.min(650, timeout / 2)));
          } catch { close(socket); }
        });
      }
    });
  } finally {
    for (const socket of sockets) close(socket);
  }
}
