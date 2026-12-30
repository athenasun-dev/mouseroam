// SPDX-License-Identifier: MPL-2.0
import { createHash, timingSafeEqual } from 'node:crypto';
import { realpath, stat } from 'node:fs/promises';
import { isIP } from 'node:net';
import { Readable } from 'node:stream';
import { finished, pipeline } from 'node:stream/promises';
import { setTimeout as delay } from 'node:timers/promises';
import tls from 'node:tls';
import { sealAttachment } from './attachment-cache.mjs';
import { publishCommittedFolder } from './folder-transfer.mjs';
import { capacityIntervalBytes, createIncomingStage, publishCommittedFile, receiveBytesNeeded, receiveCommittedFile,
  requireReceiveCapacity, validateFileDescriptor, validateFileOffer } from './file-receipt.mjs';

const settings = { minVersion: 'TLSv1.2', allowHalfOpen: true };
const servername = 'cross-screen-prototype';
const blockSize = 256 * 1024;
const digestSize = 32;
// Only resumable transfers negotiate flow control. An old peer omits ALPN
// and sees the original stream, including the original final receipt.
const flowProtocol = 'mouseroam-file-flow/1';
const flowSettings = { ...settings, ALPNProtocols: [flowProtocol] };
const sliceSize = 16 * 1024;
const credit = Buffer.from([1]);
let interactiveUntil = 0;
export function notePointerMotion() {
  interactiveUntil = performance.now() + 900;
}

// A credit acknowledges bytes read, never a verified block or a durable save.
// Adjust once per window. Time includes both directions and receiver scheduling.
export function fileWindow(interactive = () => performance.now() < interactiveUntil, now = () => performance.now()) {
  let moving = interactive();
  // A new stream does not yet know the bottleneck or whether motion is about
  // to start. Keep the first half-second on the interactive budget even when idle.
  const warmUntil = now() + 500;
  let limit = 2;
  let remaining = limit;
  let minimum = Infinity, stalled = 0;
  return {
    limit() {
      const active = interactive();
      if (active && !moving) {
        limit = Math.min(limit, 2);
        remaining = limit;
      }
      moving = active;
      return limit;
    },
    acknowledge(count, elapsed) {
      minimum = Math.min(minimum, elapsed, 120);
      remaining -= count;
      if (remaining > 0) return;
      // A slow round trip alone does not mean a queue. Leave room for
      // bytes in flight, then bound excess delay above the observed floor.
      const responsive = moving || now() < warmUntil;
      const floor = responsive ? 1 : 2;
      const target = minimum + (responsive ? 11 : 44);
      if (elapsed > target + (responsive ? 6 : 20)) {
        if (limit === floor && ++stalled >= 4) {
          minimum = Math.min(120,elapsed);
          stalled = 0;
        }
        // Trim gently near the target on a high-latency path. Halving on
        // every small overshoot can leave the link idle for most of a trip.
        const trim = minimum > 20 && elapsed < target + minimum ? Math.ceil(limit / 8) : Math.ceil(limit / 2);
        limit = Math.max(floor, limit - trim);
      } else if (elapsed < target) limit = Math.min(responsive ? 32 : 96, limit + Math.ceil(limit / 4));
      if (limit > floor || elapsed <= target) stalled = 0;
      remaining = limit;
    },
  };
}

function sliceLength(bytes) {
  return bytes <= sliceSize + digestSize ? bytes : sliceSize;
}

function flowWriter(socket, input, signal, onNextBlock) {
  const window = fileWindow();
  const pending = [];
  let credits = 0;
  async function acknowledge() {
    signal.throwIfAborted();
    const { value, done } = await input.next();
    if (done) throw new FileConnectionError('File channel closed before flow feedback');
    if (!value.length || value.length > pending.length || value.some(byte => byte !== 1)) {
      throw new Error('Invalid file flow feedback');
    }
    window.acknowledge(value.length, performance.now() - pending[0]);
    pending.splice(0, value.length);
    // The digest shares the last slice. receiveBlocks cannot read a slice
    // of the next block until it has checked and written the previous one.
    // Use that fact for liveness only, never to select a resume offset.
    if (onNextBlock) {
      credits += value.length;
      while (credits > blockSize / sliceSize) {
        credits -= blockSize / sliceSize;
        onNextBlock();
      }
    }
  }
  return {
    async write(frame) {
      for (let start = 0; start < frame.length;) {
        while (pending.length >= window.limit()) await acknowledge();
        signal.throwIfAborted();
        const end = start + sliceLength(frame.length - start);
        pending.push(performance.now());
        await writeTo(socket, frame.subarray(start, end));
        start = end;
      }
    },
    async drain() {
      while (pending.length) await acknowledge();
    },
  };
}
const complete = Buffer.from('complete\n');
const reconnectDelays = [200, 500, 1000];
export const fileRecoveryWindow = 30_000;
// Hashing an offered source and unpacking a folder have no wire activity.
// Budget for slow storage without overflowing Node's signed 32-bit timer.
export function fileWaitMs(size = 0, minimum = 300_000) {
  return Math.min(0x7fffffff, minimum + Math.ceil(size / (1024 * 1024)) * 1000);
}
const networkErrors = new Set(['ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'EPIPE', 'ERR_STREAM_PREMATURE_CLOSE',
  'ERR_STREAM_DESTROYED', 'ERR_SOCKET_CLOSED']);

