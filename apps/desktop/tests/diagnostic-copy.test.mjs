// SPDX-License-Identifier: MPL-2.0
import test from 'node:test';
import assert from 'node:assert/strict';
import { webcrypto } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { createTextClipboard } from '../clipboard-text.mjs';
import { openStatusServer } from '../status-server.mjs';
import { copyDiagnosticText } from '../ui/launch-ready.mjs';

function fixture(engine) {
  const posted = [], listeners = new Set();
  let expire, webWrites = 0;
  const handler = {postMessage:message => posted.push(message)};
  const page = {
    navigator:{clipboard:{writeText:() => { webWrites++; }}},
    crypto:webcrypto,
    addEventListener(name, listener) { assert.equal(name, 'mouseroam-diagnostic-copy'); listeners.add(listener); },
    removeEventListener(name, listener) { assert.equal(name, 'mouseroam-diagnostic-copy'); listeners.delete(listener); },
    setTimeout(fn) { expire = fn; return 1; },
    clearTimeout(id) { assert.equal(id,1); expire = undefined; },
  };
  if (engine === 'mac') page.webkit = {messageHandlers:{launch:handler}};
  if (engine === 'windows') page.chrome = {webview:handler};
  return {posted, page, handler, timeout:() => expire(),
    reply(id, ok) { for (const listener of listeners) listener({detail:{id,ok}}); },
    settled() { assert.equal(listeners.size,0); assert.equal(expire,undefined); assert.equal(webWrites,0); }};
}

const body = 'MouseRoam v2.2.0 · macOS\n连接与自检\n2026-12-30 00:36:57 UTC · UDP · 16 ms · 抖动 5 ms';
for (const engine of ['mac','windows']) {
  test(engine+' confirms a single diagnostic copy only after matching native confirmation', async () => {
    const f = fixture(engine);
    const request = copyDiagnosticText(body,f.page);
    assert.equal(f.posted.length,1);
    const id = f.posted[0].split(':')[1];
    assert.match(id,/^[0-9a-f]{16}$/);
    assert.equal(f.posted[0],'diagnostic-copy:'+id+':'+body);
    f.reply('unrelated',false);
    f.reply(id,true);
    assert.equal(await request,true);
    f.settled();
    const next = copyDiagnosticText(body,f.page);
    f.reply(id,true);
    f.reply(f.posted[1].split(':')[1],false);
    assert.equal(await next,false);
    f.settled();
  });
  test(engine+' failure, timeout and late reply never trigger a second clipboard write', async () => {
    const f = fixture(engine);
    const request = copyDiagnosticText(body,f.page);
    f.timeout();
    f.reply(f.posted[0].split(':')[1],true);
    assert.equal(await request,false);
    f.settled();
    f.handler.postMessage = () => { throw Error('closed'); };
    assert.equal(await copyDiagnosticText(body,f.page),false);
    f.settled();
  });
}
test('a missing host, oversized text or an invalid payload do not reach any clipboard', async () => {
  const web = fixture();
  assert.equal(await copyDiagnosticText(body,web.page),false);
  web.settled();
  const mac = fixture('mac');
  for (const text of [null,'MouseRoam v1','not a report\n',body+'\0',body+'a'.repeat(8193)])
    assert.equal(await copyDiagnosticText(text,mac.page),false);
  assert.equal(mac.posted.length,0);
  mac.settled();
});

test('diagnostic reports use normal bidirectional text sharing, filtering and acknowledgements', async () => {
  const sent = [0, 0];
  const received = [[], []];
  const suppress = [false, false];
  const platforms = ['mac', 'windows'];
  const ends = platforms.map((_, i) => createTextClipboard({
    enabled: true,
    send: line => queueMicrotask(() => ends[1-i].onFrame(line)),
    onCopy: () => { sent[i]++; },
    onReceive: item => received[i].push(item.body.toString()),
  }));
  const servers = [];
  try {
    for (const [i, platform] of platforms.entries()) {
      servers.push(await openStatusServer({ platform, role: i ? 'guest' : 'host', edge: i ? 'left' : 'right',
        textClipboard: ends[i], suppressCopy: () => suppress[i] }));
      ends[i].setOnline(true);
    }
    const submit = async (i, body) => (await fetch(servers[i].url+'native-text-clipboard', {
      method: 'POST', headers: {'X-CrossScreen-Native':'1', 'Content-Type':'text/plain; charset=utf-8'}, body
    })).status;
    for (const [i, engine] of platforms.entries()) {
      const report = body.replace('macOS', i ? 'Windows' : 'macOS') +
        '\n2026-12-30 00:36:57 UTC · 切换中'.repeat(10);
      const f = fixture(engine);
      const copied = copyDiagnosticText(report, f.page);
      const [, id, text] = /^diagnostic-copy:([a-f0-9]+):([\s\S]+)$/.exec(f.posted[0]);
      f.reply(id, true);
      assert.equal(await copied, true);
      // Exercise the same monitor notification with three different policies.
      suppress[i] = true;
      assert.equal(await submit(i, text), 202);
      assert.equal(sent[i], 0);
      suppress[i] = false;
      ends[i].setting(false);
      assert.equal(await submit(i, text), 400);
      assert.equal(sent[i], 0);
      ends[i].setting(true);
      assert.equal(await submit(i, text), 202);
      assert.equal(sent[i], 1);
      const other = ends[1-i];
      for (let n = 0; n < 100 && !other.read().incoming; n++) await delay(10);
      assert.deepEqual(received[1-i], [report]);
      other.acknowledge(other.read().incoming.id);
      assert.equal(other.read().incoming, undefined);
      assert.equal(f.posted.length, 1);
      f.settled();
    }
  } finally {
    for (const endpoint of ends) endpoint.setOnline(false);
    for (const server of servers) server.close();
  }
});
