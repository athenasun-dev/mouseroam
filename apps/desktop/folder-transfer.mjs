// SPDX-License-Identifier: MPL-2.0
import { constants, createReadStream } from 'node:fs';
import { createHash } from 'node:crypto';
import { lstat, mkdir, mkdtemp, open, readdir, realpath, rename, rmdir, unlink } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { fileLimitError, maxArchiveBytes, validateFileDescriptor } from './file-receipt.mjs';

const MAX_ENTRIES = 4096;
const MAX_MANIFEST = 1024 * 1024;
const MAX_DEPTH = 32;

const changed = () => Object.assign(new Error('Unpacking directory changed'), { reason: 'destination' });
const inspect = path => lstat(path, { bigint: true });
const identity = s => [s.dev, s.ino, s.birthtimeNs].join(':');
const keyFor = parts => parts.join('/').normalize('NFC');

// Only entries actually created by this unpacker may be retired. Parent
// timestamps change as children are added and removed, so pin directories by
// identity and files by both identity and their post-close timestamps.
function entryStamp(s) {
  if (s.isDirectory()) return 'dir:' + identity(s);
  if (!s.isFile() || s.nlink !== 1n) throw changed();
  return ['file', identity(s), s.size, s.mtimeNs, s.ctimeNs].join(':');
}

function folderStamp(entries) {
  const digest = createHash('sha256');
  for (const name of [...entries.keys()].sort()) {
    digest.update(JSON.stringify([name, entries.get(name).stamp]));
  }
  return digest.digest('hex');
}

async function checkEntry(root, entries, parts) {
  const path = join(root, ...parts);
  const entry = entries.get(keyFor(parts));
  if (!entry || entryStamp(await inspect(path)) !== entry.stamp) throw changed();
  // An ancestor could have been moved, then linked back under the same name.
  // Checking only its descendant's inode would allow writes outside staging.
  if (entry.directory && (await realpath(path)).normalize('NFC') !== path.normalize('NFC')) throw changed();
  return path;
}

async function discardOwned(root, entries, verify) {
  for (const { parts, directory } of [...entries.values()].reverse()) {
    await verify();
    if (parts.length > 1) await checkEntry(root, entries, parts.slice(0, -1));
    const path = await checkEntry(root, entries, parts);
    if (directory) await rmdir(path);
    else await unlink(path);
  }
}

// A compact receipt remains bounded even for 4096 entries. Never follow a
// link, accept an extra entry as our own, or remove a tree recursively.
export async function checkCommittedFolder(root, expected, retire = false) {
  const entries = new Map();
  const verify = () => checkEntry(root, entries, []);
  async function visit(parts) {
    const path = join(root, ...parts);
    const info = await inspect(path);
    const key = keyFor(parts);
    if ((!parts.length && !info.isDirectory()) || entries.size > MAX_ENTRIES || entries.has(key)) throw changed();
    entries.set(key, { parts, directory: info.isDirectory(), stamp: entryStamp(info) });
    if (info.isDirectory()) {
      for (const name of await readdir(path)) {
        const child = [...parts, name];
        validatePath(child);
        await visit(child);
      }
      await checkEntry(root, entries, parts);
    }
  }
  await visit([]);
  if (folderStamp(entries) !== expected) throw changed();
  await verify();
  if (retire) await discardOwned(root, entries, verify);
}

function invalid() { return new Error('Invalid folder transfer'); }

function sameFile(first, second) {
  return ['dev', 'ino', 'size', 'mtimeMs', 'ctimeMs'].every((key) => first[key] === second[key]);
}

function validatePath(parts) {
  if (!Array.isArray(parts) || !parts.length || parts.length > MAX_DEPTH) throw invalid();
  for (const name of parts) validateFileDescriptor({ name, size: 0 }, 0);
}

