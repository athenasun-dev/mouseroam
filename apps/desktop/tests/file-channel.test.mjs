// SPDX-License-Identifier: MPL-2.0
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { mkdtemp, readFile, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { createConnection, createServer } from 'node:net';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { acceptClipboardImage, connectResumableFile, fileWaitMs, fileWindow, listenResumableFile, prepareNativeDrop, sendCommittedFile } from '../file-channel.mjs';

test('motion bounds file flight immediately, preserves propagation time and recovers when idle', () => {
  let active=false, time=0;
  const flow=fileWindow(()=>active,()=>time);
  assert.equal(flow.limit(),2);
  for (let i=0;i<25;i++) { time+=42; flow.acknowledge(flow.limit(),42); }
  assert.equal(flow.limit(),96);
  active=true;
  assert.equal(flow.limit(),2);
  for (let i=0;i<15;i++) flow.acknowledge(flow.limit(),46);
  assert.equal(flow.limit(),32);
  for (let i=0;i<7;i++) flow.acknowledge(flow.limit(),310);
  assert.equal(flow.limit(),1);
  active=false;
  for (let i=0;i<16;i++) flow.acknowledge(flow.limit(),10);
  assert.ok(flow.limit()>32);
});

test('a partial round of feedback cannot grow the file window', () => {
  const flow=fileWindow(()=>true);
  flow.acknowledge(1,6);
  assert.equal(flow.limit(),2);
  flow.acknowledge(1,8);
  assert.equal(flow.limit(),3);
  flow.acknowledge(3,50);
  assert.equal(flow.limit(),1);
});

test('cancellation before native confirmation prevents opening a file listener', async () => {
  const drop = prepareNativeDrop({ offer: { name: 'sample.txt' } });
  drop.cancel();
  await assert.rejects(drop.confirm(), { name: 'AbortError' });
});

for (const guestReceives of [true, false]) for (const scenario of ['once','separate','no-progress']) {
  test(`resumes confirmed blocks on ${guestReceives ? 'download' : 'upload'}: ${scenario}`,
    { timeout: 15000 }, async t => {
      const now=Date.now;
      let elapsed=0;
      t.mock.method(Date,'now',()=>now()+elapsed);
      const directory = await mkdtemp(join(tmpdir(), 'crossscreen-resume-'));
      const pairDirectory = join(directory, 'pair');
      const relay = fileURLToPath(new URL('../../../prototypes/dual-device-native/relay/peer.mjs', import.meta.url));
      execFileSync(process.execPath, [relay, 'init', pairDirectory]);
      const host = JSON.parse(await readFile(join(pairDirectory, 'host.json')));
      const guest = JSON.parse(await readFile(join(pairDirectory, 'guest.json')));
      const address = '127.0.0.1';
      const ticket = randomBytes(16).toString('hex');
      const block=256*1024;
      const bytes = randomBytes(scenario==='once' ? 800000 : 8*block);
      const name = '续传样本.bin';
      const offer = { name, size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') };
      const abort = new AbortController();
      const signal = AbortSignal.any([abort.signal, AbortSignal.timeout(12000)]);
      const options = { address, ticket, offer, signal, maxBytes: bytes.length };
      const reads = [];
      let checkpoint, firstStage, resumedStage;
      let sockets;
      let connections = 0;
      const edges = [];
      let phase = 'client';
      const receive = { ...options, directory, progress(offset) {
        if (checkpoint === undefined && (scenario==='once' || offset===3*block)) {
          firstStage = readdirSync(directory).find(name => name !== 'pair');
          checkpoint = offset;
          for (const socket of sockets) socket.destroy();
        } else if (scenario==='separate' && connections===2 && offset===6*block) {
          elapsed+=31_000;
          for (const socket of sockets) socket.destroy();
        } else if (!resumedStage && offset > checkpoint) {
          resumedStage = readdirSync(directory).find(name => name !== 'pair');
        }
      } };
      const send = { ...options, async verifySource() {},
        async read(position, length) {
          // Authentication and a valid repeated offset are not new payload.
          if (scenario==='no-progress' && connections===2) {
            elapsed+=31_000;
            for (const socket of sockets) socket.destroy();
          }
          reads.push(position);
          return bytes.subarray(position, position + length);
        },
      };
      const listener = await listenResumableFile({ ...(guestReceives ? send : receive), pair: host });
      const bridge = createServer({ allowHalfOpen: true }, (client) => {
        const connection = ++connections;
        const target = createConnection({ port: listener.port, host: address, allowHalfOpen: true });
        sockets = [client, target];
        for (const [name, socket] of [['client', client], ['host', target]]) {
          socket.once('end', () => edges.push([connection, name, 'end']));
          socket.once('close', () => edges.push([connection, name, 'close']));
        }
        client.on('error', () => target.destroy());
        target.on('error', () => client.destroy());
        // Normal EOF must let pipe flush the final receipt. The injected fault closes both sockets explicitly.
        client.pipe(target).pipe(client);
      });
      try {
        await new Promise((resolve, reject) => {
          bridge.once('error', reject);
          bridge.listen(0, address, resolve);
        });
        const connecting = connectResumableFile({ ...(guestReceives ? receive : send), pair: guest, port: bridge.address().port });
        if (scenario==='no-progress') {
          await assert.rejects(connecting);
          assert.equal(connections,2);
          assert.ok(elapsed>=31_000);
          abort.abort();
          await assert.rejects(listener.result);
          assert.deepEqual(await readdir(directory),['pair']);
          return;
        }
        const sent = await connecting;
        phase = 'listener';
        const stored = await listener.result;
        assert.equal(connections, scenario==='separate'?3:2);
        if (scenario==='separate') {
          assert.equal(elapsed,31_000);
          assert.ok(reads.includes(6*block));
        }
        assert.match(firstStage, /^\.mouseroam-incoming-.+$/);
        assert.equal(resumedStage, firstStage);
        assert.ok(checkpoint > 0 && checkpoint < bytes.length);
        assert.equal(reads.filter((offset) => offset === 0).length, 1, 'the confirmed prefix must not be read again');
        assert.ok(reads.includes(checkpoint), 'the source must send from the saved offset');
        assert.equal((guestReceives ? sent : stored).bytes, bytes.length);
        assert.deepEqual(await readFile(join(directory, name)), bytes);
        assert.deepEqual((await readdir(directory)).sort(), ['pair', name]);
      } catch (cause) {
        throw new Error(JSON.stringify({ phase, checkpoint, connections, reads, edges }), { cause });
      } finally {
        abort.abort();
        for (const socket of sockets ?? []) socket.destroy();
        bridge.close();
      }
    });
}

for (const replace of ['file', 'directory']) {
  test('a replaced staging ' + replace + ' is neither published nor removed at the end of a transfer', { timeout: 8000 }, async () => {
    const root = await mkdtemp(join(tmpdir(), 'mouseroam-review-replaced-'));
    const directory = await mkdtemp(join(root,'inbox-'));
    const pairDirectory = join(root, 'pair');
    const relay = fileURLToPath(new URL('../../../prototypes/dual-device-native/relay/peer.mjs', import.meta.url));
    execFileSync(process.execPath, [relay, 'init', pairDirectory]);
    const host = JSON.parse(await readFile(join(pairDirectory, 'host.json')));
    const guest = JSON.parse(await readFile(join(pairDirectory, 'guest.json')));
    const bytes = Buffer.from('payload');
    const offer = { name: 'sample.txt', size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') };
    const controller = new AbortController();
    const options = { ticket: randomBytes(16).toString('hex'), address: '127.0.0.1', offer, maxBytes: bytes.length,
      signal: AbortSignal.any([controller.signal, AbortSignal.timeout(6000)]) };
    let temporary;
    const receiver = await listenResumableFile({ ...options, pair: host, directory, progress() {
      const stage = join(directory, readdirSync(directory)[0]);
      temporary = join(stage, 'contents.part');
      if (replace === 'file') renameSync(temporary, temporary + '.moved');
      else {
        renameSync(stage, stage + '.moved');
        mkdirSync(stage);
      }
      writeFileSync(temporary, 'changed', { flag: 'wx' });
    } });
    const attempt = connectResumableFile({ ...options, pair: guest, port: receiver.port,
      async verifySource() {}, async read() { return bytes; } });
    const settled = Promise.allSettled([attempt]);
    try {
      await assert.rejects(receiver.result, { reason: 'destination' });
      assert.equal(await readFile(temporary,'utf8'), 'changed');
      assert.ok(!(await readdir(directory)).includes(offer.name));
    } finally {
      controller.abort();
      await settled;
    }
  });
}

test('dedicated TLS channel opens the body after authorization and acknowledges committed bytes', { timeout: 10000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'crossscreen-file-channel-'));
  const pairDirectory = join(directory, 'pair');
  const relay = fileURLToPath(new URL('../../../prototypes/dual-device-native/relay/peer.mjs', import.meta.url));
  execFileSync(process.execPath, [relay, 'init', pairDirectory]);
  const host = JSON.parse(await readFile(join(pairDirectory, 'host.json'), 'utf8'));
  const guest = JSON.parse(await readFile(join(pairDirectory, 'guest.json'), 'utf8'));
  const ticket = randomBytes(16).toString('hex');
  const bytes = Buffer.from('committed body');
  const offer = { name: '发送样本.txt', size: bytes.length };
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const abort = new AbortController();
  const address = '127.0.0.1';
  try {
    const drop = prepareNativeDrop({ pair: host, ticket, address,
      directory, offer, maxBytes: 1000, signal: abort.signal });
    const { port, result } = await drop.confirm(sha256);
    await assert.rejects(drop.confirm(sha256), /already confirmed/);
    let opened = 0;
    const openStream = () => { opened += 1; return Readable.from([bytes]); };
    await assert.rejects(sendCommittedFile({ pair: guest, ticket: '0'.repeat(32), address, port, openStream }));
    assert.equal(opened, 0);
    assert.deepEqual(await readdir(directory), ['pair']);
    await sendCommittedFile({ pair: guest, ticket, address, port, openStream });
    const receipt = await result;
    assert.equal(opened, 1);
    assert.equal(receipt.bytes, bytes.length);
    assert.deepEqual(await readFile(receipt.path), bytes);

    const retryTicket = randomBytes(16).toString('hex');
    const retry = await prepareNativeDrop({ pair: host, ticket: retryTicket, address,
      directory, offer, maxBytes: 1000, signal: abort.signal }).confirm(sha256);
    await assert.rejects(sendCommittedFile({ pair: guest, ticket: retryTicket, address, port: retry.port,
      openStream: () => Readable.from([Buffer.alloc(bytes.length)]) }));
    await assert.rejects(retry.result, /checksum/);

    const resumableOffer = { ...offer, name: 'bad-resume.txt', sha256 };
    for (const cancel of [false, true]) {
      const controller = new AbortController();
      const options = { ticket: randomBytes(16).toString('hex'), address, offer: resumableOffer,
        maxBytes: 1000, signal: controller.signal };
      const receiver = await listenResumableFile({ ...options, pair: host, directory,
        progress() { if (cancel) controller.abort(); } });
      const attempt = connectResumableFile({ ...options, pair: guest, port: receiver.port,
        async verifySource() {},
        async read() { return Buffer.alloc(bytes.length); } });
      const rejected = assert.rejects(attempt);
      try {
        await assert.rejects(receiver.result, cancel ? undefined : /checksum/);
      } finally {
        controller.abort();
        await rejected;
      }
      assert.deepEqual((await readdir(directory)).sort(), ['pair', '发送样本.txt']);
    }

    const image = randomBytes(300000);
    const imageHash = createHash('sha256').update(image).digest('hex');
    for (const valid of [true, false]) {
      const ticket = randomBytes(16).toString('hex');
      const receiver = await acceptClipboardImage({ pair: host, ticket, address, size: image.length,
        sha256: valid ? imageHash : '0'.repeat(64), signal: abort.signal });
      const transfer = sendCommittedFile({ pair: guest, ticket, address, port: receiver.port,
        openStream: () => Readable.from([image.subarray(0, 100000), image.subarray(100000)]) });
      if (valid) {
        await transfer;
        assert.deepEqual(await receiver.result, image);
      } else {
        await assert.rejects(transfer);
        await assert.rejects(receiver.result, /verification/);
      }
    }
    assert.deepEqual((await readdir(directory)).sort(), ['pair', '发送样本.txt']);
  } finally {
    abort.abort();
  }
});

test('a new file starts with two slices and uses the interactive budget through warmup', () => {
  let time = 0, moving = false;
  const flow = fileWindow(() => moving, () => time);
  assert.equal(flow.limit(), 2);
  for (let i=0; i<25; i++) { time += 10; flow.acknowledge(flow.limit(), 10); }
  assert.equal(flow.limit(), 32);
  time = 500;
  flow.acknowledge(flow.limit(), 10);
  assert.ok(flow.limit() > 32);
  moving = true;
  assert.equal(flow.limit(), 2);
  flow.acknowledge(2, 85);
  assert.equal(flow.limit(), 1);
});

test('silent peer preparation and folder extraction get bounded size-aware timers', () => {
  assert.equal(fileWaitMs(0), 300_000);
  assert.ok(fileWaitMs(10 * 1024 ** 3) > fileWaitMs(3 * 1024 ** 3));
  assert.equal(fileWaitMs(Number.MAX_SAFE_INTEGER), 0x7fffffff);
});
