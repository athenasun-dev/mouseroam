// SPDX-License-Identifier: MPL-2.0
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs, { mkdir, mkdtemp, readFile, readdir, rename, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import { capacityIntervalBytes, maxArchiveBytes, receiveBytesNeeded, receiveCommittedFile, requireReceiveCapacity, validateFileDescriptor } from '../file-receipt.mjs';
import { describeFolder, publishCommittedFolder } from '../folder-transfer.mjs';

const folder = () => mkdtemp(join(tmpdir(), 'crossscreen-receipt-'));
const offerFor = (bytes, name = '跨屏样本.txt') => ({
  name, size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex'),
});

test('checks available user blocks before staging and rejects missing or invalid measurements', async (t) => {
  const directory = await folder();
  const bytes = Buffer.from('12345');
  let available = { bsize: 4096n, frsize: 4n, bavail: 1n, bfree: 9999n };
  const capacity = t.mock.method(fs, 'statfs', async () => {
    if (available instanceof Error) throw available;
    return available;
  });
  syncBuiltinESMExports();
  try {
    await requireReceiveCapacity(directory, 4);
    let read = false;
    async function* contents() { read = true; yield bytes; }
    await assert.rejects(receiveCommittedFile({ directory, offer: offerFor(bytes), stream: Readable.from(contents()),
      maxBytes: 5 }), { reason: 'full' });
    assert.equal(read, false);
    assert.deepEqual(await readdir(directory), []);
    available = { bsize: 4n, bavail: 2n };
    await requireReceiveCapacity(directory, 8);
    await assert.rejects(requireReceiveCapacity(directory, 9), { reason: 'full' });
    for (available of [{ bsize: 0n, bavail: 10n }, { bsize: 1n, bavail: -1n }, { bsize: 1n },
      { bsize: 1n, bavail: 10n, blocks: 1n }, new Error('filesystem not mounted')]) {
      await assert.rejects(requireReceiveCapacity(directory, 1), { reason: 'capacity-unknown' });
    }
    available = Object.assign(new Error('quota reached'), { code: 'EDQUOT' });
    await assert.rejects(requireReceiveCapacity(directory, 1), { reason: 'full' });
  } finally {
    capacity.mock.restore();
    syncBuiltinESMExports();
  }
});

test('budget covers the remaining batch and a folder being unpacked alongside its archive', () => {
  assert.equal(receiveBytesNeeded({ size: 32 }), 32);
  assert.equal(receiveBytesNeeded({ size: 32, folder: true }), 64);
  assert.equal(receiveBytesNeeded({ size: 32, folder: true }, 96), 96);
  assert.equal(receiveBytesNeeded({ size: 32, folder: true }, 50), 64);
});

test('temporary receive directory uses MouseRoam branding and disappears after commit', async () => {
  const directory = await folder();
  const bytes = Buffer.from('staged');
  async function* source() {
    const entries = await readdir(directory);
    assert.equal(entries.length, 1);
    assert.match(entries[0], /^\.mouseroam-incoming-.+$/);
    yield bytes;
  }
  const offer = offerFor(bytes);
  await receiveCommittedFile({ directory, offer, stream: Readable.from(source()), maxBytes: bytes.length });
  assert.deepEqual(await readdir(directory), [offer.name]);
});

test('publishes checked bytes without overwriting a concurrent transfer', async () => {
  const directory = await folder();
  const bytes = Buffer.from('file body');
  const offer = offerFor(bytes);
  const receive = () => receiveCommittedFile({ directory, offer, stream: Readable.from([bytes]), maxBytes: 1000 });
  const [first, second] = await Promise.all([receive(), receive()]);
  assert.deepEqual([first, second].map(({ path }) => basename(path)).sort(), ['跨屏样本 (2).txt', '跨屏样本.txt']);
  assert.deepEqual(await readFile(first.path), bytes);
  assert.deepEqual(await readFile(second.path), bytes);
  assert.equal((await readdir(directory)).length, 2);
});

test('a native drop refuses a replaced temporary file even when the source checksum matches', async () => {
  const directory = await folder();
  const bytes = Buffer.from('payload');
  const offer = offerFor(bytes);
  let temporary;
  async function* source() {
    yield bytes;
    temporary = join(directory,(await readdir(directory))[0],'contents.part');
    await rename(temporary, temporary + '.moved');
    await writeFile(temporary,'changed',{ flag:'wx' });
  }
  await assert.rejects(receiveCommittedFile({ directory, offer, stream: Readable.from(source()), maxBytes: 100 }),
    { reason:'destination' });
  assert.equal(await readFile(temporary,'utf8'),'changed');
  assert.ok(!(await readdir(directory)).includes(offer.name));
});

test('a replacement unpacking directory cannot be published or recursively removed', async () => {
  const directory = await folder();
  const archive = join(directory,'contents.part');
  const empty = Buffer.from([0,0,0,2,91,93]); // Length-prefixed empty manifest.
  await writeFile(archive,empty);
  let replacement;
  async function verifyArchive() {
    const unpack = (await readdir(directory)).find(name => name.startsWith('folder-'));
    if (!unpack || replacement) return;
    replacement = join(directory,unpack);
    await rename(replacement,replacement+'.moved');
    await mkdir(replacement);
    await writeFile(join(replacement,'user.txt'),'existing',{ flag:'wx' });
  }
  await assert.rejects(publishCommittedFolder(archive,directory,'arrived',undefined,empty.length,
    new AbortController().signal,verifyArchive), { reason:'destination' });
  assert.equal(await readFile(join(replacement,'user.txt'),'utf8'),'existing');
  assert.ok(!(await readdir(directory)).includes('arrived'));
});

test('accepts an empty file and rejects unsafe names, corruption, oversize, and cancellation', async () => {
  const directory = await folder();
  const empty = offerFor(Buffer.alloc(0), 'empty.txt');
  await receiveCommittedFile({ directory, offer: empty, stream: Readable.from([]), maxBytes: 0 });
  const bytes = Buffer.from('123');
  const offer = offerFor(bytes);
  const receive = (changes = {}) => receiveCommittedFile({
    directory, offer, stream: Readable.from([bytes]), maxBytes: 1000, ...changes,
  });
  await assert.rejects(receive({ offer: { ...offer, name: '../escape' } }), /file name/);
  await assert.rejects(receive({ offer: { ...offer, name: 'NUL.txt' } }), /file name/);
  await assert.rejects(receive({ stream: Readable.from([Buffer.from('321')]) }), /checksum/);
  await assert.rejects(receive({ stream: Readable.from([Buffer.from('1234')]) }), /exceeded/);
  const controller = new AbortController();
  async function* cancelled() {
    yield bytes.subarray(0, 1);
    controller.abort();
    yield bytes.subarray(1);
  }
  await assert.rejects(receive({ signal: controller.signal, stream: Readable.from(cancelled()) }), { name: 'AbortError' });
  assert.equal((await readFile(join(directory, 'empty.txt'))).length, 0);
  assert.deepEqual(await readdir(directory), ['empty.txt']);
});

test('ordinary files use safe offsets, folder staging budgets two copies, and custom quotas still apply', () => {
  const max = Number.MAX_SAFE_INTEGER;
  const big = { name: 'large.bin', size: max };
  assert.doesNotThrow(() => validateFileDescriptor(big, max));
  assert.equal(receiveBytesNeeded(big), max);
  assert.throws(() => validateFileDescriptor({ ...big, size: max + 1 }, max), { reason: 'limit' });
  assert.throws(() => validateFileDescriptor({ ...big, size: 1024 ** 3 + 1 }, 1024 ** 3), /file size/);
  assert.equal(receiveBytesNeeded({ size: maxArchiveBytes, folder: true }), max - 1);
  assert.throws(() => validateFileDescriptor({ ...big, folder: true }, max), { reason: 'limit' });
  assert.throws(() => receiveBytesNeeded({ size: maxArchiveBytes + 1, folder: true }), { reason: 'limit' });
  assert.throws(() => receiveBytesNeeded(big, max + 1), { reason: 'limit' });
});

test('folder streams seek across empty and nonempty entries without narrowing large offsets', async t => {
  const directory = await folder();
  const huge = 10 * 1024 ** 3;
  const marked = join(directory, 'b');
  await writeFile(join(directory, 'a'), '');
  await writeFile(marked, 'end');
  await writeFile(join(directory, 'c'), 'after');
  const original = { lstat: fs.lstat, open: fs.open };
  const fakeSize = info => Object.assign(info, { size: huge });
  const lstat = t.mock.method(fs, 'lstat', async (name, ...opts) => {
    const info = await original.lstat(name, ...opts);
    return name === marked ? fakeSize(info) : info;
  });
  const open = t.mock.method(fs, 'open', async (name, ...opts) => {
    if (name !== marked) return original.open(name, ...opts);
    const file = await original.open(name, ...opts);
    return {
      stat: async () => fakeSize(await file.stat()),
      read(buffer, offset, length, position) {
        assert.equal(position, huge - 3);
        return file.read(buffer, offset, length, 0);
      },
      close: () => file.close(),
    };
  });
  syncBuiltinESMExports();
  try {
    const archive = await describeFolder(directory, Number.MAX_SAFE_INTEGER);
    assert.ok(archive.size > huge);
    assert.equal((await archive.read(archive.size - 8, 8)).toString(), 'endafter');
    await assert.rejects(archive.read(archive.size - 8, 9), /Invalid folder/);
    await assert.rejects(describeFolder(directory, huge), { reason: 'limit' });
  } finally {
    open.mock.restore(); lstat.mock.restore(); syncBuiltinESMExports();
  }
});

test('a long local copy rechecks the remaining budget before publication', async t => {
  const directory = await folder();
  let calls = 0;
  const capacity = t.mock.method(fs, 'statfs', async () => ({ bsize: 1n,
    bavail: ++calls === 1 ? BigInt(capacityIntervalBytes + 2) : 1n }));
  syncBuiltinESMExports();
  const block = Buffer.alloc(1024 * 1024);
  async function* input() {
    for (let i = 0; i < capacityIntervalBytes / block.length; i++) yield block;
    yield Buffer.alloc(1);
  }
  try {
    await assert.rejects(receiveCommittedFile({ directory, maxBytes: Number.MAX_SAFE_INTEGER,
      offer: { name: 'growing.bin', size: capacityIntervalBytes + 1, sha256: '0'.repeat(64) },
      remainingBytes: capacityIntervalBytes + 2, stream: Readable.from(input()) }), { reason: 'full' });
    assert.equal(calls, 2);
    assert.deepEqual(await readdir(directory), []);
  } finally { capacity.mock.restore(); syncBuiltinESMExports(); }
});
