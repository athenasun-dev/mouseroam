// SPDX-License-Identifier: MPL-2.0
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { link, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createAttachmentCache } from '../attachment-cache.mjs';
import { connectResumableFile, listenResumableFile } from '../file-channel.mjs';
import { describeFolder, publishCommittedFolder } from '../folder-transfer.mjs';

const valid = () => true;
const relay = { relay: true };
const folder = { name: '资料夹', size: 0, folder: true };
const file = { name: '说明.txt', size: 4 };
const budget = 1024 ** 3;
const missing = path => assert.rejects(lstat(path), { code: 'ENOENT' });

async function fixture() {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'mouseroam-review-relay-cache-')));
  let now = Date.now();
  const open = () => createAttachmentCache(join(base, 'scope'), { base, now: () => now });
  return { base, open, expire() { now += 24 * 3600 * 1000 + 1; } };
}

async function save(target) {
  const path = join(target.pinned.path, file.name);
  await writeFile(path, 'data', { flag: 'wx' });
  target.stored({ path, bytes: 4 }, await lstat(path, { bigint: true }));
}

async function sample(base) {
  const source = join(base, folder.name);
  await mkdir(join(source, '嵌套', '空目录'), { recursive: true });
  await writeFile(join(source, '嵌套', '内容.txt'), 'copy');
  await writeFile(join(source, '空文件'), '');
  const tree = await describeFolder(source, budget);
  const data = await tree.read(0, tree.size);
  const archive = join(base, 'archive');
  await writeFile(archive, data);
  const offer = { ...folder, size: tree.size };
  async function unpack(target) {
    target.reserve(offer);
    const receipt = await publishCommittedFolder(archive, target.pinned.path, offer.name, undefined,
      tree.size, new AbortController().signal, async () => {}, true);
    target.stored(receipt, await lstat(archive, { bigint: true }));
    return receipt.path;
  }
  return { data, offer, unpack, archive };
}

test('relay receives a whole mixed batch over TLS, reports cumulative bytes and expires intact trees', async () => {
  const { base, open, expire } = await fixture();
  const { data, offer } = await sample(base);
  const cache = open(), selection = {}, events = [];
  const pair = join(base, 'pair');
  const peer = fileURLToPath(new URL('../../../prototypes/dual-device-native/relay/peer.mjs', import.meta.url));
  execFileSync(process.execPath, [peer, 'init', pair]);
  const host = JSON.parse(await readFile(join(pair, 'host.json')));
  const guest = JSON.parse(await readFile(join(pair, 'guest.json')));
  const total = file.size + offer.size;
  const paths = await cache.prepare([file, folder], async target => {
    for (const [desc, bytes, remainingBytes] of [[file, Buffer.from('data'), total], [offer, data, offer.size]]) {
      const packet = { ...desc, sha256: createHash('sha256').update(bytes).digest('hex') };
      const options = { offer: packet, signal: AbortSignal.timeout(6000), maxBytes: budget,
        ticket: randomBytes(16).toString('hex'), address: '127.0.0.1' };
      target.reserve(packet, remainingBytes);
      const receive = { directory: target.pinned.path, pinnedDirectory: target.pinned,
        attachment: target, remainingBytes };
      const send = { async verifySource() {}, read: (offset, length) => bytes.subarray(offset, offset + length) };
      const listener = await listenResumableFile({ ...options, pair: host, ...(desc.folder ? receive : send) });
      await Promise.all([listener.result, connectResumableFile({ ...options, pair: guest,
        port: listener.port, ...(desc.folder ? send : receive) })]);
    }
  }, valid, selection, { relay: true, progress: (bytes, total) => events.push([bytes, total]) });
  assert.deepEqual(events.at(0), [0, total]);
  assert.ok(events.some(([bytes]) => bytes === file.size));
  assert.deepEqual(events.at(-1), [total, total]);
  assert.ok(events.every(([bytes, size], index) => size === total && (!index || bytes >= events[index-1][0])));
  assert.equal(await readFile(paths[0], 'utf8'), 'data');
  assert.equal(await readFile(join(paths[1], '嵌套', '内容.txt'), 'utf8'), 'copy');
  assert.deepEqual(await readdir(join(paths[1], '嵌套', '空目录')), []);
  assert.equal((await lstat(join(paths[1], '空文件'))).size, 0);
  assert.deepEqual(await cache.verified(selection), paths);
  assert.deepEqual(await cache.prepare([file, folder], assert.fail, valid, selection, relay), paths);
  expire();
  assert.equal(await cache.verified(selection), null);
  await open().prune();
  await missing(dirname(paths[0]));
  assert.equal(await readFile(join(base, folder.name, '嵌套', '内容.txt'), 'utf8'), 'copy');
});

test('two independent relays share one budget, refuse duplicate work and keep ordinary paste exclusive', async () => {
  const { open } = await fixture();
  const cache = open(), first = {}, barrier = Promise.withResolvers(), entered = Promise.withResolvers();
  const pending = cache.prepare([file], async target => {
    await save(target);
    entered.resolve();
    await barrier.promise;
  }, valid, first, relay);
  await entered.promise;
  try {
    await assert.rejects(cache.prepare([file], save, valid, first, relay), { reason: 'busy' });
    await assert.rejects(cache.prepare([file], save, valid), { reason: 'busy' });
    await assert.rejects(cache.prepare([{ ...file, size: budget }], assert.fail, valid, {}, relay), { reason: 'full' });
    await assert.rejects(cache.prepare([folder], target => {
      target.reserve({ ...folder, size: budget });
    }, valid, {}, relay), { reason: 'full' });
    const [second] = await cache.prepare([file], async target => {
      await assert.rejects(cache.prepare([file], save, valid, {}, relay), { reason: 'busy' });
      await save(target);
    }, valid, {}, relay);
    assert.equal(await readFile(second, 'utf8'), 'data');
  } finally { barrier.resolve(); }
  const [path] = await pending;
  assert.equal(await readFile(path, 'utf8'), 'data');
  await cache.prepare([file], async target => {
    await assert.rejects(cache.prepare([file], save, valid, {}, relay), { reason: 'busy' });
    await save(target);
  }, valid);
});

