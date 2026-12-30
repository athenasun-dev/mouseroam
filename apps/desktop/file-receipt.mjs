// SPDX-License-Identifier: MPL-2.0
import { createHash } from 'node:crypto';
import { link, lstat, mkdtemp, open, realpath, rmdir, statfs, unlink } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';

export const maxArchiveBytes = Math.floor(Number.MAX_SAFE_INTEGER / 2);
export const capacityIntervalBytes = 64 * 1024 * 1024;
export const fileLimitError = () => Object.assign(new Error('File transfer limit exceeded'), { reason: 'limit' });

export function validateFileDescriptor({ name, size, folder }, maxBytes) {
  if (typeof name !== 'string' || !name || Buffer.byteLength(name) > 200
    || /[<>:"/\\|?*\u0000-\u001f]|[ .]$/.test(name)
    || /^(con|prn|aux|nul|conin\$|conout\$|com[1-9¹²³]|lpt[1-9¹²³])\s*(\.|$)/i.test(name)) {
    throw new Error('Invalid file name');
  }
  if (Number.isInteger(size) && (size > Number.MAX_SAFE_INTEGER || (folder && size > maxArchiveBytes))) {
    throw fileLimitError();
  }
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0
    || !Number.isSafeInteger(size) || size < 0 || size > maxBytes) {
    throw new Error('Invalid file size');
  }
}

export function validateFileOffer(offer, maxBytes) {
  validateFileDescriptor(offer, maxBytes);
  if (typeof offer.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(offer.sha256)) throw new Error('Invalid SHA-256');
}

// A folder's archive and the extracted copy coexist until publication. A normal
// file is published by hard link, so its staged bytes are not counted twice.
export function receiveBytesNeeded(offer, remaining = offer.size) {
  if (!Number.isSafeInteger(remaining) || !Number.isSafeInteger(offer.size) ||
      remaining < offer.size || offer.size < 0 || (offer.folder && offer.size > maxArchiveBytes)) throw fileLimitError();
  return Math.max(remaining, offer.folder ? 2 * offer.size : offer.size);
}

export async function requireReceiveCapacity(directory, requiredBytes) {
  if (!Number.isSafeInteger(requiredBytes) || requiredBytes < 0) throw new Error('Invalid receive size');
  try {
    const { bavail, bsize, frsize, blocks } = await statfs(directory, { bigint: true });
    // Use blocks available to the current user, excluding reserved system space.
    // libuv builds without f_frsize expose only bsize.
    const unit = frsize || bsize;
    if (typeof unit !== 'bigint' || unit <= 0n || typeof bavail !== 'bigint' || bavail < 0n
      || (typeof blocks === 'bigint' && bavail > blocks)) throw new Error('Invalid filesystem capacity');
    if (bavail * unit < BigInt(requiredBytes)) throw Object.assign(new Error('Insufficient disk space'), { code: 'ENOSPC' });
  } catch (error) {
    const reason = ['ENOSPC', 'EDQUOT'].includes(error.code) ? 'full' : 'capacity-unknown';
    throw Object.assign(new Error(reason), { reason });
  }
}

export async function createIncomingStage(directory) {
  const staging = await mkdtemp(join(directory, '.mouseroam-incoming-'));
  const temporary = join(staging, 'contents.part');
  const container = await lstat(staging, { bigint: true });
  let file, identity;
  const changed = () => Object.assign(new Error('Destination changed during transfer'), { reason: 'destination' });
  async function checkContainer() {
    const current = await lstat(staging, { bigint: true }).catch(() => { throw changed(); });
    if (!current.isDirectory() || current.dev !== container.dev || current.ino !== container.ino) throw changed();
  }
  // The checksum covers bytes written to the open handle. Publication and
  // cleanup use paths, which may have been replaced during the transfer.
  async function verify(bytes) {
    await checkContainer();
    const current = await lstat(temporary, { bigint: true }).catch(() => { throw changed(); });
    if (!current.isFile() || current.dev !== identity.dev || current.ino !== identity.ino
      || (bytes !== undefined && (current.size !== BigInt(bytes) || current.nlink !== 1n))) throw changed();
  }
  async function cleanup() {
    await file?.close().catch(() => {});
    if (identity) await verify().then(() => unlink(temporary)).catch(() => {});
    await checkContainer().then(() => rmdir(staging)).catch(() => {});
  }
  try {
    if (!container.isDirectory()) throw changed();
    file = await open(temporary, 'wx', 0o600);
    identity = await file.stat({ bigint: true });
    return { file, temporary, verify, cleanup };
  } catch (error) {
    await cleanup();
    throw error;
  }
}

export async function publishCommittedFile(temporary, path, name, targetName, bytes, signal, verify, {onCommit} = {}) {
  const extension = extname(name);
  const stem = name.slice(0, name.length - extension.length);
  for (let index = 0; index < (targetName === undefined ? 100 : 1); index += 1) {
    await verify(bytes);
    signal?.throwIfAborted();
    const target = join(path, targetName ?? (index === 0 ? name : `${stem} (${index + 1})${extension}`));
    try {
      // Publishing a hard link is atomic and fails if the destination name exists.
      onCommit?.();
      await link(temporary, target);
      return { path: target, bytes };
    } catch (error) {
      if (error.code !== 'EEXIST' || targetName !== undefined) throw error;
    }
  }
  throw new Error('No available destination file name');
}

// The local drop controller is responsible for invoking this function after the native drop.
// The directory and byte limit are local decisions. The peer supplies only the offer and stream.
export async function receiveCommittedFile({ directory, targetName, offer, stream, maxBytes, signal, beforePublish, onCommit, progress, remainingBytes = offer.size }) {
  validateFileOffer(offer, maxBytes);
  if (targetName !== undefined) validateFileDescriptor({ name: targetName, size: offer.size }, maxBytes);
  signal?.throwIfAborted();

  const path = await realpath(directory);
  await requireReceiveCapacity(path, receiveBytesNeeded(offer, remainingBytes));
  signal?.throwIfAborted();
  const stage = await createIncomingStage(path);
  const digest = createHash('sha256');
  let received = 0, checked = 0;
  const checker = new Transform({
    transform(chunk, _encoding, done) {
      if (chunk.length > offer.size - received) return done(new Error('File exceeded the offered size'));
      digest.update(chunk);
      received += chunk.length;
      progress?.(received);
      if (received - checked >= capacityIntervalBytes && received < offer.size) {
        checked = received;
        requireReceiveCapacity(path, remainingBytes - received).then(() => done(null, chunk), done);
      } else done(null, chunk);
    },
  });

  try {
    const output = stage.file.createWriteStream({ flush: true });
    await pipeline(stream, checker, output, { signal });
    if (received !== offer.size || digest.digest('hex') !== offer.sha256) {
      throw new Error('File size or checksum did not match the offer');
    }

    const verify = beforePublish ? async bytes => {
      await stage.verify(bytes);
      await beforePublish(path, await lstat(stage.temporary, {bigint:true}));
    } : stage.verify;
    return await publishCommittedFile(stage.temporary, path, offer.name, targetName, received, signal, verify, {onCommit});
  } finally {
    await stage.cleanup();
  }
}