class FileConnectionError extends Error {}

function isConnectionError(error) {
  return error instanceof FileConnectionError || networkErrors.has(error?.code);
}

function authLine(pair, ticket) {
  if (typeof pair.token !== 'string' || !/^[a-f0-9]{64}$/.test(pair.token)
    || typeof ticket !== 'string' || !/^[a-f0-9]{32}$/.test(ticket)) {
    throw new Error('Invalid file-channel pairing data');
  }
  return `file ${pair.token} ${ticket}`;
}

function checkAddress(address) {
  if (isIP(address) !== 4 || !/^(10\.|127\.|192\.168\.|172\.(1[6-9]|2[0-9]|3[01])\.)/.test(address)) {
    throw new Error('Use a local IPv4 address for the prototype');
  }
}

function setupSocket(socket) {
  socket.setNoDelay(true);
  socket.on('error', () => {});
  socket.setTimeout(10000, () => socket.destroy(new FileConnectionError('File channel timed out')));
}

async function firstLine(input, remainder = Buffer.alloc(0)) {
  let prefix = Buffer.alloc(0);
  for (;;) {
    const { value, done } = remainder.length ? { value: remainder } : await input.next();
    remainder = Buffer.alloc(0);
    if (done) throw new FileConnectionError('File channel closed before acknowledgement');
    const index = value.indexOf(10);
    const length = index < 0 ? value.length : index;
    if (prefix.length + length > 128) throw new Error('Invalid file-channel header');
    prefix = Buffer.concat([prefix, value.subarray(0, length)]);
    if (index >= 0) return { line: prefix, remainder: value.subarray(index + 1) };
  }
}

async function* contents(first, input) {
  if (first.length) yield first;
  yield* input;
}

// The adapter calls confirm only after the destination reports a native drop.
export function prepareNativeDrop({ offer, signal, ...receiver }) {
  const descriptor = { name: offer.name, size: offer.size };
  const cancellation = new AbortController();
  const dropSignal = signal ? AbortSignal.any([signal, cancellation.signal]) : cancellation.signal;
  let confirmed = false;
  return {
    cancel: () => cancellation.abort(),
    async confirm(sha256) {
      dropSignal.throwIfAborted();
      if (confirmed) throw new Error('The drop was already confirmed');
      const committedOffer = { ...descriptor, sha256 };
      validateFileOffer(committedOffer, receiver.maxBytes);
      confirmed = true;
      await requireReceiveCapacity(receiver.directory, committedOffer.size);
      dropSignal.throwIfAborted();
      return openFileServer({ ...receiver, signal: dropSignal }, async (socket, input) => {
        const receipt = await receiveCommittedFile({ directory: receiver.directory, offer: committedOffer,
          targetName: receiver.targetName, maxBytes: receiver.maxBytes, signal: dropSignal,
          stream: Readable.from(contents(Buffer.alloc(0), input)) });
        socket.end('stored\n');
        return receipt;
      });
    },
  };
}

