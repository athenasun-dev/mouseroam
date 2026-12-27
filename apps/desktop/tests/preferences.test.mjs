// SPDX-License-Identifier: MPL-2.0
import { bindingError, defaultBinding, historyCommand, recordedBinding, bindingLabels } from '../ui/history-shortcut.mjs';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { openPreferences } from '../preferences.mjs';
import { openStatusServer } from '../status-server.mjs';

const defaults = { textClipboard: false, fileClipboard: false, imageClipboard: false, receiveDirectory: null };

test('validates receive folders and serializes settings so page and native changes persist together', async () => {
  const folder = await mkdtemp(join(tmpdir(), 'crossscreen-settings-'));
  const path = join(folder, 'settings.json');
  const inbox = join(folder, '收件');
  await mkdir(inbox);
  await writeFile(join(inbox, 'keep.txt'), 'fixture');
  const applied = [];
  const apply = (key, value) => applied.push([key, value]);
  const preferences = await openPreferences({ path, defaults, apply });
  const server = await openStatusServer({ role: 'host', preferences });
  const url = new URL('/settings', server.url);
  const page = { 'Content-Type': 'application/json', 'X-CrossScreen-Settings': '1', Origin: url.origin };
  const native = { 'Content-Type': 'application/json', 'X-CrossScreen-Native': '1' };
  const set = (key, value, headers = page) => fetch(url, { method: 'POST', headers, body: JSON.stringify({ key, value }) });
  try {
    assert.equal((await fetch(url)).status, 403);
    assert.equal((await set('fileClipboard', true, { ...page, Origin: 'https://example.test' })).status, 403);
    const invalid = await set('receiveDirectory', join(inbox, 'keep.txt'));
    assert.equal(invalid.status, 400);
    assert.equal((await invalid.json()).reason, 'not-folder');
    assert.equal((await set('receiveDirectory', 'relative')).status, 400);
    assert.equal((await set('token', 'not allowed')).status, 400);
    assert.deepEqual(preferences.read(), defaults);
    const changes = await Promise.all([set('textClipboard', true), set('receiveDirectory', inbox, native)]);
    assert.deepEqual(changes.map((response) => response.status), [202, 202]);
    assert.deepEqual(await readdir(inbox), ['keep.txt']);
    assert.equal(applied.length, 2);
    const reread = await openPreferences({ path, defaults, apply });
    assert.deepEqual(reread.read(), { ...defaults, textClipboard: true, receiveDirectory: inbox });
    assert.equal((await set('receiveDirectory', null)).status, 202);
    assert.equal(preferences.read().receiveDirectory, null);
  } finally {
    server.close();
  }
});

test('cursor locator persists independently of the desktop pet and rejects non-boolean values', async () => {
  const path = join(await mkdtemp(join(tmpdir(), 'mr-locator-')), 'settings.json');
  const applied = [];
  const options = {path, defaults:{cursorLocator:true}, apply:(key,value)=>applied.push([key,value])};
  const prefs = await openPreferences(options);
  await prefs.set('petVisible',false);
  assert.equal(prefs.read().cursorLocator,true);
  for(const value of [1,0,'false',null]) await assert.rejects(prefs.set('cursorLocator',value),{reason:'invalid-setting'});
  await prefs.set('cursorLocator',false);
  await prefs.set('petVisible',true);
  const reopened = await openPreferences(options);
  assert.equal(reopened.read().cursorLocator,false);
  await reopened.set('cursorLocator',true);
  assert.deepEqual(applied.filter(([key])=>key==='cursorLocator'),[['cursorLocator',false],['cursorLocator',true]]);
});

test('revocation remains effective after other settings are saved and fails closed when trust cannot be read', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'crossscreen-trust-settings-'));
  const path = join(directory, 'settings.json');
  const first = 'a'.repeat(64);
  const second = 'b'.repeat(64);
  const unrelated = 'c'.repeat(64);
  const options = { path, defaults, apply() {} };
  const one = await openPreferences(options);
  const two = await openPreferences(options);
  assert.equal(await one.trust(first), 'trusted');
  await Promise.all([one.revoke(first), two.revoke(second), two.set('textClipboard', true)]);
  const reopened = await openPreferences(options);
  assert.equal(await reopened.trust(first), 'revoked');
  assert.equal(await reopened.trust(second), 'revoked');
  assert.equal(await reopened.trust(unrelated), 'trusted');
  assert.equal(reopened.read().textClipboard, true);
  assert.equal(JSON.stringify(reopened.read()).includes(first), false);
  await assert.rejects(reopened.revoke('../pair.json'), { reason: 'invalid-setting' });
  await writeFile(path, '{damaged');
  const damaged = await openPreferences(options);
  assert.equal(await damaged.trust(first), 'unavailable');
});


