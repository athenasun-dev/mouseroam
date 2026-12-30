// SPDX-License-Identifier: MPL-2.0
import 'reflect-metadata';
import { decodePair, encodePair } from './pair-store.mjs';
import { BasicConstraintsExtension, SubjectAlternativeNameExtension, X509CertificateGenerator } from '@peculiar/x509';
import { X509Certificate, createHmac, createPrivateKey, randomBytes, randomInt, timingSafeEqual, webcrypto } from 'node:crypto';
import { once } from 'node:events';
import { lstat, mkdir, open, readFile, rename, unlink } from 'node:fs/promises';
import { hostname } from 'node:os';
import { dirname } from 'node:path';
import tls from 'node:tls';
import { isLocalIPv4, isServicePort } from './discovery.mjs';

const hostName = 'cross-screen-prototype';
const secret = () => randomBytes(32).toString('hex');
const isSecret = (value) => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
export const deviceName = (value) => typeof value === 'string'
  ? Array.from(value.replace(/[\p{Cc}\p{Cf}]/gu, '').trim()).slice(0, 48).join('') : '';
const failure = (reason) => Object.assign(new Error('Pairing operation failed'), { reason });
const equal = (a, b) => isSecret(a) && isSecret(b) && timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));

export async function makeIdentity() {
  try {
    const algorithm = { name: 'ECDSA', namedCurve: 'P-256', hash: 'SHA-256' };
    const keys = await webcrypto.subtle.generateKey(algorithm, true, ['sign', 'verify']);
    const now = Date.now();
    const certificate = await X509CertificateGenerator.createSelfSigned({
      name: 'CN=' + hostName, keys, signingAlgorithm: algorithm, serialNumber: '01' + randomBytes(16).toString('hex'),
      notBefore: new Date(now - 5 * 60_000), notAfter: new Date(now + 365 * 86400_000),
      extensions: [new BasicConstraintsExtension(false, undefined, true),
        new SubjectAlternativeNameExtension([{ type: 'dns', value: hostName }])],
    });
    const der = Buffer.from(await webcrypto.subtle.exportKey('pkcs8', keys.privateKey));
    const key = createPrivateKey({ key: der, format: 'der', type: 'pkcs8' }).export({ format: 'pem', type: 'pkcs8' });
    return { cert: certificate.toString('pem'), key, token: secret() };
  } catch { throw failure('certificate'); }
}

// Only constructed after the native helper has positively identified an
// invalid sealed record. Do not replace a restored file or a different space.
export function invalidPairGuard(path, record, original) {
  const stale = () => failure('settings-unavailable');
  async function unchanged() {
    const current = await lstat(path);
    if (!current.isFile() || current.nlink !== 1 || current.dev !== record.dev ||
        current.ino !== record.ino || current.size !== original.length ||
        current.mtimeMs !== record.mtimeMs || !(await readFile(path)).equals(original)) throw stale();
  }
  async function verify() {
    await unchanged();
    try { await decodePair(original.toString('utf8'), {quiet:true}); }
    catch (error) { if (error.code === 'pair-invalid') return; }
    throw stale();
  }
  let preserved = false;
  async function preserve() {
    // Sealing may wait for system authorization. A restored key in the
    // meantime must also stop replacement, even when the file is unchanged.
    await verify();
    if (!preserved) {
      const copy = await open(path + '.unreadable-' + randomBytes(12).toString('hex'), 'wx', 0o600);
      try { await copy.writeFile(original); await copy.sync(); }
      finally { await copy.close(); }
      preserved = true;
    }
    await unchanged();
  }
  return {verify, preserve};
}

export async function saveManagedPair(path, pair, recovery) {
  if (recovery) await recovery.verify();
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = path + '.' + randomBytes(12).toString('hex') + '.tmp';
  const file = await open(temporary, 'wx', 0o600);
  try {
    try { await file.writeFile(await encodePair(pair)); await file.sync(); }
    finally { await file.close(); }
    if (recovery) await recovery.preserve();
    await rename(temporary, path);
  } catch (error) {
    await unlink(temporary).catch(() => {});
    throw error;
  }
}