async function openFileServer({ pair, ticket, address, port = 0, signal, reconnect = false }, transfer) {
  checkAddress(address);
  const expected = Buffer.from(authLine(pair, ticket));
  signal?.throwIfAborted();
  let active;
  let finish;
  let fail;
  const result = new Promise((resolve, reject) => { finish = resolve; fail = reject; });
  // A bind or abort error may occur before the caller can obtain the result promise.
  result.catch(() => {});
  const sockets = new Set();
  const server = tls.createServer({ ...(reconnect ? flowSettings : settings), cert: pair.cert, key: pair.key, handshakeTimeout: 5000 }, async (socket) => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
    setupSocket(socket);
    try {
      const input = socket.iterator({ destroyOnReturn: false });
      const { line, remainder } = await firstLine(input);
      if (active || line.length !== expected.length || !timingSafeEqual(line, expected) || remainder.length) {
        socket.destroy();
        return;
      }
      active = socket;
      socket.write('ready\n');
      finish(await transfer(socket, input));
      stop();
    } catch (error) {
      socket.destroy();
      if (active === socket) {
        if (reconnect && !signal?.aborted && isConnectionError(error)) {
          active = undefined;
          return;
        }
        fail(error);
        stop();
      }
    }
  });
  server.maxConnections = 4;
  function stop() {
    signal?.removeEventListener('abort', abort);
    server.close();
    for (const socket of sockets) if (socket !== active) socket.destroy();
  }
  function abort() {
    stop();
    if (active) active.destroy();
    else fail(signal.reason);
  }
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, address, resolve);
  });
  server.on('error', (error) => { fail(error); stop(); });
  signal?.addEventListener('abort', abort, { once: true });
  if (signal?.aborted) abort();
  return { port: server.address()?.port, result };
}

async function connectFileServer({ pair, ticket, address, port, signal, reconnect = false }, transfer) {
  checkAddress(address);
  const header = authLine(pair, ticket);
  signal?.throwIfAborted();
  const socket = tls.connect({ ...(reconnect ? flowSettings : settings), host: address, port, ca: pair.cert, servername, rejectUnauthorized: true });
  const abort = () => socket.destroy();
  signal?.addEventListener('abort', abort, { once: true });
  setupSocket(socket);
  try {
    signal?.throwIfAborted();
    const input = socket.iterator({ destroyOnReturn: false });
    socket.write(`${header}\n`);
    const ready = await firstLine(input);
    if (ready.line.toString() !== 'ready' || (!reconnect && ready.remainder.length)) {
      throw new Error('File channel refused the transfer');
    }
    return await transfer(socket, input, ready.remainder);
  } finally {
    signal?.removeEventListener('abort', abort);
    socket.destroy();
  }
}

function writeTo(socket, data) {
  return new Promise((resolve, reject) => {
    const closed = () => reject(new FileConnectionError('File channel closed while writing'));
    if (socket.destroyed) { closed(); return; }
    socket.once('close', closed);
    socket.write(data, (error) => {
      socket.off('close', closed);
      if (error) reject(error);
      else resolve();
    });
  });
}

async function finishWriting(socket) {
  const flushed = finished(socket, { readable: false, cleanup: true });
  socket.end();
  await flushed;
}

async function expectPeerEnd(input) {
  if (!(await input.next()).done) throw new Error('Unexpected data after the file receipt');
}

function readBlock(input, remainder) {
  return async (length, flow) => {
    const frame = Buffer.allocUnsafe(length);
    let filled = 0;
    let boundary = flow ? sliceLength(length) : length;
    while (filled < length) {
      if (!remainder.length) {
        const { value, done } = await input.next();
        if (done) throw new FileConnectionError('File channel closed between blocks');
        remainder = value;
      }
      const count = Math.min(boundary - filled, remainder.length);
      remainder.copy(frame, filled, 0, count);
      remainder = remainder.subarray(count);
      filled += count;
      if (flow && filled === boundary) {
        await writeTo(flow, credit);
        boundary += sliceLength(length - filled);
      }
    }
    return frame;
  };
}

function sendBlocks({ offer, verifySource, read, progress, signal }, advanced) {
  return async (socket, input, initial) => {
    const { line, remainder } = await firstLine(input, initial);
    const match = /^offset (0|[1-9]\d*)$/.exec(line.toString());
    const offset = match ? Number(match[1]) : -1;
    if (remainder.length || offset < 0 || offset > offer.size || (offset !== offer.size && offset % blockSize)) {
      throw new Error('Invalid file resume offset');
    }
    await verifySource();
    await writeTo(socket, 'blocks\n');
    let confirmed = offset;
    const flow = socket.alpnProtocol === flowProtocol && flowWriter(socket, input, signal,
      advanced && (() => { confirmed += blockSize; advanced(confirmed); }));
    progress?.(offset);
    for (let position = offset; position < offer.size;) {
      signal.throwIfAborted();
      const length = Math.min(offer.size - position, blockSize);
      const data = await read(position, length);
      if (data.length !== length) throw new Error('Source changed while sending');
      const frame = Buffer.concat([createHash('sha256').update(data).digest(), data]);
      if (flow) await flow.write(frame);
      else await writeTo(socket, frame);
      position += length;
      progress?.(position);
    }
    if (flow) await flow.drain();
    await verifySource();
    if (offer.folder) socket.setTimeout(fileWaitMs(offer.size));
    await writeTo(socket, complete);
    const stored = await firstLine(input);
    if (stored.line.toString() !== 'stored' || stored.remainder.length) throw new Error('Peer did not confirm file delivery');
    advanced?.(offer.size);
    await writeTo(socket, 'received\n');
    await finishWriting(socket);
    await expectPeerEnd(input);
  };
}

