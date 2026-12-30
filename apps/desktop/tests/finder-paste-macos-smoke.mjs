// SPDX-License-Identifier: MPL-2.0
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createFileJobs } from '../file-jobs.mjs';
import { openStatusServer } from '../status-server.mjs';

assert.equal(process.platform, 'darwin');
const desktop = fileURLToPath(new URL('../', import.meta.url));
const directory = mkdtempSync(join(tmpdir(), 'crossscreen-finder-paste-'));
const executable = join(directory, 'finder-paste-fixture');
execFileSync('xcrun', ['swiftc', '-framework', 'AppKit', '-framework', 'ApplicationServices',
  '../../prototypes/dual-device-native/macos/FinderPaste.swift', 'tests/finder-paste-fixture.swift', '-o', executable], { cwd: desktop });

if (process.argv[2] === '--resolve') {
  execFileSync(executable, ['--resolve', process.argv[3]], { stdio: 'inherit' });
} else {
  const relay = fileURLToPath(new URL('../../../prototypes/dual-device-native/relay/peer.mjs', import.meta.url));
  const pairing = join(directory, 'pair');
  const sources = join(directory, 'sources');
  mkdirSync(sources);
  const paths = [join(sources, 'Finder 样本.txt'), join(sources, 'Finder 空文件.txt')];
  const contents = ['Finder 批量粘贴', ''];
  for (const [index, path] of paths.entries()) writeFileSync(path, contents[index]);
  execFileSync(process.execPath, [relay, 'init', pairing]);
  const pair = (role) => JSON.parse(readFileSync(join(pairing, `${role}.json`)));
  const address = '127.0.0.1';
  const receiver = createFileJobs({ role: 'host', address, pair: pair('host'), clipboardEnabled: true,
    sendFrame: (line) => queueMicrotask(() => sender.onFrame(line)), publish() {} });
  const sender = createFileJobs({ role: 'guest', address, pair: pair('guest'), clipboardEnabled: true,
    sendFrame: (line) => queueMicrotask(() => receiver.onFrame(line)), publish() {} });
  receiver.setOnline(true);
  sender.setOnline(true);
  const desktopFocus = process.argv[2] === '--desktop';
  const { id } = await (desktopFocus ? sender.copyClipboard(paths[0]) : sender.copyClipboardBatch(paths));
  const pastes = [];
  const server = await openStatusServer({ platform: 'mac', role: 'host', edge: 'left',
    readClipboard: () => receiver.clipboardState(),
    fileCommand(route, payload) {
      assert.equal(route, '/paste-file-clipboard');
      pastes.push(payload);
      return receiver.pasteClipboard(payload.id, payload.directory);
    },
  });
  try {
    assert.equal((await fetch(new URL('/native-finder-paste', server.url))).status, 403);
    const port = new URL(server.url).port;
    const args = desktopFocus ? ['--receive-desktop', port, join(directory, 'Finder 样本.txt')] : [port, directory];
    const fixture = spawn(executable, args, { stdio: 'inherit' });
    const [code] = await once(fixture, 'exit');
    assert.equal(code, 0);
    assert.deepEqual(pastes, [{ id, directory }]);
    assert.equal(readFileSync(join(directory, 'Finder 样本.txt'), 'utf8'), contents[0]);
    if (desktopFocus) {
      console.log('PASS: live Finder desktop focus routes peer Ctrl+V into verified TLS delivery to an isolated destination');
    } else {
      assert.equal(readFileSync(join(directory, 'Finder 空文件.txt'), 'utf8'), contents[1]);
      console.log('PASS: Finder shortcut routing into TLS batch delivery, correct folder, focus change and local clipboard priority');
      await verifyRepeat();
    }
  } finally {
    receiver.stop();
    sender.stop();
    server.close();
  }
}

// Keep the original POST outstanding while the fixture releases and presses
// the shortcut again. Only synthetic state and an isolated pasteboard are used.
async function verifyRepeat() {
  const root = mkdtempSync(join(directory, 'repeat-'));
  const id = 'b'.repeat(32);
  let posts = 0, pending;
  writeFileSync(join(root, 'A.txt'), 'local');
  writeFileSync(join(root, 'mode'), 'normal');
  const stub = createServer(async (request, response) => {
    const mode = readFileSync(join(root, 'mode'), 'utf8');
    if (request.url === '/native-finder-paste') {
      if (mode === 'cancel' && pending) {
        assert.equal(posts, 1);
        pending.writeHead(204).end();
        pending = undefined;
      }
      if (mode === 'other-space') response.setHeader('X-MR-Generation', 'other');
      if (mode === 'late') await new Promise(resolve => setTimeout(resolve, 140));
      return response.end(JSON.stringify({ enabled: mode !== 'disabled', blocked: mode === 'blocked',
        id: mode === 'other-selection' ? 'c'.repeat(32) : mode === 'expired' ? null : id }));
    }
    assert.equal(request.url, '/paste-file-clipboard');
    let input = '';
    for await (const chunk of request) input += chunk;
    assert.deepEqual(JSON.parse(input), { id, directory: root });
    assert.equal(pending, undefined);
    pending = response;
    writeFileSync(join(root, 'pending'), String(++posts));
  });
  stub.listen(0, '127.0.0.1');
  await once(stub, 'listening');
  try {
    const fixture = spawn(executable, ['--repeat', String(stub.address().port), root], { stdio: 'inherit' });
    const [code] = await once(fixture, 'exit');
    assert.equal(code, 0);
    assert.equal(posts, 2);
    console.log('PASS: Finder paste repeat suppression, changed targets, selection, workspace, cancellation, retry and new local copy');
  } finally {
    stub.close();
    stub.closeAllConnections();
  }
}
