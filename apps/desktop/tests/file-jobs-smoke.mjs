// SPDX-License-Identifier: MPL-2.0
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { createReadStream, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, truncateSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const start = fileURLToPath(new URL('../start.mjs', import.meta.url));
const relay = fileURLToPath(new URL('../../../prototypes/dual-device-native/relay/peer.mjs', import.meta.url));
const root = mkdtempSync(join(tmpdir(), 'crossscreen-file-jobs-'));
const pairs = join(root, 'pair');
const hostInbox = join(root, 'host-inbox');
const guestInbox = join(root, 'guest-inbox');
mkdirSync(hostInbox);
mkdirSync(guestInbox);
for (const role of ['host', 'guest']) {
  writeFileSync(join(root, `${role}-settings.json`), JSON.stringify({
    version: 1, values: { textClipboard: false, imageClipboard: false, fileClipboard: false },
  }));
}
execFileSync(process.execPath, [relay, 'init', pairs]);

const reserve = net.createServer().listen(0, '127.0.0.1');
await once(reserve, 'listening');
const port = String(reserve.address().port);
await new Promise((resolve) => reserve.close(resolve));
let allowControl = true;
const controlSockets = new Set();
const bridge = net.createServer((client) => {
  if (!allowControl) {
    client.destroy();
    return;
  }
  const host = net.createConnection(Number(port), '127.0.0.1');
  for (const [socket, other] of [[client, host], [host, client]]) {
    controlSockets.add(socket);
    socket.on('error', () => other.destroy());
    socket.on('close', () => {
      controlSockets.delete(socket);
      other.destroy();
    });
  }
  client.pipe(host).pipe(client);
}).listen(0, '127.0.0.1');
await once(bridge, 'listening');
const guestPort = String(bridge.address().port);
const children = [];
const testLoadLimit = process.argv.includes('--load-limit');
const testLoad = testLoadLimit || process.argv.includes('--load');
const request = { 'Content-Type': 'application/json', 'X-CrossScreen-Native': '1' };

const adapter = `
  import readline from 'node:readline';
  const write = (line) => process.stdout.write(line + '\\n');
  const edge = process.argv[1] === 'host' ? 'right' : 'left';
  let receiving;
  let outgoingCount = 0;
  let returnHeld = false;
  let testingDragReturn = false;
  let testedDragReturn = false;
  let measuring = false;
  console.error('test adapter started');
  if (process.env.CROSSSCREEN_TEST_LOAD === '1') {
    console.error('load fixture pid ' + process.pid);
    if (process.argv[1] === 'host') process.on('SIGUSR1', () => {
      measuring = true;
      write('offer right 5700');
    });
  }
  write('ready');
  readline.createInterface({ input: process.stdin }).on('line', (line) => {
    const [command, direction, amount, id] = line.split(' ');
    if (command === 'recover-control') {
      receiving = undefined;
      write('input-result ' + amount + ' clear');
      return;
    }
    if (process.env.CROSSSCREEN_TEST_LOAD === '1' && line === 'offer right 5700') {
      write('accepted');
      return;
    }
    if (measuring && line === 'accepted') {
      measuring = false;
      let index = 500;
      const timer = setInterval(() => {
        console.error('load sent ' + index + ' ' + process.hrtime.bigint());
        write('move ' + index + ' 9');
        if (++index === 524) clearInterval(timer);
      }, 5);
      return;
    }
    if (process.env.CROSSSCREEN_TEST_LOAD === '1' && /^move 5[0-2][0-9] 9$/.test(line)) {
      console.error('load received ' + direction + ' ' + process.hrtime.bigint());
      if (direction === '523') write('return');
      return;
    }
    if (command === 'drag-arm' && direction === 'incoming') receiving = amount;
    if (command === 'drag-arm' && direction === 'outgoing') {
      if (testingDragReturn) {
        testingDragReturn = false;
        write('return-drag 5420 ' + amount);
        return;
      }
      outgoingCount++;
      write('offer ' + edge + (outgoingCount === 3 ? ' 5001 ' : ' 5000 ') + amount);
    }
    if (line === 'return' && edge === 'right' && outgoingCount === 3 && !testedDragReturn) {
      testedDragReturn = true;
      testingDragReturn = true;
      write('offer right 5400');
    }
    if (line === 'offer right 5400') {
      testingDragReturn = true;
      write('accepted');
    }
    if (line === 'accepted' && testingDragReturn) {
      write('button 0 1');
      return;
    }
    if (command === 'return-drag') {
      testingDragReturn = false;
      console.error('fixture ' + line);
    }
    if (command === 'offer' && id && id === receiving) {
      returnHeld = amount === '5001';
      write('accepted');
    }
    if (command === 'accepted') write('button 0 1\\nmove 7 3' + (outgoingCount === 3 ? '' : '\\nbutton 0 0'));
    if (line === 'move 7 3' || line === 'button 0 1' || line === 'button 0 0') console.error('fixture ' + line);
    if (line === 'button 0 0') write('return');
    if (line === 'move 7 3' && returnHeld) write('return');
  });
`;

function launch(role, inbox = '') {
  const child = spawn(process.execPath, [start, role, join(pairs, `${role}.json`), '127.0.0.1', role === 'guest' ? guestPort : port,
    process.execPath, '--input-type=module', '-e', adapter, role], {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, CROSSSCREEN_STATUS_PORT: '0', CROSSSCREEN_RECEIVE_DIR: inbox,
      CROSSSCREEN_FILE_CLIPBOARD: '0', CROSSSCREEN_SETTINGS_FILE: join(root, `${role}-settings.json`),
      CROSSSCREEN_TEST_LOAD: testLoad ? '1' : '0' },
  });
  children.push(child);
  let log = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk) => { log += chunk; });
  return { child, log: () => log };
}

async function until(check, message) {
  const deadline = Date.now() + 7000;
  do {
    const result = await check();
    if (result) return result;
    await new Promise((resolve) => setTimeout(resolve, 30));
  } while (Date.now() < deadline);
  assert.fail(message);
}