async function storeBlock(file, data, offset) {
  let written = 0;
  while (written < data.length) {
    const { bytesWritten } = await file.write(data, written, data.length - written, offset + written);
    if (!bytesWritten) throw new Error('Could not save file block');
    written += bytesWritten;
  }
}

function receiveBlocks({ directory, targetName, offer, maxBytes, progress, signal, remainingBytes, pinnedDirectory, attachment, onCommit }, advanced) {
  validateFileOffer(offer, maxBytes);
  if (targetName !== undefined) validateFileDescriptor({ name: targetName, size: offer.size }, maxBytes);
  attachment?.reserve?.(offer, remainingBytes);
  let offset = 0;
  let stage;
  let receipt;
  let drained;
  let destination = pinnedDirectory;
  const digest = createHash('sha256');

  async function verifyDirectory() {
    const path = await realpath(directory);
    const current = await stat(path);
    if (destination && (destination.path !== path || destination.dev !== current.dev || destination.ino !== current.ino)) {
      throw Object.assign(new Error('Destination changed during the transfer'), { reason: 'destination' });
    }
    return { path, dev: current.dev, ino: current.ino };
  }

  async function transfer(socket, input) {
    signal.throwIfAborted();
    if (attachment) drained ??= attachment.started();
    const current = await verifyDirectory();
    // On reconnect the verified prefix is already on disk. A committed file
    // only needs its receipt re-sent, even if the disk is now full.
    if (!receipt) {
      await requireReceiveCapacity(current.path, receiveBytesNeeded(offer, remainingBytes) - offset);
      signal.throwIfAborted();
      if (stage) await stage.verify(offset);
      else {
        destination = current;
        stage = await createIncomingStage(current.path);
      }
    }
    await writeTo(socket, `offset ${offset}\n`);
    const ready = await firstLine(input);
    if (ready.line.toString() !== 'blocks') throw new Error('Unexpected file block header');
    const take = readBlock(input, ready.remainder);
    const required = receiveBytesNeeded(offer, remainingBytes);
    let checked = offset;
    while (offset < offer.size) {
      signal.throwIfAborted();
      const frame = await take(digestSize + Math.min(offer.size - offset, blockSize),
        socket.alpnProtocol === flowProtocol && socket);
      const payload = frame.subarray(digestSize);
      if (!timingSafeEqual(frame.subarray(0, digestSize), createHash('sha256').update(payload).digest())) {
        throw new Error('File block checksum did not match');
      }
      await storeBlock(stage.file, payload, offset);
      digest.update(payload);
      offset += payload.length;
      advanced?.(offset);
      if (offset - checked >= capacityIntervalBytes && offset < offer.size) {
        await requireReceiveCapacity(current.path, required - offset);
        checked = offset;
      }
      progress?.(offset);
      attachment?.progress?.(offset);
    }
    if (!(await take(complete.length)).equals(complete)) throw new Error('Invalid end of file stream');
    if (!receipt) {
      if (offer.folder) socket.setTimeout(fileWaitMs(offer.size));
      if (digest.digest('hex') !== offer.sha256) throw new Error('File checksum did not match the offer');
      await stage.file.sync();
      await verifyDirectory();
      if (offer.folder) await requireReceiveCapacity(current.path, offer.size);
      const sealed = attachment && await sealAttachment(stage, offer);
      const verify = attachment ? async bytes => {
        await verifyDirectory();
        await stage.verify(bytes);
      } : stage.verify;
      const args = [stage.temporary, current.path, offer.name, targetName, offset, signal, verify];
      receipt = await (offer.folder ? publishCommittedFolder(...args, Boolean(attachment), onCommit)
        : publishCommittedFile(...args, {onCommit}));
      if (attachment) attachment.stored(receipt, sealed);
    }
    await writeTo(socket, 'stored\n');
    // A TCP close alone cannot show that the source received the storage receipt.
    const acknowledged = await firstLine(input);
    if (acknowledged.line.toString() !== 'received' || acknowledged.remainder.length) {
      throw new Error('Peer did not acknowledge the file receipt');
    }
    await expectPeerEnd(input);
    await finishWriting(socket);
    return receipt;
  }

  return { transfer, async cleanup() {
    try { await stage?.cleanup(); }
    finally { drained?.(); }
  }};
}