const protocol = 'CrossScreen pairing v2';
const exporterLabel = 'EXPORTER-CrossScreen-pairing-v2';
const maxFrame = 4096;
const pinPattern = /^[0-9]{6}$/;
const wireValue = (value) => typeof value === 'string' && /^[A-Za-z0-9_-]{1,1024}$/.test(value);
const pairingPort = (port) => port === 65535 ? 65534 : port + 1;

function channelProof(socket, sessionKey, direction) {
  return createHmac('sha256', Buffer.from(sessionKey, 'base64url'))
    .update(direction).update(socket.exportKeyingMaterial(32, exporterLabel)).digest('hex');
}

function wire(socket) {
  const input = socket.iterator({ destroyOnReturn: false });
  let remainder = Buffer.alloc(0);
  return {
    send(message) { socket.write(JSON.stringify(message) + '\n'); },
    async read(type) {
      for (;;) {
        const newline = remainder.indexOf(10);
        if (newline >= 0) {
          if (newline > maxFrame) throw failure('invalid-response');
          const frame = JSON.parse(remainder.subarray(0, newline).toString('utf8'));
          remainder = remainder.subarray(newline + 1);
          if (frame?.type === 'error') throw failure(frame.reason);
          if (frame?.type !== type) throw failure('invalid-response');
          return frame;
        }
        if (remainder.length > maxFrame) throw failure('invalid-response');
        const { value, done } = await input.next();
        if (done) throw failure('unreachable');
        remainder = Buffer.concat([remainder, value]);
      }
    },
  };
}