test('known and deferred folders reject changed offers, invalid totals and unsafe archive paths', async () => {
  const { open, base } = await fixture();
  const cache = open();
  const reject = (list, offer, remaining) => assert.rejects(cache.prepare(list,
    target => target.reserve(offer, remaining), valid, {}, relay), { reason: 'source' });
  await reject([folder], { ...folder, size: 5 });
  await reject([folder], { ...folder, size: 6, name: 'other' });
  await reject([folder], { ...folder, size: 6, folder: false });
  await reject([{ ...folder, size: 7 }], { ...folder, size: 6 });
  await reject([folder, file], { ...folder, size: 6 }, 9);
  const archive = join(base, 'invalid');
  const manifest = Buffer.from(JSON.stringify([{ parts: ['..', 'outside'], size: 0 }]));
  const header = Buffer.alloc(4);
  header.writeUInt32BE(manifest.length);
  await writeFile(archive, Buffer.concat([header, manifest]));
  const before = await readdir(base, { recursive: true });
  await assert.rejects(publishCommittedFolder(archive, base, folder.name, undefined, manifest.length + 4,
    new AbortController().signal, async () => {}, true));
  assert.deepEqual(await readdir(base, { recursive: true }), before);
});

test('changed descendants, extra files and links block both reuse and reclamation after restart', async () => {
  const { base, open, expire } = await fixture();
  const { offer, unpack } = await sample(base);
  const cache = open(), saved = [];
  for (const change of ['extra', 'replace', 'symlink', 'hardlink']) {
    const selection = {};
    const [path] = await cache.prepare([offer], unpack, valid, selection, relay);
    const nested = join(path, '嵌套');
    const content = join(nested, '内容.txt');
    if (change === 'extra') await writeFile(join(nested, 'user'), 'mine');
    if (change === 'replace') {
      await rename(content, join(base, 'saved'));
      await writeFile(content, 'mine');
    }
    if (change === 'symlink') {
      await rename(nested, join(base, 'moved'));
      await symlink(join(base, 'moved'), nested, 'dir');
    }
    if (change === 'hardlink') await link(content, join(base, 'linked'));
    assert.equal(await cache.verified(selection), null);
    saved.push({ change, content, nested });
  }
  expire();
  await open().prune();
  for (const { change, content, nested } of saved) {
    assert.equal(await readFile(content, 'utf8'), change === 'replace' ? 'mine' : 'copy');
    if (change === 'extra') assert.equal(await readFile(join(nested, 'user'), 'utf8'), 'mine');
    if (change === 'symlink') assert.ok((await lstat(nested)).isSymbolicLink());
  }
});

test('cancelling an unpack does not recursively remove an unowned child', async () => {
  const { base } = await fixture();
  const { archive, offer } = await sample(base);
  const controller = new AbortController();
  let extra;
  await assert.rejects(publishCommittedFolder(archive, base, 'new', undefined, offer.size,
    controller.signal, async () => {
      const staging = (await readdir(base)).find(name => name.startsWith('folder-'));
      if (staging && !extra) {
        extra = join(base, staging, 'added');
        await writeFile(extra, 'mine', { flag: 'wx' });
        controller.abort();
      }
    }, true), { name: 'AbortError' });
  assert.equal(await readFile(extra, 'utf8'), 'mine');
  await missing(join(base, 'new'));
});

test('a linked-back ancestor cannot redirect writes into a moved directory during unpack', async () => {
  const { base } = await fixture();
  const source = join(base, 'source');
  await mkdir(join(source, 'outer', 'inner'), { recursive: true });
  await writeFile(join(source, 'outer', 'inner', 'payload'), 'data');
  const tree = await describeFolder(source, budget);
  const archive = join(base, 'archive'), moved = join(base, 'moved');
  await writeFile(archive, await tree.read(0, tree.size));
  let replaced = false;
  await assert.rejects(publishCommittedFolder(archive, base, 'new', undefined, tree.size,
    new AbortController().signal, async () => {
      const staging = (await readdir(base)).find(name => name.startsWith('folder-'));
      if (!staging || replaced) return;
      const outer = join(base, staging, 'outer');
      if (!await lstat(join(outer, 'inner')).catch(() => null)) return;
      replaced = true;
      await rename(outer, moved);
      await symlink(moved, outer, 'dir');
    }, true), { reason: 'destination' });
  assert.equal(replaced, true);
  assert.deepEqual(await readdir(join(moved, 'inner')), []);
  await missing(join(base, 'new'));
});

test('folder bytes count against the next workspace budget and a cancelled mixed batch publishes no paths', async () => {
  const { open, base } = await fixture();
  const { offer, unpack } = await sample(base);
  const cache = open();
  await cache.prepare([offer], unpack, valid, {}, relay);
  await assert.rejects(open().prepare([{ ...file, size: budget - 3 }], assert.fail, valid, {}, relay),
    { reason: 'full' });
  let partial;
  const selection = {};
  await assert.rejects(cache.prepare([offer, file], async target => {
    partial = await unpack(target);
    throw Object.assign(new Error('Cancelled'), { reason: 'cancelled' });
  }, valid, selection, relay), { reason: 'cancelled' });
  await missing(dirname(partial));
  assert.equal(await cache.verified(selection), null);
});
