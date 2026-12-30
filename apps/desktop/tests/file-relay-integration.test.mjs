// SPDX-License-Identifier: MPL-2.0
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { setImmediate as flush } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { createAttachmentCache } from '../attachment-cache.mjs';
import { createFileJobs } from '../file-jobs.mjs';
import { createFileRelay } from '../file-relay.mjs';

// Control frames stay in memory. Both roles use the production TLS channel
// over loopback, with synthetic pairing and files outside the project.
for (const sender of ['host', 'guest']) {
  test(`relay from ${sender}: ten mixed batches, two active, no duplicate downloads`, {timeout: 12000}, async t => {
    const base = await mkdtemp(join(tmpdir(), 'mouseroam-review-relay-stream-'));
    const pairing = join(base, 'pair');
    const peer = fileURLToPath(new URL('../../../prototypes/dual-device-native/relay/peer.mjs', import.meta.url));
    execFileSync(process.execPath, [peer, 'init', pairing]);
    const peers = {}, accepted = new Set(), delayed = [];
    let hold = true, offers = 0;
    t.after(() => { for (const jobs of Object.values(peers)) jobs.stop(); });
    for (const role of ['host', 'guest']) {
      const other = role === 'host' ? 'guest' : 'host';
      const pair = JSON.parse(await readFile(join(pairing, role + '.json')));
      peers[role] = createFileJobs({role, pair, address:'127.0.0.1', clipboardEnabled:true, publish() {},
        sendFrame(line) {
          assert.ok(!line.includes(base));
          const {command, id} = JSON.parse(line.slice(5));
          if (command === 'relay-ack') accepted.add(id);
          if (command === 'offer') offers++;
          const deliver = () => peers[other].onFrame(line);
          if (hold && command === 'ready') delayed.push(deliver);
          else queueMicrotask(deliver);
        }
      });
      peers[role].setOnline(true);
    }
    const source = peers[sender], receiver = peers[sender === 'host' ? 'guest' : 'host'];
    const queue = createFileRelay(createAttachmentCache(join(base,'scope'), {base}), () => true);
    const text = join(base, 'text.txt'), folder = join(base, 'docs'), empty = join(base, '空目录'), large = join(base, 'large');
    await mkdir(join(folder, 'sub'), {recursive:true});
    await mkdir(empty);
    await writeFile(text, 'sample');
    await writeFile(join(folder, 'sub', 'notes.txt'), 'nested');
    await writeFile(large, Buffer.alloc(256 * 1024 + 1, 123));
    const batches = [[large], [text, folder, empty], [folder], [empty], [text],
      [folder, large], [empty, folder], [text], [folder, empty, large], [large, text]];
    const pending = [];
    for (const [index, files] of batches.entries()) {
      const kind = index % 2 ? 'clipboard' : 'drag';
      const {id} = kind === 'drag' ? await source.previewBatch(files, true) : await source.copyClipboardBatch(files);
      const read = () => queue.prepare(id, kind, receiver, t.signal);
      pending.push({files, read, results: Promise.allSettled([read(), read()])});
      // Wait only for the source to accept this selection, never for its bytes.
      await flush();
      assert.ok(accepted.has(id));
    }
    const states = queue.states();
    assert.equal(states.match(/ preparing /g)?.length, 2);
    assert.equal(states.match(/ queued /g)?.length, 8);
    const {id} = await source.copyClipboard(text);
    await assert.rejects(queue.prepare(id, 'clipboard', receiver, t.signal), {reason:'busy'});
    assert.equal(accepted.size, 10);

    hold = false;
    for (const deliver of delayed) deliver();
    const destinations = new Set();
    for (const {files, read, results} of pending) {
      const [first, repeat] = await results;
      if (first.status === 'rejected') throw first.reason;
      if (repeat.status === 'rejected') throw repeat.reason;
      assert.deepEqual(first.value, repeat.value);
      assert.deepEqual(await read(), first.value);
      assert.equal(first.value.length, files.length);
      destinations.add(dirname(first.value[0]));
      for (const [index, path] of first.value.entries()) {
        if (files[index] === folder) assert.equal(await readFile(join(path, 'sub', 'notes.txt'), 'utf8'), 'nested');
        else if (files[index] === empty) assert.deepEqual(await readdir(path), []);
        else assert.deepEqual(await readFile(path), await readFile(files[index]));
      }
    }
    assert.equal(destinations.size, 10);
    assert.equal(queue.states().match(/ ready 100/g)?.length, 10);
    assert.equal(offers, batches.flat().length);
  });
}
