// SPDX-License-Identifier: MPL-2.0
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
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
    }
  } finally {
    receiver.stop();
    sender.stop();
    server.close();
  }
}