test('history follows the target, preserves customized letters and requires separate Win+V opt-in', async () => {
  const mac = defaultBinding('mac'), win = defaultBinding('windows');
  assert.equal(historyCommand(win), 'history-key 4 25 0 0 0');
  assert.equal(historyCommand(win,'tower'),'history-key 4 25 0 0 1');
  assert.equal(historyCommand(mac), 'history-key 4 25 0 0 0');
  const path = join(await mkdtemp(join(tmpdir(), 'mouseroam-binding-')), 'settings.json');
  const options = { platform:'mac', path, defaults: {historyBinding:mac}, apply() {} };
  await writeFile(path, JSON.stringify({version:1,values:{clipboardHistoryShortcut:'B'}}));
  const prefs = await openPreferences(options);
  assert.equal(historyCommand(prefs.read().historyBinding),'history-key 11 5 0 0 0');
  for (const [mask,key] of [[0,25],[2,25],[8,25],[1,25],[7,30],[7,64],[4,40],[16,25]]) {
    await assert.rejects(prefs.set('historyBinding',{...win,mask,key}),{reason:'invalid-setting'});
  }
  assert.ok(bindingError({...win,winV:1}));
  assert.ok(bindingError({...win,extra:true}));
  const custom = {...win,mask:5,key:69,winV:true};
  await prefs.set('historyBinding', custom);
  assert.equal(historyCommand((await openPreferences(options)).read().historyBinding),'history-key 5 69 1 0 0');
});

test('Windows alone can opt into Win+V and turn it off without changing the custom binding', async () => {
  for (const platform of ['mac','windows']) {
    const path = join(await mkdtemp(join(tmpdir(),'mouse-history-')), 'settings.json');
    const defaults = {historyBinding:defaultBinding(platform)};
    const preferences = await openPreferences({path,defaults,apply() {}});
    const server = await openStatusServer({platform,role:'guest',preferences});
    const set = winV => fetch(new URL('/settings',server.url), {method:'POST',
      headers:{'Content-Type':'application/json','X-CrossScreen-Settings':'1'},
      body:JSON.stringify({key:'historyBinding',value:{mask:6,key:12,winV}})});
    try {
      assert.equal((await set(true)).status,platform === 'mac' ? 400 : 202);
      assert.equal(preferences.read().historyBinding.winV,platform === 'windows');
      assert.equal((await set(false)).status,202);
      assert.deepEqual(preferences.read().historyBinding,{mask:6,key:12,winV:false});
    } finally {server.close();}
  }
});

test('direct recording uses physical keys and preserves independent Win+V choice',()=>{
  const shortcut=recordedBinding({code:'KeyV',key:'√',altKey:true},false);
  assert.deepEqual(shortcut,defaultBinding('mac'));
  assert.deepEqual(shortcut,defaultBinding('windows'));
  assert.deepEqual(bindingLabels(shortcut,'windows'),['Alt','V']);
  assert.deepEqual(bindingLabels(shortcut,'mac'),['Option','V']);
  assert.equal(recordedBinding({code:'ControlRight'},false),null);
  assert.ok(bindingError(recordedBinding({code:'KeyV',ctrlKey:true},false)));
  assert.ok(bindingError(recordedBinding({code:'KeyV',metaKey:true},true)));
  const custom=recordedBinding({code:'F12',ctrlKey:true,altKey:true},true);
  assert.equal(historyCommand(custom,'tower',true),'history-key 5 69 1 1 1');
  assert.equal(historyCommand(custom,'tower'),'history-key 5 69 1 0 1');
});

test('read old defaults, keep user bindings and ignore former right Ctrl switch',async()=>{
  const path=join(await mkdtemp(join(tmpdir(),'mr-key-legacy-')),'settings.json');
  for(const [platform,mask,key,winV,expected] of [
    ['windows',7,25,true,4],['windows',7,5,false,7],['windows',5,69,true,5],['mac',7,25,false,7]
  ]) {
    const options={platform,path,defaults:{historyBinding:defaultBinding(platform)},apply(){}};
    await writeFile(path,JSON.stringify({version:1,values:{historyBinding:{mask,key,winV,tap:true}}}));
    const prefs=await openPreferences(options);
    assert.deepEqual(prefs.read().historyBinding,{mask:expected,key,winV});
    await prefs.set('historyBinding',{mask,key,winV});
    assert.deepEqual((await openPreferences(options)).read().historyBinding,{mask,key,winV});
  }
});

test('cross-system shortcuts use the active source platform, keep application filters local and reject unsafe lists',async()=>{
  const {inputPolicy}=await import('../preferences.mjs');
  assert.equal(inputPolicy({},'mac','windows'),'edge-policy 0 1 0 -');
  assert.equal(inputPolicy({},'mac','mac'),'edge-policy 0 0 0 -');
  assert.equal(inputPolicy({convertEditing:false},'windows','mac'),'edge-policy 0 0 0 -');
  const root=await mkdtemp(join(tmpdir(),'mr-edge-config-'));
  const session=await openPreferences({path:join(root,'settings.json'),defaults:{},apply(){}});
  for(const invalid of [['../app'],['Space.app\nkey 4 1'],['a'.repeat(129)],Array(25).fill('x'),Array(10).fill('屏'.repeat(80))])
    await assert.rejects(session.set('excludedApps',invalid),{reason:'invalid-setting'});
  await session.set('excludedApps',['Example.exe','编辑器']);
  await session.set('edgePolicy',5);
  await session.set('blockFullscreen',true);
  assert.equal(inputPolicy(session.read(),'windows','mac'),'edge-policy 5 1 1 '+Buffer.from('Example.exe\n编辑器').toString('base64'));
});
