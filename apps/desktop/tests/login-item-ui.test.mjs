// SPDX-License-Identifier: MPL-2.0
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loginItemBridge } from '../ui/launch-ready.mjs';

// This fixture uses no native service, network endpoint, user profile or disk.
function fixture(platform) {
  let reply, expire;
  const messages = [], states = [];
  const handler = {postMessage(message) { messages.push(message); }};
  const page = {
    addEventListener(name,callback) {
      assert.equal(name,'mouseroam-login');
      reply = detail => callback({detail});
    },
    setTimeout(callback,ms) { assert.ok(ms>0); expire=callback; return 1; },
    clearTimeout(id) { assert.equal(id,1); expire=undefined; },
  };
  if (platform==='mac') page.webkit = {messageHandlers:{launch:handler}};
  if (platform==='windows') page.chrome = {webview:handler};
  const bridge = loginItemBridge((state,previous) => states.push([state,previous]),page);
  return {bridge,handler,messages,reply,expire:()=>expire(),current:()=>states.at(-1)};
}

for (const platform of ['mac','windows']) {
  test(platform+' startup is read only until a choice and waits for the native result', () => {
    const {bridge,messages,reply,current} = fixture(platform);
    bridge.enable();
    bridge.disable();
    assert.deepEqual(messages,[]);
    bridge.read();
    bridge.read();
    reply({enabled:true});
    assert.deepEqual(current(),['reading',undefined]);
    reply('off');
    reply('on');
    assert.deepEqual(current(),['off',undefined]);
    assert.deepEqual(messages,['login-get']);
    bridge.enable();
    bridge.read();
    bridge.enable();
    assert.deepEqual(current(),['saving','off']);
    reply('on');
    assert.equal(current()[0],'on');
    bridge.disable();
    reply('off');
    assert.deepEqual(messages,['login-get','login-on','login-off']);
    assert.equal(current()[0],'off');
  });
}

test('startup approval or a moved app never triggers a silent replacement', () => {
  const {bridge,messages,reply,current} = fixture('mac');
  bridge.read();
  reply('stale');
  assert.deepEqual(messages,['login-get']);
  bridge.enable();
  reply('approval');
  bridge.enable();
  assert.equal(current()[0],'approval');
  bridge.disable();
  reply('off');
  bridge.read();
  reply('stale');
  bridge.disable();
  reply('off');
  assert.deepEqual(messages,['login-get','login-on','login-off','login-get','login-off']);
});

test('failed writes can only be retried after a fresh read, without replaying a write', () => {
  const {bridge,messages,reply,expire,current,handler} = fixture('windows');
  bridge.read();
  reply('off');
  bridge.enable();
  expire();
  reply('on');
  bridge.enable();
  assert.equal(current()[0],'error');
  bridge.read();
  reply('unsupported');
  bridge.enable();
  bridge.disable();
  assert.deepEqual(messages,['login-get','login-on','login-get']);
  handler.postMessage = () => { throw new Error('closed'); };
  bridge.read();
  assert.equal(current()[0],'error');
  const browser = fixture();
  browser.bridge.read();
  assert.equal(browser.current()[0],'desktop');
  assert.deepEqual(browser.messages,[]);
});