export async function describeFolder(path, maxBytes, signal, progress) {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) throw invalid();
  maxBytes = Math.min(maxBytes, maxArchiveBytes);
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
      if (entries.length >= MAX_ENTRIES) throw fileLimitError();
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
        if (!Number.isSafeInteger(info.size) || info.size > maxBytes - size) throw fileLimitError();
        size += info.size;
        entries.push({ parts, size: info.size });
        contents.push({ path: child, info });
      } else throw invalid();
    }
  }

  await walk(path, []);
  const manifest = Buffer.from(JSON.stringify(entries));
  if (manifest.length > MAX_MANIFEST || manifest.length + 4 > maxBytes - size) throw fileLimitError();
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
    if (!Number.isSafeInteger(length) || length < 0 || !Number.isSafeInteger(position) ||
        position < 0 || length > start - position) throw invalid();
    const result = Buffer.allocUnsafe(length);
    // Random-access resume and large folders should not rescan every previous entry per block.
    let lo = 0, hi = prefix.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (prefix[mid].end <= position) lo = mid + 1;
      else hi = mid;
    }
    let written = 0;
    for (let i = lo; i < prefix.length; i++) {
      signal?.throwIfAborted();
      const chunk = prefix[i];
      const cursor = position + written;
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

async function publishDirectory(source, parent, name, signal, verify, onCommit) {
  for (let attempt = 0; attempt < 100; attempt++) {
    await verify();
    signal?.throwIfAborted();
    const label = attempt ? `${name} (${attempt + 1})` : name;
    const destination = join(parent, label);
    try { await mkdir(destination, { mode: 0o700 }); }
    catch (error) { if (error.code === 'EEXIST') continue; throw error; }
    const placeholder = entryStamp(await inspect(destination));
    const unchanged = async () => entryStamp(await inspect(destination)) === placeholder;
    try {
      await verify();
      signal?.throwIfAborted();
      if (!await unchanged()) throw changed();
      // Windows refuses to rename a directory over even an empty directory.
      if (process.platform === 'win32') await rmdir(destination);
      signal?.throwIfAborted();
      onCommit?.();
      await rename(source, destination);
      return destination;
    } catch (error) {
      if (process.platform !== 'win32' && await unchanged().catch(() => false)) await rmdir(destination).catch(() => {});
      if (error.code !== 'EEXIST' && error.code !== 'ENOTEMPTY') throw error;
    }
  }
  throw new Error('No available destination folder name');
}

export async function publishCommittedFolder(archive, parent, name, targetName, size, signal, verifyArchive, track = false, onCommit) {
  if (!Number.isSafeInteger(size) || size > maxArchiveBytes) throw fileLimitError();
  await verifyArchive(size);
  const entries = await manifestAt(archive, size);
  const staging = await mkdtemp(join(await realpath(dirname(archive)), 'folder-'));
  const owned = new Map();
  const remember = (parts, info) => owned.set(keyFor(parts), {
    parts, directory: info.isDirectory(), stamp: entryStamp(info),
  });
  const initial = await inspect(staging);
  if (!initial.isDirectory()) throw changed();
  remember([], initial);
  async function verifyFolder() {
    await verifyArchive(size);
    await checkEntry(staging, owned, []);
  }
  let published = false;
  try {
    for (const entry of entries) {
      await verifyFolder();
      signal.throwIfAborted();
      if (entry.parts.length > 1) await checkEntry(staging, owned, entry.parts.slice(0, -1));
      const path = join(staging, ...entry.parts);
      if (entry.directory === true) {
        await mkdir(path, { mode: 0o700 });
        const created = await inspect(path);
        if (!created.isDirectory()) throw changed();
        remember(entry.parts, created);
      } else {
        const output = await open(path, 'wx', 0o600);
        let after;
        try {
          if (entry.size) {
            const stream = createReadStream(archive, { start: entry.offset, end: entry.offset + entry.size - 1 });
            try { await output.writeFile(stream, { signal }); }
            finally { stream.destroy(); }
          }
          await output.sync();
        } finally {
          const before = await output.stat({ bigint: true }).finally(() => output.close());
          after = await inspect(path);
          if (!after.isFile() || identity(before) !== identity(after) || before.size !== after.size) throw changed();
          remember(entry.parts, after);
        }
        if (after.size !== BigInt(entry.size)) throw invalid();
      }
    }
    const path = await publishDirectory(staging, parent, targetName ?? name, signal, verifyFolder, onCommit);
    published = true;
    return { path, bytes: size, ...(track && { folderStamp: folderStamp(owned) }) };
  } finally {
    if (!published) await discardOwned(staging, owned, verifyFolder).catch(() => {});
  }
}
