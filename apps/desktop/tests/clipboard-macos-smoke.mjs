// SPDX-License-Identifier: MPL-2.0
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createTextClipboard } from '../clipboard-text.mjs';
import { createImageClipboard } from '../clipboard-image.mjs';
import { openStatusServer } from '../status-server.mjs';

assert.equal(process.platform, 'darwin');
const desktop = fileURLToPath(new URL('../', import.meta.url));
const folder = mkdtempSync(join(tmpdir(), 'crossscreen-clipboard-mac-'));
const executable = join(folder, 'clipboard-fixture');
execFileSync('xcrun', ['swiftc', '-framework', 'AppKit', 'native/macos/NativeTranslations.swift','native/macos/NativeLocalization.swift','native/macos/Status.swift', 'native/macos/FileDrop.swift',
  'native/macos/EdgeDrag.swift', 'native/macos/AttachmentPaste.swift', 'native/macos/FileClipboard.swift', 'tests/clipboard-macos-fixture.swift',
  '../../prototypes/dual-device-native/macos/EdgeGeometry.swift',
  '-o', executable], { cwd: desktop });

const local = createTextClipboard({ enabled: true, supportsRich: () => true, send: (line) => queueMicrotask(() => peer.onFrame(line)) });
const peer = createTextClipboard({ enabled: true, supportsRich: () => true, send: (line) => queueMicrotask(() => local.onFrame(line)) });
const relay = fileURLToPath(new URL('../../../prototypes/dual-device-native/relay/peer.mjs', import.meta.url));
const pairing = join(folder, 'pair');
execFileSync(process.execPath, [relay, 'init', pairing]);
const pair = (role) => JSON.parse(readFileSync(join(pairing, `${role}.json`), 'utf8'));
const filePaths = [join(folder, '来源 A.txt'), join(folder, '来源 B.txt')];
for (const file of filePaths) writeFileSync(file, 'AppKit clipboard test');
const copiedFiles = [];
const imageLocal = createImageClipboard({ enabled: true, role: 'host', pair: pair('host'), address: '127.0.0.1',
  send: (line) => queueMicrotask(() => imagePeer.onFrame(JSON.parse(line.slice(5)))) });
const imagePeer = createImageClipboard({ enabled: true, role: 'guest', pair: pair('guest'), address: '127.0.0.1',
  send: (line) => queueMicrotask(() => imageLocal.onFrame(JSON.parse(line.slice(5)))) });
local.setOnline(true);
peer.setOnline(true);
imageLocal.setOnline(true);
imagePeer.setOnline(true);
const server = await openStatusServer({ platform: 'mac', role: 'host', edge: 'right',
  textClipboard: local, imageClipboard: imageLocal, readClipboard: () => ({ enabled: true, file: null }),
  fileCommand(route, payload) {
    assert.equal(route, '/copy-file-clipboard');
    if (payload.paths) copiedFiles.push(payload.paths);
    return {};
  } });
const fixture = spawn(executable, [new URL(server.url).port, ...filePaths], { stdio: 'inherit' });
const received = [];
const images = [];
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEklEQVR4nGP4z8DAAMIM/4EAAB/uBfsL2WiLAAAAAElFTkSuQmCC', 'base64');
const timer = setInterval(() => {
  const delivery = peer.read().incoming;
  if (delivery) {
    peer.acknowledge(delivery.id);
    received.push(delivery.body.toString());
    if (received.length === 1) peer.copy(Buffer.from('对侧文本\n第二行 🙂\0<i>第二行 🙂</i>\0{\\rtf1\\b Hi}'));
  }
  const image = imagePeer.read().incoming;
  if (image) {
    imagePeer.acknowledge(image.id);
    images.push(image.body);
    if (images.length === 1) imagePeer.copy(png);
  }
}, 25);
try {
  const [code] = await once(fixture, 'exit');
  assert.equal(code, 0);
  assert.deepEqual(received, ['实体剪贴板\nMac 🙂\0<b>Mac 🙂</b>\0', '本地复制结束']);
  assert.equal(images.length, 1);
  assert.deepEqual(images[0].subarray(0, 8), png.subarray(0, 8));
  assert.equal(images[0].readUInt32BE(16), 2);
  assert.equal(images[0].readUInt32BE(20), 2);
  assert.deepEqual(copiedFiles, [filePaths]);
  console.log('PASS: AppKit text, image, and multi-file pasteboard integration, TIFF–PNG interoperation, and no remote echo');
} finally {
  clearInterval(timer);
  local.setOnline(false);
  peer.setOnline(false);
  imageLocal.setOnline(false);
  imagePeer.setOnline(false);
  server.close();
}
