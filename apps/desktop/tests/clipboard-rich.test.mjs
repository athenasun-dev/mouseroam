// SPDX-License-Identifier: MPL-2.0
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { normalizeText } from '../clipboard-rich.mjs';
import { createTextClipboard } from '../clipboard-text.mjs';
import { createClipboardHistory } from '../clipboard-history.mjs';

test('rich text accepts basic styles, safe web links and byte-offset Windows HTML', () => {
  const html = '<table><tr><td style="color:#abcdef;font-weight:bold">中文🙂</td></tr></table>';
  const head = 'Version:1.0\r\nStartFragment:0000000000\r\nEndFragment:0000000000\r\n中文';
  const first = Buffer.byteLength(head);
  const prefix = head.replace('0000000000', String(first).padStart(10, '0'))
    .replace('0000000000', String(first + Buffer.byteLength(html)).padStart(10, '0'));
  const rtf = '{\\rtf1\\ansi{\\b hello}\\par}';
  assert.equal(normalizeText(Buffer.from('中文🙂\0' + prefix + html + '<footer>\0' + rtf)).toString(),
    '中文🙂\0' + html + '\0' + rtf);
  assert.equal(normalizeText(Buffer.from('a\0<a onclick="x" href="https://example.org/">a</a>\0')).toString(),
    'a\0<a href="https://example.org/">a</a>\0');
});

test('embedded content, invalid offsets, malformed and oversized representations', () => {
  for (const tail of ['<img src="file:///x">\0','<script>bad</script>\0','\0{\\rtf1\\object bad}', 
    '\0{\\rtf1\\bin33 text}', 'Version:1.0\r\nStartFragment:7\r\nEndFragment:99999\0','x'.repeat(65536)+'\0']) {
    assert.equal(normalizeText(Buffer.from('safe\0' + tail)).toString(), 'safe');
  }
  assert.equal(normalizeText(Buffer.from('a\0b')), undefined);
  assert.equal(normalizeText(Buffer.from('a\0b\0c\0d')), undefined);
  assert.equal(normalizeText(Buffer.from([255])), undefined);
});

test('old peers receive plain text and new peers receive one chunked history item', async () => {
  const body = Buffer.from('示例\n🙂\0<b>' + '测试'.repeat(4200) + '</b>\0');
  for (const rich of [false,true]) {
    let item;
    const receiver = createTextClipboard({ enabled:true, supportsRich: () => rich, send() {}, onReceive: data => { item = data; } });
    receiver.setOnline(true);
    receiver.onFrame('clip on');
    const sender = createTextClipboard({ enabled:true, supportsRich: () => rich, send: receiver.onFrame });
    sender.setOnline(true);
    sender.onFrame('clip on');
    assert.ok(sender.copy(body));
    for (let i = 0; !item && i < 100; ++i) await delay(10);
    assert.deepEqual(item.body, rich ? body : Buffer.from('示例\n🙂'));
    let state;
    const history = createClipboardHistory({ send() {}, publish: v => state = v, savedFiles: () => null,
      filters: () => ({history:true,receive:true}) });
    history.setSession(true, 'local');
    history.remember('text','peer',item);
    assert.equal(state.entries.length, 1);
    assert.equal(state.entries[0].label, '示例\n🙂');
    await history.select(item.id);
    assert.deepEqual(history.consume().content, item.body);
    receiver.setOnline(false);
  }
});