export async function listenResumableFile(options) {
  const receiver = options.directory === undefined ? undefined : receiveBlocks(options);
  const transfer = receiver?.transfer ?? sendBlocks(options);
  const { port, result } = await openFileServer({ ...options, reconnect: true }, transfer);
  const settled = result.finally(() => receiver?.cleanup());
  settled.catch(() => {});
  return { port, result: settled };
}

export async function connectResumableFile(options) {
  let recoverUntil, attempts = 0, highWater = 0;
  function advanced(bytes) {
    // A new socket, resending a prefix, and local write completion do not
    // prove that an interruption has ended.
    if (bytes <= highWater) return;
    highWater = bytes;
    recoverUntil = undefined;
    attempts = 0;
  }
  const receiver = options.directory === undefined ? undefined : receiveBlocks(options, advanced);
  const transfer = receiver?.transfer ?? sendBlocks(options, advanced);
  try {
    for (;;) {
      try {
        return await connectFileServer({ ...options, reconnect: true }, transfer);
      } catch (error) {
        if (!isConnectionError(error)) throw error;
        recoverUntil ??= Date.now() + fileRecoveryWindow;
        const remaining = recoverUntil - Date.now();
        if (remaining <= 0) throw error;
        const backoff = reconnectDelays[attempts++] ?? 1500;
        await delay(Math.min(backoff, remaining), undefined, { signal: options.signal });
        if (Date.now() >= recoverUntil) throw error;
      }
    }
  } finally {
    await receiver?.cleanup();
  }
}

async function sendBody(socket, input, openStream, signal) {
  await pipeline(openStream(), socket, { end: false, signal });
  socket.end();
  const stored = await firstLine(input);
  if (stored.line.toString() !== 'stored' || stored.remainder.length) throw new Error('Peer did not confirm file delivery');
}

export function sendCommittedFile({ openStream, ...connection }) {
  return connectFileServer(connection, (socket, input) => sendBody(socket, input, openStream, connection.signal));
}

export function serveCommittedFile({ openStream, ...listener }) {
  return openFileServer(listener, async (socket, input) => {
    const pull = await firstLine(input);
    if (pull.line.toString() !== 'pull' || pull.remainder.length) throw new Error('Peer did not request the file body');
    return sendBody(socket, input, openStream, listener.signal);
  });
}

export function downloadCommittedFile({ directory, targetName, offer, maxBytes, ...connection }) {
  validateFileOffer(offer, maxBytes);
  return connectFileServer(connection, async (socket, input) => {
    await requireReceiveCapacity(directory, offer.size);
    connection.signal?.throwIfAborted();
    socket.write('pull\n');
    const receipt = await receiveCommittedFile({ directory, targetName, offer, maxBytes, signal: connection.signal,
      stream: Readable.from(contents(Buffer.alloc(0), input)) });
    await new Promise((resolve, reject) => {
      socket.once('error', reject);
      socket.end('stored\n', resolve);
    });
    return receipt;
  });
}

async function receiveClipboardBytes(socket, input, size, sha256) {
  const body = Buffer.allocUnsafe(size);
  const digest = createHash('sha256');
  let offset = 0;
  for await (const chunk of input) {
    if (offset + chunk.length > size) throw new Error('Clipboard image exceeds the announced size');
    chunk.copy(body, offset);
    digest.update(chunk);
    offset += chunk.length;
  }
  if (offset !== size || digest.digest('hex') !== sha256) throw new Error('Clipboard image did not pass verification');
  await new Promise((resolve, reject) => {
    socket.once('error', reject);
    socket.end('stored\n', resolve);
  });
  return body;
}

export function acceptClipboardImage({ size, sha256, ...listener }) {
  return openFileServer(listener, (socket, input) => receiveClipboardBytes(socket, input, size, sha256));
}

export function downloadClipboardImage({ size, sha256, ...connection }) {
  return connectFileServer(connection, (socket, input) => {
    socket.write('pull\n');
    return receiveClipboardBytes(socket, input, size, sha256);
  });
}