const snapshot = async (url) => (await fetch(new URL('/snapshot', url))).json();
const submit = (url, path, headers = request) => fetch(new URL('/send-file', url), {
  method: 'POST', headers, body: JSON.stringify({ path }),
});
const nativeGet = async (url) => (await fetch(new URL('/native-drag', url), { headers: request })).json();
const clipboardState = async (url) => (await fetch(new URL('/native-file-clipboard', url), { headers: request })).json();
const nativePost = (url, command, body) => fetch(new URL(command, url), {
  method: 'POST', headers: request, body: JSON.stringify(body),
});
async function recover(url, action='recover', peer='clear') {
  const before = (await snapshot(url)).recovery?.at;
  const response = await nativePost(url,'/input-control',{action});
  assert.equal(response.status,202);
  await until(async () => {
    const state=(await snapshot(url)).recovery;
    if (!state || state.at===before || state.running) return false;
    assert.equal(state.local,'clear');
    assert.equal(state.peer,peer || undefined);
    return true;
  },'input recovery timed out');
}
const textPost = (url, command, body) => fetch(new URL(command, url), {
  method: 'POST', headers: { ...request, 'Content-Type': 'text/plain; charset=utf-8' }, body,
});
const textState = async (url) => (await fetch(new URL('/native-text-clipboard', url), { headers: request })).text();
const imageState = async (url) => (await fetch(new URL('/native-image-clipboard', url), { headers: request })).text();
const imagePost = (url, body) => fetch(new URL('/native-image-clipboard', url), {
  method: 'POST', headers: { ...request, 'Content-Type': 'image/png' }, body,
});

async function ready(instance) {
  const url = await until(() => /\[desktop\] (http:\/\/127\.0\.0\.1:\d+\/)/.exec(instance.log())?.[1], instance.log());
  return url;
}

async function connected(...urls) {
  for (const url of urls) await until(async () => (await snapshot(url)).connection === 'online', 'pair did not connect');
}

async function measureInput(host, guest, hostUrl) {
  const hostOffset = host.log().length;
  const guestOffset = guest.log().length;
  const pid = Number(/load fixture pid (\d+)/.exec(host.log())?.[1]);
  assert.ok(pid > 0);
  process.kill(pid, 'SIGUSR1');
  const read = (log, mark) => [...log.matchAll(new RegExp('load ' + mark + ' (\\d+) (\\d+)', 'g'))];
  const received = await until(() => {
    const data = read(guest.log().slice(guestOffset), 'received');
    return data.length === 24 && data;
  }, 'missing input events on the local test link');
  const sent = new Map(read(host.log().slice(hostOffset), 'sent').map(([, id, timestamp]) => [id, BigInt(timestamp)]));
  const latencies = received.map(([, id, timestamp]) => Number(BigInt(timestamp) - sent.get(id)) / 1e6).sort((a, b) => a - b);
  assert.equal(new Set(received.map(([, id]) => id)).size, 24);
  assert.ok(latencies[0] >= 0 && latencies.at(-1) < 1000, 'fixture input should arrive within the smoke-test timeout');
  await until(async () => (await snapshot(hostUrl)).focus === 'local', 'input did not return to the source');
  return latencies[Math.ceil(latencies.length * 0.95) - 1];
}

async function digest(path) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest('hex');
}

async function transfer(from, to, path, target, bytes) {
  const result = await submit(from, path);
  assert.equal(result.status, 202);
  const { id } = await result.json();
  for (const url of [from, to]) {
    await until(async () => {
      const state = (await snapshot(url)).transfer;
      if (state?.id !== id) return false;
      assert.notEqual(state.state, 'failed', JSON.stringify(state));
      return state.state === 'completed';
    }, 'the file job never completed');
  }
  const sender = (await snapshot(from)).transfer;
  const receiver = (await snapshot(to)).transfer;
  assert.equal(sender.canReveal, false);
  assert.equal(receiver.canReveal, ['darwin', 'win32'].includes(process.platform));
  assert.ok(!JSON.stringify(receiver).includes(target), 'the snapshot must not disclose the saved path');
  const reveal = (id, origin) => fetch(new URL('/reveal-received', to), { method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-CrossScreen-Transfer': '1', Origin: origin },
    body: JSON.stringify({ id }) });
  assert.equal((await reveal(id, 'https://example.test')).status, 403);
  assert.equal((await reveal('0'.repeat(32), new URL(to).origin)).status, 400);
  assert.deepEqual(readFileSync(target), bytes);
  assert.deepEqual(readFileSync(path), bytes);
}

