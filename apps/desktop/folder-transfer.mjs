// SPDX-License-Identifier: MPL-2.0
import { constants, createReadStream, createWriteStream } from 'node:fs';
import { createHash } from 'node:crypto';
import { lstat, mkdir, mkdtemp, open, readdir, rename, rm, rmdir } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { validateFileDescriptor } from './file-receipt.mjs';

const MAX_ENTRIES = 4096;
const MAX_MANIFEST = 1024 * 1024;
const MAX_DEPTH = 32;

function invalid() { return new Error('Invalid folder transfer'); }

function sameFile(first, second) {
  return ['dev', 'ino', 'size', 'mtimeMs', 'ctimeMs'].every((key) => first[key] === second[key]);
}

function validatePath(parts) {
  if (!Array.isArray(parts) || !parts.length || parts.length > MAX_DEPTH) throw invalid();
  for (const name of parts) validateFileDescriptor({ name, size: 0 }, 0);
}

export async function describeFolder(path, maxBytes, signal, progress) {
  const entries = [];
  const contents = [];
  // Local only. A child can be replaced without changing the parent directory's timestamps.
  const identity = createHash('sha256');
  let size = 0;

  async function walk(directory, parent) {
    const children = await readdir(directory);
    progress?.();
    children.sort();
    for (const name of children) {
      signal?.throwIfAborted();
      if (entries.length >= MAX_ENTRIES) throw invalid();
      const parts = [...parent, name];
      validatePath(parts);
      const child = join(directory, name);
      const info = await lstat(child);
      identity.update(JSON.stringify([parts, info.dev, info.ino, info.size, info.mtimeMs, info.ctimeMs]));
      progress?.();
      if (info.isDirectory() && !info.isSymbolicLink()) {
        entries.push({ parts, directory: true });
        await walk(child, parts);
      } else if (info.isFile() && !info.isSymbolicLink()) {
        size += info.size;
        if (size > maxBytes) throw invalid();
        entries.push({ parts, size: info.size });
        contents.push({ path: child, info });
      } else throw invalid();
    }
  }

  await walk(path, []);
  const manifest = Buffer.from(JSON.stringify(entries));
  if (manifest.length > MAX_MANIFEST || size + manifest.length + 4 > maxBytes) throw invalid();
  const header = Buffer.allocUnsafe(manifest.length + 4);
  header.writeUInt32BE(manifest.length);
  manifest.copy(header, 4);
  const prefix = [{ start: 0, end: header.length, body: header }];
  let start = header.length;
  for (const source of contents) {
    const end = start + source.info.size;
    if (end > start) prefix.push({ start, end, ...source });
    start = end;
  }

  async function read(position, length) {
    const result = Buffer.allocUnsafe(length);
    let written = 0;
    for (const chunk of prefix) {
      const cursor = position + written;
      if (chunk.end <= cursor) continue;
      const offset = cursor - chunk.start;
      const count = Math.min(length - written, chunk.end - cursor);
      if (chunk.body) chunk.body.copy(result, written, offset, offset + count);
      else {
        const before = await lstat(chunk.path);
        if (!before.isFile() || !sameFile(before, chunk.info)) throw invalid();
        const file = await open(chunk.path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
        try {
          if (!sameFile(await file.stat(), chunk.info)) throw invalid();
          let copied = 0;
          while (copied < count) {
            const { bytesRead } = await file.read(result, written + copied, count - copied, offset + copied);
            if (bytesRead === 0) throw invalid();
            copied += bytesRead;
          }
          if (!sameFile(await file.stat(), chunk.info)) throw invalid();
        } finally { await file.close(); }
      }
      written += count;
      if (written === length) return result;
    }
    if (written !== length) throw invalid();
    return result;
  }

  return { name: basename(path), size: start, read, identity: identity.digest('hex') };
}

async function manifestAt(path, size) {
  const file = await open(path, 'r');
  try {
    const header = Buffer.alloc(4);
    if ((await file.read(header, 0, 4, 0)).bytesRead !== 4) throw invalid();
    const count = header.readUInt32BE();
    if (count < 2 || count > MAX_MANIFEST || count + 4 > size) throw invalid();
    const body = Buffer.alloc(count);
    if ((await file.read(body, 0, count, 4)).bytesRead !== count) throw invalid();
    const entries = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body));
    if (!Array.isArray(entries) || entries.length > MAX_ENTRIES) throw invalid();
    const paths = new Map([['', true]]);
    let offset = count + 4;
    for (const entry of entries) {
      validatePath(entry.parts);
      const key = entry.parts.map((name) => name.normalize('NFC').toLowerCase()).join('/');
      if (paths.has(key) || paths.get(key.split('/').slice(0, -1).join('/')) !== true) throw invalid();
      paths.set(key, entry.directory === true);
      if (entry.directory === true) {
        if (entry.size !== undefined) throw invalid();
      } else {
        if (!Number.isSafeInteger(entry.size) || entry.size < 0 || entry.size > size - offset) throw invalid();
        entry.offset = offset;
        offset += entry.size;
      }
    }
    if (offset !== size) throw invalid();
    return entries;
  } finally { await file.close(); }
}

async function publishDirectory(source, parent, name, signal, verify) {
  for (let attempt = 0; attempt < 100; attempt++) {
    await verify();
    signal?.throwIfAborted();
    const label = attempt ? `${name} (${attempt + 1})` : name;
    const destination = join(parent, label);
    try { await mkdir(destination, { mode: 0o700 }); }
    catch (error) { if (error.code === 'EEXIST') continue; throw error; }
    try {
      // Windows refuses to rename a directory over even an empty directory.
      if (process.platform === 'win32') await rmdir(destination);
      await rename(source, destination);
      return destination;
    } catch (error) {
      if (process.platform !== 'win32') await rmdir(destination).catch(() => {});
      if (error.code !== 'EEXIST' && error.code !== 'ENOTEMPTY') throw error;
    }
  }
  throw new Error('No available destination folder name');
}

export async function publishCommittedFolder(archive, parent, name, targetName, size, signal, verifyArchive) {
  await verifyArchive(size);
  const entries = await manifestAt(archive, size);
  const staging = await mkdtemp(join(dirname(archive), 'folder-'));
  const identity = await lstat(staging, { bigint: true });
  async function verifyFolder() {
    await verifyArchive(size);
    const current = await lstat(staging, { bigint: true });
    if (!current.isDirectory() || current.dev !== identity.dev || current.ino !== identity.ino)
      throw Object.assign(new Error('Unpacking directory changed'), { reason: 'destination' });
  }
  let published = false;
  try {
    for (const entry of entries) {
      await verifyFolder();
      signal.throwIfAborted();
      const path = join(staging, ...entry.parts);
      if (entry.directory === true) await mkdir(path, { mode: 0o700 });
      else {
        const stream = entry.size
          ? createReadStream(archive, { start: entry.offset, end: entry.offset + entry.size - 1 }) : Readable.from([]);
        await pipeline(stream, createWriteStream(path, { flags: 'wx', mode: 0o600, flush: true }), { signal });
      }
    }
    const path = await publishDirectory(staging, parent, targetName ?? name, signal, verifyFolder);
    published = true;
    return { path, bytes: size };
  } finally {
    // Do not remove a different directory now occupying the staging path.
    if (!published && await verifyFolder().then(() => true, () => false)) {
      await rm(staging, { recursive: true, force: true });
    }
  }
}