export function createPairing({ role, address, port, publish, commit, prepare, active = () => false,
  hostIdentity, codeLifetime = 300_000, nowMs = Date.now, timeout = 10_000, attemptsPerWindow = 8, rateWindow = 30_000,
  generateCode = () => String(randomInt(1_000_000)).padStart(6, '0'),
  name = deviceName(hostname()) || '跨屏协同设备' }) {
  const listenPort = pairingPort(port);
  const comparableErrors = new Set(['invalid-code', 'invalid-endpoint', 'rate-limited', 'busy',
    'storage', 'timeout', 'unreachable', 'invalid-response', 'untrusted', 'cancelled']);
  const update = (phase, reason) => publish({ phase, ...(reason && { reason }) });
  let listener;
  let enabling;
  let attempt;
  let committing = false;
  let closed = false;
  let code;
  let expiresAt = 0;
  let generation = 0;
  let rotate;
  let previousCode;
  let attempts = [];
  const sockets = new Set();

  async function answer(socket, pair, opaque, serverSetup, registrationRecord, issued) {
    const expired = () => issued !== generation || nowMs() >= expiresAt;
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
    socket.on('error', () => {});
    const deadline = setTimeout(() => socket.destroy(failure('timeout')), timeout).unref();
    const connection = wire(socket);
    let reserved = false;
    try {
      if (!isLocalIPv4(socket.remoteAddress, true) || closed || active()) throw failure('busy');
      const login = await connection.read('login');
      if (expired()) throw failure('invalid-code');
      if (login.protocol !== protocol || !wireValue(login.message)) throw failure('invalid-response');
      const now = Date.now();
      attempts = attempts.filter((entry) => now - entry.time < rateWindow);
      if (attempts.length >= attemptsPerWindow) throw failure('rate-limited');
      const reservation = { time: now };
      attempts.push(reservation);
      const { loginResponse, serverLoginState } = opaque.server.startLogin({
        serverSetup, registrationRecord, startLoginRequest: login.message, userIdentifier: protocol,
      });
      connection.send({ type: 'challenge', message: loginResponse });
      const proof = await connection.read('proof');
      if (!wireValue(proof.message)) throw failure('invalid-code');
      let authentication;
      try { authentication = opaque.server.finishLogin({ serverLoginState, finishLoginRequest: proof.message }); }
      catch { throw failure('invalid-code'); }
      const { sessionKey } = authentication;
      if (!equal(proof.channel, channelProof(socket, sessionKey, 'guest'))) throw failure('untrusted');
      const peerName = deviceName(proof.name);
      if (!peerName) throw failure('invalid-response');
      if (closed || committing || active()) throw failure('busy');
      if (expired()) throw failure('invalid-code');
      committing = reserved = true;
      // Never reuse a token disclosed during an interrupted enrollment.
      pair = { ...pair, token: secret() };
      connection.send({ type: 'offer', channel: channelProof(socket, sessionKey, 'host'), name, port, ...(hostIdentity && {groupMember:true}), token: pair.token });
      await connection.read('ready');
      if (closed || active()) throw failure('busy');
      if (expired()) throw failure('invalid-code');
      try { await commit({ ...pair, peerName }); }
      catch { throw failure('storage'); }
      attempts = attempts.filter(entry => entry !== reservation);
      generation++;
      code = undefined;
      connection.send({ type: 'committed' });
      listener?.close();
      listener = undefined;
      update('paired');
      socket.end();
    } catch (error) {
      if (!socket.destroyed) socket.end(JSON.stringify({ type: 'error',
        reason: comparableErrors.has(error.reason) ? error.reason : 'invalid-response' }) + '\n');
    } finally {
      clearTimeout(deadline);
      if (reserved) committing = false;
    }
  }

  async function enable() {
    if (role !== 'host' || closed || active()) return;
    // The server object exists before its listening event. Requests arriving
    // in that interval must wait for the same bind, including its failure.
    if (enabling) return enabling;
    if (listener) return;
    enabling = (async () => {
      update('starting');
      try {
        if (!isLocalIPv4(address, true) || !isServicePort(port)) throw failure('invalid-endpoint');
        // An already-paired startup needs no registration runtime. Load it
        // only on the existing listener / join paths, before using the wire.
        const opaque = await import('@serenity-kit/opaque');
        await opaque.ready;
        if (closed || active()) return;
        let record;
        rotate = () => {
          if (committing) throw failure('busy');
          let password = generateCode();
          if (password === previousCode) {
            password = String((Number(password) + randomInt(1, 1_000_000)) % 1_000_000).padStart(6, '0');
          }
          const serverSetup = opaque.server.createSetup();
          const { clientRegistrationState, registrationRequest } = opaque.client.startRegistration({ password });
          const { registrationResponse } = opaque.server.createRegistrationResponse({
            serverSetup, registrationRequest, userIdentifier: protocol,
          });
          const { registrationRecord } = opaque.client.finishRegistration({
            clientRegistrationState, registrationResponse, password,
          });
          previousCode = code = password;
          expiresAt = nowMs() + codeLifetime;
          record = { serverSetup, registrationRecord, issued: ++generation };
        };
        rotate();
        const pair = hostIdentity ?? await makeIdentity();
        if (closed || active()) return;
        const server = tls.createServer({ ...pair, minVersion: 'TLSv1.3', handshakeTimeout: timeout },
          (socket) => void answer(socket, pair, opaque, record.serverSetup, record.registrationRecord, record.issued));
        server.maxConnections = 12;
        listener = server;
        const ready = once(server, 'listening');
        server.listen(listenPort, address);
        await ready;
        if (closed) { server.close(); return; }
        server.on('error', () => update('failed', 'unreachable'));
        update('listening');
      } catch {
        listener?.close();
        listener = undefined;
        if (!closed) update('failed', 'unreachable');
      }
    })();
    try { await enabling; }
    finally { enabling = undefined; }
  }

  async function join(input) {
    if (role !== 'guest' || closed || attempt || active()) throw failure('busy');
    if (!isLocalIPv4(input.address, true) || !isServicePort(port)) throw failure('invalid-endpoint');
    if (typeof input.code !== 'string' || !pinPattern.test(input.code)) throw failure('invalid-code');
    const controller = new AbortController();
    attempt = { controller, saving: false };
    const current = attempt;
    update('connecting');
    const timer = setTimeout(() => controller.abort(failure('timeout')), timeout).unref();
    let socket;
    let secured = false;
    let candidate;
    try {
      const opaque = await import('@serenity-kit/opaque');
      await opaque.ready;
      controller.signal.throwIfAborted();
      // The bootstrap certificate becomes trusted only after OPAQUE proves this TLS channel.
      socket = tls.connect({ host: input.address, port: listenPort, minVersion: 'TLSv1.3',
        rejectUnauthorized: false, signal: controller.signal });
      socket.on('error', () => {});
      await once(socket, 'secureConnect', { signal: controller.signal });
      secured = true;
      const connection = wire(socket);
      const { clientLoginState, startLoginRequest } = opaque.client.startLogin({ password: input.code });
      connection.send({ type: 'login', protocol, message: startLoginRequest });
      const challenge = await connection.read('challenge');
      if (!wireValue(challenge.message)) throw failure('invalid-response');
      const auth = opaque.client.finishLogin({ clientLoginState, loginResponse: challenge.message, password: input.code });
      if (!auth) throw failure('invalid-code');
      connection.send({ type: 'proof', message: auth.finishLoginRequest, name,
        channel: channelProof(socket, auth.sessionKey, 'guest') });
      const offer = await connection.read('offer');
      if (!equal(offer.channel, channelProof(socket, auth.sessionKey, 'host'))) throw failure('untrusted');
      const peerName = deviceName(offer.name);
      const cert = socket.getPeerX509Certificate()?.toString();
      if (!cert || !peerName || !isSecret(offer.token) || !isServicePort(offer.port)) throw failure('invalid-response');
      controller.signal.throwIfAborted();
      if (active()) throw failure('busy');
      current.saving = true;
      update('saving');
      const next = { cert, ...(offer.groupMember===true && {groupMember:true}), token: offer.token, address: input.address, port: offer.port, peerName };
      try { await prepare(next); }
      catch { throw failure('storage'); }
      candidate = next;
      connection.send({ type: 'ready' });
      await connection.read('committed');
      await commit(next);
      update('paired');
      return {};
    } catch (error) {
      // If the final reply is lost, the saved candidate still has the verified identity and can retry the relay.
      if (candidate && !closed && error.reason !== 'storage') await commit(candidate).catch(() => {});
      const reason = controller.signal.aborted ? controller.signal.reason.reason
        : comparableErrors.has(error.reason) ? error.reason : !secured ? 'unreachable' : 'invalid-response';
      if (!closed) update(reason === 'cancelled' ? 'cancelled' : 'failed', reason);
      throw failure(reason);
    } finally {
      clearTimeout(timer);
      socket?.destroy();
      if (attempt === current) attempt = undefined;
    }
  }

  return {
    enable,
    async request(input) {
      if (['details', 'refresh'].includes(input?.action) && role === 'host' && !closed && !active()) {
        if (!listener?.listening) await enable();
        if (closed || !listener?.listening || active()) throw failure('unreachable');
        if (input.action === 'refresh' || nowMs() >= expiresAt) rotate();
        return { address, code, validForMs: Math.max(0, expiresAt - nowMs()) };
      }
      if (input?.action === 'join') return join(input);
      if (input?.action === 'cancel' && attempt && !attempt.saving) {
        attempt.controller.abort(failure('cancelled'));
        return {};
      }
      throw failure('busy');
    },
    close() {
      closed = true;
      listener?.close();
      for (const socket of sockets) socket.destroy();
      attempt?.controller.abort(failure('cancelled'));
    },
  };
}