try {
  const host = launch('host', hostInbox);
  let guest = launch('guest', guestInbox);
  const hostUrl = await ready(host);
  let guestUrl = await ready(guest);
  await connected(hostUrl, guestUrl);

  const name = '双向样本.txt';
  const file = join(root, name);
  const bytes = Buffer.from('CrossScreen bidirectional delivery');
  writeFileSync(file, bytes);
  assert.equal(await textState(hostUrl), '0\n');
  assert.equal((await textPost(hostUrl, '/native-text-clipboard', 'sync is disabled')).status, 400);
  assert.equal((await fetch(new URL('/native-text-clipboard', guestUrl), {
    headers: { ...request, Origin: 'https://example.test' },
  })).status, 403);
  assert.equal((await textPost(hostUrl, '/native-text-clipboard-setting', '1')).status, 202);
  assert.equal((await textPost(hostUrl, '/native-text-clipboard', 'peer is disabled')).status, 400);
  assert.equal((await textPost(guestUrl, '/native-text-clipboard-setting', '1')).status, 202);

  async function syncText(sender, recipient, message) {
    await until(async () => (await textPost(sender, '/native-text-clipboard', message)).status === 202, 'paired text opt-in did not arrive');
    const received = await until(async () => {
      const response = /^1\n([a-f0-9]{32})\n([\s\S]+)$/.exec(await textState(recipient));
      return response?.[2] === message ? response : null;
    }, 'clipboard text was not received byte-for-byte');
    assert.equal((await textPost(recipient, '/ack-text-clipboard', received[1])).status, 202);
    assert.equal(await textState(recipient), '1\n');
  }
  await syncText(hostUrl, guestUrl, '第一行\nCrossScreen · 🙂\t两端文本\n');
  await syncText(guestUrl, hostUrl, '截'.repeat(5200) + '\n最终行 🙂');
  await syncText(hostUrl, guestUrl, 'format\0<b>' + 'sample'.repeat(4500) + '</b>\0');
  assert.equal((await textPost(hostUrl, '/native-text-clipboard', 'X'.repeat(16385))).status, 413);
  assert.equal((await textPost(hostUrl, '/native-text-clipboard', Buffer.from([0xff]))).status, 400);
  assert.equal((await textPost(guestUrl, '/native-text-clipboard-setting', '0')).status, 202);
  await until(async () => (await textPost(hostUrl, '/native-text-clipboard', 'after disable')).status === 400,
    'remote text opt-out was not honored');
  assert.equal(await textState(guestUrl), '0\n');
  assert.equal((await snapshot(hostUrl)).transfer, undefined);

  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEklEQVR4nGP4z8DAAMIM/4EAAB/uBfsL2WiLAAAAAElFTkSuQmCC', 'base64');
  assert.equal(await imageState(hostUrl), '0\n');
  assert.equal((await imagePost(hostUrl, png)).status, 400);
  assert.equal((await textPost(hostUrl, '/native-image-clipboard-setting', '1')).status, 202);
  assert.equal((await imagePost(hostUrl, png)).status, 400);
  assert.equal((await textPost(guestUrl, '/native-image-clipboard-setting', '1')).status, 202);
  for (const [sender, recipient] of [[hostUrl, guestUrl], [guestUrl, hostUrl]]) {
    await until(async () => (await imagePost(sender, png)).status === 202, 'paired image opt-in did not arrive');
    const imageId = await until(async () => /^1\n([a-f0-9]{32})\n$/.exec(await imageState(recipient))?.[1],
      'image cache was not populated over the TLS file channel');
    const bodyUrl = new URL(`/clipboard-image-body/${imageId}`, recipient);
    assert.equal((await fetch(bodyUrl)).status, 403);
    const body = await fetch(bodyUrl, { headers: request });
    assert.equal(body.headers.get('content-type'), 'image/png');
    assert.deepEqual(Buffer.from(await body.arrayBuffer()), png);
    assert.equal((await textPost(recipient, '/ack-image-clipboard', imageId)).status, 202);
    assert.equal((await fetch(bodyUrl, { headers: request })).status, 404);
  }
  assert.equal((await imagePost(hostUrl, png.subarray(0, -8))).status, 400);
  const oversizedDimensions = Buffer.from(png);
  oversizedDimensions.writeUInt32BE(10000, 16);
  assert.equal((await imagePost(guestUrl, oversizedDimensions)).status, 400);
  assert.equal((await imagePost(hostUrl, png)).status, 202);
  await until(async () => /^1\n[a-f0-9]{32}\n$/.test(await imageState(guestUrl)), 'replacement screenshot did not arrive');
  assert.equal((await textPost(hostUrl, '/clear-image-clipboard', '1')).status, 202);
  await until(async () => (await imageState(guestUrl)) === '1\n', 'superseded image was still pending');
  assert.equal((await textPost(guestUrl, '/native-image-clipboard-setting', '0')).status, 202);
  await until(async () => (await imagePost(hostUrl, png)).status === 400, 'remote image opt-out was not honored');
  assert.equal(await imageState(guestUrl), '0\n');

  writeFileSync(join(guestInbox, name), 'keep the existing file');
  const forged = await submit(hostUrl, file, { ...request, Origin: 'https://example.test' });
  assert.equal(forged.status, 403);
  assert.equal((await nativePost(hostUrl, '/input-control', { action: 'pause' })).status, 202);
  await until(async () => (await snapshot(guestUrl)).peerPaused, 'peer did not observe the input pause');
  await transfer(hostUrl, guestUrl, file, join(guestInbox, '双向样本 (2).txt'), bytes);
  assert.equal((await snapshot(hostUrl)).paused, true);
  assert.equal(readFileSync(join(guestInbox, name), 'utf8'), 'keep the existing file');
  await transfer(guestUrl, hostUrl, file, join(hostInbox, name), bytes);
  assert.equal((await nativePost(hostUrl, '/input-control', { action: 'resume' })).status, 202);
  await until(async () => !(await snapshot(guestUrl)).peerPaused, 'peer did not observe input resume');

  if (testLoad) {
    const idle = await measureInput(host, guest, hostUrl);
    const mebibytes = testLoadLimit ? 1024 : 256;
    const size = mebibytes * 1024 * 1024;
    const filename = `load-${mebibytes}-mib.bin`;
    const large = join(root, filename);
    writeFileSync(large, 'CrossScreen load fixture');
    truncateSync(large, size);
    const submitted = await submit(hostUrl, large);
    assert.equal(submitted.status, 202);
    const { id } = await submitted.json();
    await until(async () => {
      const task = (await snapshot(guestUrl)).transfer;
      return task?.id === id && task.state === 'receiving' && task.bytes > 0;
    }, 'the file channel did not begin streaming');
    const busy = await measureInput(host, guest, hostUrl);
    assert.equal((await snapshot(guestUrl)).transfer.state, 'receiving', 'input samples must overlap with active streaming');
    await recover(guestUrl,'restart');
    assert.equal(guest.log().split('test adapter started').length,3);
    assert.equal(host.log().split('test adapter started').length,2);
    assert.equal((await snapshot(guestUrl)).connection,'online');
    await measureInput(host,guest,hostUrl);
    await until(async () => (await snapshot(guestUrl)).transfer.state === 'completed', 'load file did not finish');
    assert.equal(await digest(join(guestInbox, filename)), await digest(large));
    console.log(`PASS: ${mebibytes} MiB streamed with no lost fixture input, one-way p95 idle ${idle.toFixed(2)} ms and under load ${busy.toFixed(2)} ms (one machine)`);
    if (testLoadLimit) {
      const oversized = join(root, 'load-over-limit.bin');
      writeFileSync(oversized, '');
      truncateSync(oversized, size + 1);
      const result = await submit(hostUrl, oversized);
      assert.equal(result.status, 202);
      const rejected = (await result.json()).id;
      await until(async () => {
        const task = (await snapshot(hostUrl)).transfer;
        return task?.id === rejected && task.state === 'failed' && task.reason === 'source';
      }, 'a file one byte over the limit should be rejected');
      assert.equal((await snapshot(guestUrl)).transfer.id, id);
      assert.ok(!existsSync(join(guestInbox, 'load-over-limit.bin')));
      console.log('PASS: a file one byte over 1 GiB is rejected before the receiver sees a task');
    }
  }

  const sourceFolder = join(root, '项目目录');
  mkdirSync(join(sourceFolder, '子目录'), { recursive: true });
  mkdirSync(join(sourceFolder, '空目录'));
  writeFileSync(join(sourceFolder, '子目录', '内容.txt'), 'folder transfer');
  writeFileSync(join(sourceFolder, '零字节'), '');
  mkdirSync(join(guestInbox, '项目目录'));
  writeFileSync(join(guestInbox, '项目目录', '原内容.txt'), 'keep existing');
  const folderResult = await submit(hostUrl, sourceFolder);
  assert.equal(folderResult.status, 202);
  const { id: folderId } = await folderResult.json();
  for (const url of [hostUrl, guestUrl]) {
    await until(async () => {
      const current = (await snapshot(url)).transfer;
      if (current?.id !== folderId) return false;
      assert.notEqual(current.state, 'failed', JSON.stringify(current));
      return current.state === 'completed';
    }, 'folder copy did not complete');
  }
  const folderCopy = join(guestInbox, '项目目录 (2)');
  assert.equal(readFileSync(join(folderCopy, '子目录', '内容.txt'), 'utf8'), 'folder transfer');
  assert.deepEqual(readdirSync(join(folderCopy, '空目录')), []);
  assert.equal(readFileSync(join(folderCopy, '零字节')).length, 0);
  assert.equal(readFileSync(join(guestInbox, '项目目录', '原内容.txt'), 'utf8'), 'keep existing');
  console.log('PASS: nested folder, empty entries, and destination name conflict');

  const empty = join(root, 'empty.txt');
  writeFileSync(empty, '');
  await transfer(hostUrl, guestUrl, empty, join(guestInbox, 'empty.txt'), Buffer.alloc(0));

  const firstDirectory = join(root, 'first');
  const secondDirectory = join(root, 'second');
  mkdirSync(firstDirectory);
  mkdirSync(secondDirectory);
  const batchName = '多文件.txt';
  const firstPath = join(firstDirectory, batchName);
  const secondPath = join(secondDirectory, batchName);
  writeFileSync(firstPath, 'first payload');
  writeFileSync(secondPath, '');
  for (const [from, to, inbox] of [[hostUrl, guestUrl, guestInbox], [guestUrl, hostUrl, hostInbox]]) {
    const result = await nativePost(from, '/send-file', { paths: [firstPath, secondPath] });
    assert.equal(result.status, 202);
    const { id } = await result.json();
    for (const url of [from, to]) {
      const state = await until(async () => {
        const task = (await snapshot(url)).transfer;
        if (task?.id !== id) return false;
        assert.notEqual(task.state, 'failed', JSON.stringify(task));
        return task.state === 'completed' && task;
      }, 'multi-file feeding job did not complete');
      assert.equal(state.fileCount, 2);
      assert.equal(state.filesCompleted, 2);
      assert.equal(state.bytes, Buffer.byteLength('first payload'));
    }
    assert.equal(readFileSync(join(inbox, batchName), 'utf8'), 'first payload');
    assert.equal(readFileSync(join(inbox, '多文件 (2).txt'), 'utf8'), '');
  }

  const priorJob = (await snapshot(hostUrl)).transfer.id;
  let preview = await nativePost(hostUrl, '/preview-drag', { path: file });
  assert.equal(preview.status, 202);
  let { id: previewId } = await preview.json();
  let descriptor = await until(() => nativeGet(guestUrl), 'native descriptor was not relayed');
  assert.deepEqual(descriptor, { id: previewId, name, size: bytes.length });
  assert.equal((await snapshot(hostUrl)).transfer.id, priorJob);
  assert.equal((await nativePost(hostUrl, '/cancel-drag', { id: previewId })).status, 202);
  await until(async () => (await nativeGet(guestUrl)) === null, 'cancel did not remove the peer descriptor');
  assert.equal((await snapshot(hostUrl)).transfer.id, priorJob);

  preview = await nativePost(guestUrl, '/preview-drag', { path: file });
  assert.equal(preview.status, 202);
  ({ id: previewId } = await preview.json());
  descriptor = await until(() => nativeGet(hostUrl), 'reverse native descriptor was not relayed');
  assert.equal(descriptor.id, previewId);
  const dropPath = join(root, 'Finder landed here.txt');
  assert.equal(existsSync(dropPath), false);
  const committed = await nativePost(hostUrl, '/commit-drag', { id: previewId, path: dropPath });
  assert.equal(committed.status, 202);
  assert.deepEqual(readFileSync(dropPath), bytes);
  await until(async () => {
    const transfer = (await snapshot(guestUrl)).transfer;
    return transfer?.id === previewId && transfer.state === 'completed';
  }, 'sender did not get the delivery acknowledgement');

  preview = await nativePost(hostUrl, '/preview-drag', { path: file });
  ({ id: previewId } = await preview.json());
  await until(() => nativeGet(guestUrl), 'native descriptor was not relayed before source edit');
  writeFileSync(file, Buffer.concat([bytes, Buffer.from('edit after preview')]));
  const changedPath = join(root, 'edited source should not be saved.txt');
  const changed = await nativePost(guestUrl, '/commit-drag', { id: previewId, path: changedPath });
  assert.equal(changed.status, 400);
  assert.deepEqual(await changed.json(), { reason: 'source' });
  assert.equal(existsSync(changedPath), false);

  writeFileSync(file, bytes);
  async function handoff(sender, senderUrl, recipient, recipientUrl, paths) {
    const logStart = recipient.log().length;
    const edgePreview = await nativePost(senderUrl, '/preview-edge-drag', paths ? { paths } : { path: file });
    assert.equal(edgePreview.status, 202);
    const { id } = await edgePreview.json();
    const descriptor = await until(() => nativeGet(recipientUrl), 'edge descriptor did not arrive');
    const expected = paths ? { id, name: batchName, size: 13, handoff: true,
      files: [{ name: batchName, size: 13 }, { name: '多文件 (2).txt', size: 0 }] }
      : { id, name, size: bytes.length, handoff: true };
    assert.deepEqual(descriptor, expected);
    assert.doesNotMatch(recipient.log().slice(logStart), /fixture button/);
    assert.equal((await nativePost(recipientUrl, '/arm-drag', { id: '0'.repeat(32) })).status, 400);
    assert.equal((await nativePost(recipientUrl, '/arm-drag', { id })).status, 202);
    await until(() => recipient.log().slice(logStart).includes('fixture button 0 0'), 'held drag was not relayed');
    assert.match(recipient.log().slice(logStart), /fixture button 0 1[\s\S]*fixture move 7 3[\s\S]*fixture button 0 0/);
    assert.ok(sender.log().includes(`drag-captured ${id}`));
    assert.equal((await nativePost(senderUrl, '/leave-drag-edge', { id })).status, 202);
    return id;
  }

  const shellId = await handoff(host, hostUrl, guest, guestUrl);
  const shellTarget = join(root, 'Shell staging.txt');
  assert.equal((await nativePost(guestUrl, '/stage-shell-drop', { id: shellId, path: shellTarget })).status, 202);
  assert.deepEqual(readFileSync(shellTarget), bytes);
  assert.equal((await snapshot(guestUrl)).transfer.state, 'placing');
  allowControl = false;
  for (const socket of controlSockets) socket.destroy();
  for (const url of [hostUrl, guestUrl]) {
    await until(async () => {
      const state = await snapshot(url);
      return state.connection === 'disconnected' && state.transfer?.id === shellId && state.transfer.recovering;
    }, 'Shell job did not stay active after TLS control disconnected');
  }
  await recover(guestUrl,'recover',null);
  assert.equal((await nativePost(guestUrl, '/finish-shell-drop', { id: shellId })).status, 202);
  assert.equal((await snapshot(guestUrl)).transfer.state, 'completed');
  allowControl = true;
  await connected(hostUrl, guestUrl);
  await until(async () => (await snapshot(hostUrl)).transfer.state === 'completed',
    'Shell result while offline did not complete the source job after re-pairing');

  if (process.argv.includes('--reconnect')) {
    // TLS may be healthy while interleaved relay and Rust output hides the
    // focus event. Verify the same snapshot the desktop uses on every cycle.
    const mixed = /\[desktop-session\].*\[relay\]|\[relay\].*\[desktop-session\]/;
    const rounds = 40;
    for (let round = 1; round <= rounds; round++) {
      allowControl = false;
      for (const socket of controlSockets) socket.destroy();
      for (const url of [hostUrl, guestUrl]) {
        await until(async () => (await snapshot(url)).connection === 'disconnected',
          'control disconnect not observed in round ' + round);
      }
      await recover(guestUrl, 'recover', null);
      allowControl = true;
      for (const [side, instance, url] of [['host', host, hostUrl], ['guest', guest, guestUrl]]) {
        await until(async () => {
          assert.ok(!mixed.test(instance.log()), side + ' interleaved relay and session messages in round ' + round);
          const state = await snapshot(url);
          return state.connection === 'online' && state.focus === 'local' &&
            state.transfer?.id === shellId && state.transfer.state === 'completed';
        }, side + ' did not restore local focus and the completed transfer in round ' + round);
      }
    }
    console.log('PASS: ' + rounds + ' TLS reconnects retained local focus and the saved Shell result on both sides');
  }

  const reverseId = await handoff(guest, guestUrl, host, hostUrl);
  const reversePath = join(root, 'Remote Finder target.txt');
  assert.equal((await nativePost(hostUrl, '/commit-drag', { id: reverseId, path: reversePath })).status, 202);
  assert.deepEqual(readFileSync(reversePath), bytes);
  await until(async () => (await snapshot(guestUrl)).transfer.state === 'completed', 'reverse drop did not complete');

  for(const url of [hostUrl,guestUrl]) {
    await until(async()=>(await snapshot(url)).trial.receipt===reverseId,'guide needs a confirmed edge drag receipt');
  }
  const rejectedShellId = await handoff(host, hostUrl, guest, guestUrl);
  const stagedPath = join(root, 'Failed Shell copy staging.txt');
  assert.equal((await nativePost(guestUrl, '/stage-shell-drop', { id: rejectedShellId, path: stagedPath })).status, 202);
  assert.equal((await nativePost(guestUrl, '/fail-shell-drop', { id: rejectedShellId })).status, 202);
  await until(async () => {
    const transfer = (await snapshot(hostUrl)).transfer;
    return transfer?.id === rejectedShellId && transfer.state === 'failed' && transfer.reason === 'destination';
  }, 'rejected Shell copy was not reported to the source');
  for (const url of [hostUrl, guestUrl]) {
    assert.equal((await snapshot(url)).transfer.canRetry, undefined, 'a staged Explorer save is ambiguous');
    assert.equal((await snapshot(url)).trial.receipt,reverseId,'a rejected drop must not advance the guide');
  }

  const edgeReturn = await nativePost(hostUrl, '/preview-edge-drag', { path: file });
  assert.equal(edgeReturn.status, 202);
  const { id: returnedId } = await edgeReturn.json();
  await until(async () => (await nativeGet(guestUrl))?.id === returnedId, 'edge return preview did not arrive');
  assert.equal((await nativePost(guestUrl, '/arm-drag', { id: returnedId })).status, 202);
  await until(() => host.log().includes(`drag-abandoned ${returnedId}`), 'return before release did not abandon drag');
  await until(async () => (await nativeGet(guestUrl)) === null, 'return before release did not clear the descriptor');
  assert.equal((await snapshot(hostUrl)).transfer.id, rejectedShellId);

  await until(async () => (await snapshot(hostUrl)).focus === 'peer'
    && (await snapshot(guestUrl)).focus === 'local', 'fixture did not hand the host mouse to the guest');
  const returningPreview = await nativePost(guestUrl, '/preview-edge-drag', { path: file });
  assert.equal(returningPreview.status, 202);
  const { id: returningDragId } = await returningPreview.json();
  await until(async () => (await nativeGet(hostUrl))?.id === returningDragId, 'returning drag preview did not arrive');
  assert.equal((await nativePost(hostUrl, '/arm-drag', { id: returningDragId })).status, 202);
  await until(() => host.log().includes(`fixture return-drag 5420 ${returningDragId}`), 'held drag did not return to the host');
  assert.ok(guest.log().includes(`drag-captured ${returningDragId}`));
  assert.equal((await nativePost(guestUrl, '/leave-drag-edge', { id: returningDragId })).status, 202);
  await until(async () => (await snapshot(hostUrl)).focus === 'local', 'host focus did not return locally');
  const returningTarget = join(root, 'Returned to Windows shell target.txt');
  assert.equal((await nativePost(hostUrl, '/stage-shell-drop', { id: returningDragId, path: returningTarget })).status, 202);
  assert.deepEqual(readFileSync(returningTarget), bytes);
  assert.equal((await nativePost(hostUrl, '/finish-shell-drop', { id: returningDragId })).status, 202);
  await until(async () => {
    const transfer = (await snapshot(guestUrl)).transfer;
    return transfer?.id === returningDragId && transfer.state === 'completed';
  }, 'returning drag did not complete on the guest');

  assert.deepEqual(await clipboardState(hostUrl), { enabled: false, file: null });
  assert.equal((await nativePost(hostUrl, '/copy-file-clipboard', { path: file })).status, 400);
  assert.equal((await fetch(new URL('/native-file-clipboard', guestUrl))).status, 403);
  for (const url of [hostUrl, guestUrl]) {
    assert.equal((await nativePost(url, '/file-clipboard-setting', { enabled: true })).status, 202);
  }

  const copied = await nativePost(hostUrl, '/copy-file-clipboard', { path: file });
  assert.equal(copied.status, 202);
  const { id: selectionId } = await copied.json();
  const incomingClipboard = await until(async () => (await clipboardState(guestUrl)).file, 'clipboard descriptor never arrived');
  assert.deepEqual(incomingClipboard, { id: selectionId, name, size: bytes.length });
  assert.equal((await snapshot(hostUrl)).transfer.id, returningDragId);
  assert.equal(existsSync(join(guestInbox, '双向样本 (3).txt')), false);
  const pasted = await nativePost(guestUrl, '/paste-file-clipboard', { id: selectionId, directory: guestInbox });
  assert.equal(pasted.status, 202);
  const { id: pasteId } = await pasted.json();
  assert.notEqual(pasteId, selectionId);
  assert.deepEqual(readFileSync(join(guestInbox, '双向样本 (3).txt')), bytes);
  await until(async () => {
    const task = (await snapshot(hostUrl)).transfer;
    return task?.id === pasteId && task.state === 'completed';
  }, 'clipboard sender did not receive completion');

  const copiedBack = await nativePost(guestUrl, '/copy-file-clipboard', { path: empty });
  const { id: reverseSelection } = await copiedBack.json();
  await until(async () => (await clipboardState(hostUrl)).file?.id === reverseSelection, 'reverse clipboard was not announced');
  const pastedBack = await nativePost(hostUrl, '/paste-file-clipboard', { id: reverseSelection, directory: hostInbox });
  assert.equal(pastedBack.status, 202);
  assert.deepEqual(readFileSync(join(hostInbox, 'empty.txt')), Buffer.alloc(0));
  await until(async () => (await snapshot(guestUrl)).transfer.state === 'completed', 'reverse clipboard did not finish');

  async function pasteBatch(from, to, directory) {
    mkdirSync(directory);
    const copied = await nativePost(from, '/copy-file-clipboard', { paths: [firstPath, secondPath] });
    assert.equal(copied.status, 202);
    const { id: selection } = await copied.json();
    const summary = await until(async () => {
      const file = (await clipboardState(to)).file;
      return file?.id === selection && file;
    }, 'the complete batch selection was not published');
    assert.deepEqual(summary, { id: selection, name: batchName, size: 13, count: 2 });
    assert.deepEqual(readdirSync(directory), []);
    const reservation = await nativePost(to, '/paste-file-clipboard', { id: selection, directory });
    assert.equal(reservation.status, 202);
    const { id } = await reservation.json();
    assert.notEqual(id, selection);
    for (const url of [from, to]) {
      await until(async () => {
        const task = (await snapshot(url)).transfer;
        if (task?.id !== id) return false;
        assert.notEqual(task.state, 'failed', JSON.stringify(task));
        return task.state === 'completed' && task.filesCompleted === 2;
      }, 'clipboard batch did not complete');
    }
    assert.equal(readFileSync(join(directory, batchName), 'utf8'), 'first payload');
    assert.equal(readFileSync(join(directory, '多文件 (2).txt'), 'utf8'), '');
    assert.equal((await nativePost(from, '/copy-file-clipboard', { paths: null })).status, 202);
    await until(async () => (await clipboardState(to)).file === null, 'clipboard batch was not revoked');
    assert.equal((await nativePost(to, '/paste-file-clipboard', { id: selection, directory })).status, 400);
  }

  await pasteBatch(guestUrl, hostUrl, join(root, 'Mac selected folder'));

  if (process.platform === 'darwin' && process.env.CROSSSCREEN_FINDER_TEST_FOLDER) {
    const folder = process.env.CROSSSCREEN_FINDER_TEST_FOLDER;
    const target = join(folder, name);
    assert.equal(existsSync(target), false, 'use a fresh synthetic Finder test folder');
    const fixture = join(root, 'finder-paste-fixture');
    const desktop = fileURLToPath(new URL('../', import.meta.url));
    execFileSync('xcrun', ['swiftc', '-framework', 'AppKit', '-framework', 'ApplicationServices',
      '../../prototypes/dual-device-native/macos/FinderPaste.swift', 'tests/finder-paste-fixture.swift', '-o', fixture], { cwd: desktop });
    const copy = await nativePost(guestUrl, '/copy-file-clipboard', { path: file });
    assert.equal(copy.status, 202);
    const { id } = await copy.json();
    await until(async () => (await clipboardState(hostUrl)).file?.id === id, 'Finder test selection was not available');
    execFileSync(fixture, ['--receive', new URL(hostUrl).port, target], { stdio: 'inherit', timeout: 12000 });
    assert.deepEqual(readFileSync(target), bytes);
    assert.equal(existsSync(join(hostInbox, '双向样本 (2).txt')), false);
    console.log('PASS: foreground Finder folder and selected clipboard file, with actual TLS delivery');
  }

  const edited = join(root, 'Edited clipboard.txt');
  writeFileSync(edited, 'before copying');
  const priorCopy = await nativePost(guestUrl, '/copy-file-clipboard', { path: edited });
  assert.equal(priorCopy.status, 202);
  const { id: editedSelection } = await priorCopy.json();
  await until(async () => (await clipboardState(hostUrl)).file?.id === editedSelection, 'edited clipboard was not announced');
  writeFileSync(edited, 'changed after copying');
  const refusedPaste = await nativePost(hostUrl, '/paste-file-clipboard', { id: editedSelection, directory: hostInbox });
  assert.equal(refusedPaste.status, 400);
  assert.deepEqual(await refusedPaste.json(), { reason: 'source' });
  assert.equal(existsSync(join(hostInbox, 'Edited clipboard.txt')), false);

  assert.equal((await nativePost(guestUrl, '/copy-file-clipboard', { path: null })).status, 202);
  await until(async () => (await clipboardState(hostUrl)).file === null, 'cleared selection was still advertised');
  assert.equal((await nativePost(hostUrl, '/paste-file-clipboard', { id: editedSelection, directory: hostInbox })).status, 400);
  assert.equal((await nativePost(hostUrl, '/file-clipboard-setting', { enabled: false })).status, 202);
  await until(async () => (await clipboardState(guestUrl)).file === null, 'turning off sync did not revoke the remote selection');

  const batchShell = await handoff(host, hostUrl, guest, guestUrl, [firstPath, secondPath]);
  const shellBatchFolder = join(root, 'Shell batch staging');
  mkdirSync(shellBatchFolder);
  const firstStage = join(shellBatchFolder, 'index-zero.part');
  const secondStage = join(shellBatchFolder, 'index-one.part');
  assert.deepEqual(readdirSync(shellBatchFolder), []);
  assert.equal((await nativePost(guestUrl, '/stage-shell-drop', { id: batchShell, index: 1, path: secondStage })).status, 202);
  assert.equal(readFileSync(secondStage, 'utf8'), '');
  assert.equal(existsSync(firstStage), false);
  assert.equal((await nativePost(guestUrl, '/stage-shell-drop', { id: batchShell, index: 1, path: firstStage })).status, 400);
  assert.equal((await nativePost(guestUrl, '/finish-shell-drop', { id: batchShell })).status, 400);
  assert.equal((await nativePost(guestUrl, '/stage-shell-drop', { id: batchShell, index: 0, path: firstStage })).status, 202);
  assert.equal(readFileSync(firstStage, 'utf8'), 'first payload');
  assert.equal((await snapshot(guestUrl)).transfer.state, 'placing');
  assert.equal((await nativePost(guestUrl, '/finish-shell-drop', { id: batchShell })).status, 202);
  await until(async () => {
    const task = (await snapshot(hostUrl)).transfer;
    return task?.id === batchShell && task.state === 'completed' && task.filesCompleted === 2;
  }, 'the receiver did not confirm the complete Shell batch');

  const batchFinder = await handoff(guest, guestUrl, host, hostUrl, [firstPath, secondPath]);
  const finderBatchFolder = join(root, 'Finder batch target');
  mkdirSync(finderBatchFolder);
  const firstPromise = join(finderBatchFolder, batchName);
  const secondPromise = join(finderBatchFolder, '多文件 (2).txt');
  assert.deepEqual(readdirSync(finderBatchFolder), []);
  const promises = await Promise.all([
    nativePost(hostUrl, '/commit-drag', { id: batchFinder, index: 1, path: secondPromise }),
    nativePost(hostUrl, '/commit-drag', { id: batchFinder, index: 0, path: firstPromise }),
  ]);
  assert.deepEqual(promises.map((reply) => reply.status), [202, 202]);
  assert.equal(readFileSync(firstPromise, 'utf8'), 'first payload');
  assert.equal(readFileSync(secondPromise, 'utf8'), '');
  await until(async () => {
    const task = (await snapshot(guestUrl)).transfer;
    return task?.id === batchFinder && task.state === 'completed' && task.filesCompleted === 2;
  }, 'the Finder batch was not fully confirmed');

  const cancelledPreview = await nativePost(guestUrl, '/preview-edge-drag', { paths: [firstPath, secondPath] });
  assert.equal(cancelledPreview.status, 202);
  const { id: abandoned } = await cancelledPreview.json();
  await until(async () => (await nativeGet(hostUrl))?.id === abandoned, 'cancelled batch preview did not arrive');
  assert.equal((await nativePost(hostUrl, '/cancel-drag', { id: abandoned })).status, 202);
  assert.equal(await nativeGet(hostUrl), null);
  assert.equal((await nativePost(hostUrl, '/commit-drag', { id: abandoned, index: 0,
    path: join(finderBatchFolder, 'cancelled.txt') })).status, 400);
  assert.equal(existsSync(join(finderBatchFolder, 'cancelled.txt')), false);

  const recoveryPreview = await nativePost(guestUrl, '/preview-edge-drag', { paths: [firstPath, secondPath] });
  const {id: interrupted} = await recoveryPreview.json();
  await until(async () => (await nativeGet(hostUrl))?.id===interrupted, 'recovery preview missing');
  await recover(hostUrl);
  assert.equal(await nativeGet(hostUrl), null);
  assert.equal((await nativePost(hostUrl, '/commit-drag', {id:interrupted,index:0,
    path:join(finderBatchFolder,'interrupted.txt')})).status,400);
  assert.equal(existsSync(join(finderBatchFolder,'interrupted.txt')),false);

  const refusedBatch = await handoff(host, hostUrl, guest, guestUrl, [firstPath, secondPath]);
  const partial = join(shellBatchFolder, 'partial.part');
  assert.equal((await nativePost(guestUrl, '/stage-shell-drop', { id: refusedBatch, index: 0, path: partial })).status, 202);
  assert.equal((await nativePost(guestUrl, '/fail-shell-drop', { id: refusedBatch })).status, 202);
  await until(async () => {
    const task = (await snapshot(hostUrl)).transfer;
    return task?.id === refusedBatch && task.state === 'failed' && task.reason === 'destination';
  }, 'a partial Shell batch was reported as delivered');
  assert.equal((await snapshot(guestUrl)).transfer.canRetry, undefined, 'a partial batch must not be replayed');

  // Exercise both directions through the same authenticated retry route used by the web views.
  assert.equal((await nativePost(hostUrl, '/file-clipboard-setting', { enabled: true })).status, 202);
  for (const [from, to, paste] of [[hostUrl, guestUrl, false], [guestUrl, hostUrl, true]]) {
    const destination = join(root, paste ? 'Retry paste' : 'Retry drop');
    mkdirSync(destination);
    const missing = join(destination, 'missing');
    const descriptor = await nativePost(from, paste ? '/copy-file-clipboard' : '/preview-drag', { path:file });
    assert.equal(descriptor.status,202);
    const { id } = await descriptor.json();
    assert.ok(id);
    await until(async () => (paste ? (await clipboardState(to)).file : await nativeGet(to))?.id === id,
      'missing retry descriptor');
    const refused = await nativePost(to, paste ? '/paste-file-clipboard' : '/stage-shell-drop',
      paste ? {id,directory:missing} : {id,path:join(missing,'stage.dat')});
    assert.equal(refused.status, 400);
    assert.deepEqual(await refused.json(),{reason:'destination'});
    const failed = (await snapshot(to)).transfer;
    assert.equal(failed.reason, 'destination');
    assert.equal(failed.canRetry, true);
    await until(async () => (await snapshot(from)).transfer.retryAtReceiver, 'sender did not retain the retry');
    const retry = (url, directory, origin = new URL(url).origin) => fetch(new URL('/transfer/retry',url), {
      method:'POST', headers:{'Content-Type':'application/json','X-CrossScreen-Transfer':'1',Origin:origin},
      body:JSON.stringify({id:failed.id, retryReceipt:failed.retryReceipt, directory}),
    });
    assert.equal((await retry(to, destination, 'https://example.test')).status,403);
    assert.equal((await retry(from, destination)).status,400);
    assert.equal((await retry(to, missing)).status,400);
    const response = await retry(to, destination);
    assert.equal(response.status,202);
    const next = await response.json();
    assert.notEqual(next.id, failed.id);
    assert.equal((await retry(to, destination)).status,400);
    for(const url of [to,from]) await until(async () => {
      const result = (await snapshot(url)).transfer;
      return result.id === next.id && result.state === 'completed';
    }, 'explicitly redirected retry did not finish');
    assert.deepEqual(readdirSync(destination), [name]);
    assert.deepEqual(readFileSync(join(destination,name)),readFileSync(file));
  }
  console.log('PASS: native drop and pasted files retry only on the receiver, once, in an explicit local folder');

  const closed = once(guest.child, 'close');
  guest.child.kill();
  await closed;
  await until(async () => (await snapshot(hostUrl)).connection === 'disconnected', 'pair did not disconnect');
  const offline = await submit(hostUrl, file);
  assert.equal(offline.status, 503);
  assert.deepEqual(await offline.json(), { reason: 'offline' });

  guest = launch('guest');
  guestUrl = await ready(guest);
  await connected(hostUrl, guestUrl);
  const disabled = await submit(hostUrl, file);
  assert.equal(disabled.status, 202);
  const rejected = (await disabled.json()).id;
  await until(async () => {
    const task = (await snapshot(hostUrl)).transfer;
    return task?.id === rejected && task.state === 'failed' && task.reason === 'receive-disabled';
  }, 'receiver did not explicitly refuse the transfer');
  for (const url of [hostUrl, guestUrl]) {
    assert.equal((await nativePost(url, '/file-clipboard-setting', { enabled: true })).status, 202);
  }
  await pasteBatch(hostUrl, guestUrl, join(root, 'Windows selected folder'));
  const updatedInbox = join(root, '新默认收件目录');
  mkdirSync(updatedInbox);
  const settings = { 'Content-Type': 'application/json', 'X-CrossScreen-Settings': '1' };
  const update = (key, value) => fetch(new URL('/settings', guestUrl), {
    method: 'POST', headers: settings, body: JSON.stringify({ key, value }),
  });
  assert.equal((await update('receiveDirectory', updatedInbox)).status, 202);
  await transfer(hostUrl, guestUrl, file, join(updatedInbox, name), bytes);
  assert.equal(JSON.parse(readFileSync(join(root, 'guest-settings.json'))).values.receiveDirectory, updatedInbox);
  assert.equal((await update('receiveDirectory', null)).status, 202);
  assert.equal((await (await fetch(new URL('/diagnostics', guestUrl))).json()).receive, 'not-configured');
  const rejectedAgain = await (await submit(hostUrl, file)).json();
  await until(async () => {
    const task = (await snapshot(hostUrl)).transfer;
    return task?.id === rejectedAgain.id && task.state === 'failed' && task.canRetry;
  }, 'a rejected desktop send must expose retry');
  const retry = (origin) => fetch(new URL('/transfer/retry', hostUrl), { method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-CrossScreen-Transfer': '1', Origin: origin },
    body: JSON.stringify({ id: rejectedAgain.id }) });
  assert.equal((await retry('https://example.test')).status, 403);
  assert.equal((await update('receiveDirectory', updatedInbox)).status, 202);
  const retried = await retry(new URL(hostUrl).origin);
  assert.equal(retried.status, 202);
  const retriedId = (await retried.json()).id;
  assert.notEqual(retriedId, rejectedAgain.id);
  for (const url of [hostUrl, guestUrl]) await until(async () => {
    const task = (await snapshot(url)).transfer;
    return task?.id === retriedId && task.state === 'completed';
  }, 'retry did not complete');
  assert.deepEqual(readFileSync(join(updatedInbox, name.replace('.txt', ' (2).txt'))), bytes);
  console.log('PASS: bidirectional clipboard and held single-file / batch drag, native drop acknowledgement, cancellation and revocation');
  console.log('PASS: a rejected desktop send can be retried when the receiver enables delivery');
} finally {
  for (const child of children) if (child.exitCode === null && child.signalCode === null) child.kill();
  for (const socket of controlSockets) socket.destroy();
  bridge.close();
}
