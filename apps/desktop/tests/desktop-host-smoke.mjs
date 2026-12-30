// SPDX-License-Identifier: MPL-2.0
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { randomBytes, randomInt, randomUUID } from 'node:crypto';
import { makeIdentity } from '../pairing.mjs';
import { discoveryFingerprint } from '../discovery.mjs';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const session = randomUUID();
const fetch = (url,options={}) => globalThis.fetch(url,{...options,redirect:'error',
  headers:{...options.headers,'X-CrossScreen-Session':session}});
const root = await mkdtemp(join(tmpdir(), 'crossscreen-desktop-'));
const adapter = join(root, 'adapter');
await writeFile(adapter, '#!' + process.execPath + '\n' +
  "console.error('[native-display] {\"screens\":[[0,0,1920,1080],[0,-900,1600,900]],\"mirrors\":[1,2],\"builtin\":0}');\n" +
  "const fs=require('node:fs'),watch=process.env.CROSSSCREEN_SETTINGS_FILE+'.display'; fs.watchFile(watch,{interval:50,persistent:false},()=>{try{console.error('[native-display] '+fs.readFileSync(watch,'utf8'))}catch{}});\n" +
  "const trigger=process.env.CROSSSCREEN_SETTINGS_FILE+'.input';fs.watchFile(trigger,{interval:50,persistent:false},()=>{if(!fs.existsSync(trigger))return;const key=fs.readFileSync(trigger,'utf8');console.log(key.startsWith('group-jump k')?key:'offer left 5000')});\n" +
  "require('node:readline').createInterface({input:process.stdin}).on('line',line=>{if(line.startsWith('mac-lock-control '))fs.writeFileSync(trigger+'.lock',line);if(line.startsWith('cursor-locator '))fs.writeFileSync(trigger+'.locator',line); if(line.startsWith('jump-keys '))fs.writeFileSync(trigger+'.shortcuts',line);if(line==='jump-local')console.log('offer left 5000');if(line.startsWith('edge-policy '))fs.writeFileSync(trigger+'.policy',line);if(line.startsWith('layout-spans '))fs.writeFileSync(trigger+'.spans',line);if(line.startsWith('offer ')){const state=fs.existsSync(trigger+'.gate')?fs.readFileSync(trigger+'.gate','utf8'):''; console.log(['locked','dark'].includes(state)?'return '+state:'accepted');} if(line==='return locked'||line==='return dark')console.error('[handoff-check] peer-'+ line.slice(7));if(line==='accepted')console.log('key 4 1');if(line==='key 4 1'){fs.writeFileSync(trigger+'.received','ok');console.log('return')}});\n" +
  "fs.watchFile(trigger+'.notice',{interval:50,persistent:false},()=>{if(fs.existsSync(trigger+'.notice'))console.error('[native-attachment] ready 321')});\n" +
  "fs.watchFile(trigger+'.permission',{interval:50,persistent:false},()=>{if(fs.existsSync(trigger+'.permission'))console.error('[native-diagnostic] adapter '+fs.readFileSync(trigger+'.permission','utf8'))});\n" +
  "fs.watchFile(trigger+'.animation',{interval:50,persistent:false},()=>{if(fs.existsSync(trigger+'.animation'))console.error('[native-locator] '+fs.readFileSync(trigger+'.animation','utf8'))});\n" +
  "console.log('ready');\nprocess.stdin.resume();\n", { mode: 0o700 });
let sharedPort;
for (;;) {
  const port = randomInt(20000, 30000);
  const reservations = [createServer().listen(port, '127.0.0.1'), createServer().listen(port + 1, '127.0.0.1')];
  const results = await Promise.allSettled(reservations.map((server) => once(server, 'listening')));
  await Promise.all(reservations.filter((server) => server.listening)
    .map((server) => new Promise((resolve) => server.close(resolve))));
  if (results.every((result) => result.status === 'fulfilled')) { sharedPort = port; break; }
}
const launcher = process.env.CROSSSCREEN_TEST_LAUNCHER ?? fileURLToPath(new URL('../desktop-host.mjs', import.meta.url));
// Pair in the previous, separately verified release, then update one side
// at a time. All children use the same isolated settings and mock inputs.
const previous = process.env.CROSSSCREEN_TEST_PREVIOUS_LAUNCHER ?? launcher;
const processes = new Set();

async function until(check, error) {
  for (const limit = Date.now() + 9000; Date.now() < limit;) {
    const result = await check();
    if (result) return result;
    await delay(30);
  }
  assert.fail(error);
}

async function start(name, login=false, entry=launcher) {
  const settings = join(root, name + '.json');
  const child = spawn(process.execPath, [entry, '0', ...(login?['--login-item']:[])], { stdio: ['pipe', 'pipe', 'pipe'], env: {
    ...process.env, CROSSSCREEN_APP_SESSION:session, CROSSSCREEN_DESKTOP_LOOPBACK: '1', CROSSSCREEN_SETTINGS_FILE: settings,
    CROSSSCREEN_DESKTOP_ADAPTER: adapter, CROSSSCREEN_DESKTOP_SHARED_PORT: String(sharedPort),
    CROSSSCREEN_DESKTOP_PET: '',
  } });
  const ended = once(child, 'close');
  processes.add(child);
  child.stderr.resume();
  let output = '';
  child.stdout.setEncoding('ascii').on('data', (data) => { output += data; });
  const url = await until(() => /^http:\/\/127\.0\.0\.1:\d+\//.exec(output)?.[0], 'missing local startup address');
  return { url, settings, signal:s=>child.stdin.write(s), async stop() { child.stdin.end(); await ended; processes.delete(child); } };
}

function post(app, path, payload, header, origin = new URL(app.url).origin) {
  return fetch(app.url + path, { method: 'POST', headers: {
    'Content-Type': 'application/json', [header]: '1', Origin: origin,
  }, body: JSON.stringify(payload) });
}
async function state(app) {
  const response = await fetch(app.url + 'snapshot');
  return response.ok ? response.json() : {};
}
const waitForPairing = (app) => until(async () => (await state(app)).pairing?.phase === 'listening', 'pairing listener not ready');

async function loginSafety() {
  const identity=await makeIdentity();
  const pair={...identity,token:randomBytes(32).toString('hex')};
  const profile=JSON.stringify({role:'host',address:'127.0.0.1'});
  const status=async app=>(await fetch(app.url+'desktop/status')).json();
  for (const kind of ['new','missing','unreadable','pending','revoked']) {
    const name='login-'+kind, settings=join(root,name+'.json');
    const path=settings+'.pair-host.json';
    const marker=settings+'.revoked-'+discoveryFingerprint(identity.cert);
    if (kind!=='new') await writeFile(settings+'.launch.json',profile);
    if (kind==='unreadable') await writeFile(path,'{');
    if (kind==='pending' || kind==='revoked')
      await writeFile(path,JSON.stringify({...pair,pending:kind==='pending'}),{mode:0o600});
    if (kind==='revoked') await writeFile(marker,'blocked');
    const before=await readFile(path).catch(()=>null);
    const app=await start(name,true);
    await until(async()=>!(await status(app)).launching,'login check stalled');
    assert.equal((await status(app)).ready,false);
    assert.equal((await post(app,'pairing',{action:'details'},'X-CrossScreen-Pairing')).status,403);
    assert.equal((await post(app,'desktop/start',{role:'host'},'X-CrossScreen-Desktop')).status,403);
    assert.equal((await post(app,'desktop/show',{},'X-CrossScreen-Desktop')).ok,false);
    app.signal('show-other\nsh');
    await delay(60);
    assert.equal((await post(app,'pairing',{action:'details'},'X-CrossScreen-Pairing')).status,403);
    if (kind==='missing') {
      app.signal('ow\r\nshow\n');
      await waitForPairing(app);
      assert.equal((await status(app)).ready,true);
    }
    await app.stop();
    assert.ok((before??Buffer.alloc(0)).equals((await readFile(path).catch(()=>null))??Buffer.alloc(0)));
    if (kind==='revoked') assert.equal(await readFile(marker,'utf8'),'blocked');
  }
  console.log('PASS: login never pairs fresh, missing, unreadable, pending or revoked records; only native show resumes setup');
}

try {
  await loginSafety();
  let host = await start('host',false,previous);
  let guest = await start('guest',false,previous);
  const setup=await (await fetch(host.url)).text();
  assert.match(setup,/配对后双方可共享键鼠。下一步可核对剪贴板共享范围。/);
  assert.equal((await fetch(host.url+'launch-ready.mjs')).status,200);
  assert.match(setup,/<main hidden/);
  assert.doesNotMatch(setup,/正在准备后台/);
  assert.equal((await post(host, 'desktop/start', { role: 'host' }, 'X-CrossScreen-Desktop', 'http://example.test')).status, 403);
  assert.equal((await post(host, 'desktop/start', { role: 'wrong' }, 'X-CrossScreen-Desktop')).status, 400);
  assert.equal((await post(host, 'desktop/start', { role: 'host' }, 'X-CrossScreen-Desktop')).status, 204);
  assert.equal((await post(guest, 'desktop/start', { role: 'guest' }, 'X-CrossScreen-Desktop')).status, 204);
  assert.match(await (await fetch(host.url)).text(), /aria-label="主窗口"/);
  // Native web views import modules without custom HTTP headers. The module
  // graph must remain available while all live state and actions require auth.
  const imports=new Set(['status.mjs','desktop-setup.mjs']);
  for(const path of imports){
    const resource=await globalThis.fetch(host.url+path);
    assert.equal(resource.status,200,path);
    for(const match of (await resource.text()).matchAll(/(?:from\s*|import\s*)['"]\.?\/([\w-]+\.mjs)['"]/g))
      imports.add(match[1]);
  }
  assert.ok(imports.has('first-use.mjs'));
  for(const route of ['snapshot','desktop/status','desktop/language','events','settings','native-state','diagnostics']){
    assert.equal((await globalThis.fetch(host.url+route)).status,403);
  }
  assert.equal((await fetch(host.url+'desktop-setup.mjs')).status,200);
  assert.equal((await fetch(host.url+'launch-ready.mjs')).status,200);
  assert.equal((await post(host, 'desktop/start', { role: 'host' }, 'X-CrossScreen-Desktop')).status, 409);
  await waitForPairing(host);
  const html = await (await fetch(guest.url)).text();
  for (const element of ['pairing','pairing-scope','group-scope','pairing-code','private-copy','pause-clipboard','clear-history']) {
    assert.ok(html.includes('id="' + element + '"'));
  }
  for (const app of [host, guest]) {
    const types=['text','image','file'];
    assert.deepEqual((await state(app)).clipboardScope,{send:types,receive:types});
  }
  const pair = (app, payload) => post(app,'pairing',payload,'X-CrossScreen-Pairing');
  const details = await (await pair(host,{action:'details'})).json();
  assert.match(details.code,/^\d{6}$/);
  assert.equal((await pair(guest,{ action:'join', ...details })).status,202);
  const online = app => until(async () => (await state(app)).connection === 'online','no online session');
  await Promise.all([online(host),online(guest)]);
  if (process.platform === 'darwin' && previous === launcher) {
    for (const permission of ['accessibility','input-monitoring','permission','ready']) {
      await writeFile(host.settings+'.input.permission',permission);
      await until(async () => (await state(host)).trial?.input === permission,'missing runtime permission state');
      assert.equal((await (await fetch(host.url+'diagnostics')).json()).adapter,permission);
      for (const app of [host,guest]) {
        const view = await state(app);
        assert.equal(view.connection,'online');
        assert.equal(view.trust.phase,'trusted');
      }
      assert.equal((await state(guest)).trial.input,'ready');
    }
    console.log('PASS: input permission loss and restoration reach only the local UI without dropping trust or transport');
  }
  const screens = [[0,0,1920,1080],[0,-900,1600,900]];
  for (const app of [host, guest]) {
    const reported = await until(async () => (await state(app)).screens?.peer,'missing peer display geometry');
    assert.deepEqual(reported,screens);
    const geometry=(await state(app)).screens;
    assert.deepEqual(geometry.localInfo,{builtin:0,mirrors:[1,2]});
    assert.deepEqual(geometry.peerInfo,geometry.localInfo);
    assert.deepEqual((await state(app)).screens.local,screens);
    assert.equal((await state(app)).trust.phase,'trusted');
  }
  assert.deepEqual(JSON.parse(await readFile(guest.settings + '.launch.json', 'utf8')), { role:'guest',address:'auto' });
  assert.deepEqual(JSON.parse(await readFile(host.settings + '.launch.json', 'utf8')), { role: 'host', address: '127.0.0.1' });
  const stream = await fetch(host.url + 'events');
  assert.match(stream.headers.get('content-type'), /^text\/event-stream/);
  const reader = stream.body.getReader();
  assert.match(new TextDecoder().decode((await reader.read()).value), /"connection":"online"/);
  await reader.cancel();
  const owner = (app, value) => until(async () => {
    const controller = (await state(app)).controller;
    return controller?.active && controller.owner === value;
  }, 'controller ownership did not synchronize');
  await Promise.all([owner(host, 'local'), owner(guest, 'peer')]);
  const layoutReady = async (app,edge,offset) => until(async () => {
    const current = await state(app);
    return current.layout?.phase === 'ready' && current.edge === edge && current.layout.offset === offset;
  }, 'saved layout not restored');
  await layoutReady(host,'right',0);
  assert.equal((await post(guest,'layout',{edge:'right',offset:125},'X-CrossScreen-Layout')).status,202);
  await Promise.all([layoutReady(guest,'right',125),layoutReady(host,'left',-125)]);
  assert.equal((await post(host,'layout',{edge:'left',offset:125},'X-CrossScreen-Layout')).status,202);
  await Promise.all([layoutReady(host,'left',125),layoutReady(guest,'right',-125)]);
  async function changeDisplays(screens,builtin,mirrors,offset) {
    await writeFile(guest.settings+'.display',JSON.stringify({screens,builtin,mirrors}));
    await until(async()=>{
      const view=(await state(host)).screens;
      return view.peerInfo?.builtin===builtin && JSON.stringify(view.peerInfo.mirrors)===JSON.stringify(mirrors);
    },'updated display mode missing from peer');
    await Promise.all([layoutReady(host,'left',offset),layoutReady(guest,'right',-offset)]);
    assert.equal((await state(host)).trust.phase,'trusted');
  }
  await changeDisplays([screens[0]],-1,[1],0);
  await changeDisplays([screens[0]],0,[2],0);
  await changeDisplays(screens,0,[1,2],125);
  console.log('PASS: live extended, external and mirrored modes restore the saved offset and preserve trust');
  const switchMonitor=async (digit,offset)=>{
    const ids=['1'.repeat(32),digit.repeat(32)];
    await writeFile(guest.settings+'.display',JSON.stringify({screens,builtin:0,mirrors:[1,1],ids}));
    await until(async()=>JSON.stringify((await state(host)).screens.peerInfo.mirrors)==='[1,1]','new monitor not reported');
    await Promise.all([layoutReady(host,'left',offset),layoutReady(guest,'right',-offset)]);
    assert.ok(!JSON.stringify((await state(host)).screens).includes(ids[1]));
  };
  for(const [digit,offset] of [['2',80],['3',150]]){
    await switchMonitor(digit,0);
    assert.equal((await post(host,'layout',{edge:'left',offset},'X-CrossScreen-Layout')).status,202);
    await layoutReady(host,'left',offset);
  }
  await switchMonitor('2',80);
  await switchMonitor('3',150);
  await changeDisplays(screens,0,[1,2],125);
  console.log('PASS: two display sets with identical geometry restore different verified layout profiles');
  if (previous === launcher) {
    const idle = await fetch(host.url+'native-state-v7',{headers:{'X-CrossScreen-Native':'1','X-MR-Check-Clipboard':'1'}});
    assert.equal(idle.status,200);
    assert.match(idle.headers.get('X-MR-Idle-Clipboard'),/^[01]{3}$/);
    assert.match(idle.headers.get('X-MR-Generation'),/^[a-f0-9-]{36}$/);
    await idle.text();
    console.log('PASS: empty clipboard hint travels with the current workspace generation');
  }
  const copyText = (app, body) => fetch(new URL('native-text-clipboard', app.url), {
    method: 'POST', headers: { 'Content-Type': 'text/plain; charset=utf-8', 'X-CrossScreen-Native': '1' }, body,
  });
  const access=rule=>post(guest,'access',{id:'hub',rule},'X-CrossScreen-Settings');
  assert.equal((await access(8)).status,400);
  assert.equal((await post(guest,'access',{id:'other',rule:7},'X-CrossScreen-Settings')).status,503);
  assert.equal((await access(4)).status,202);
  assert.deepEqual(await (await access()).json(),{control:false,text:false,files:true});
  await copyText(host,'denied-text');
  await writeFile(guest.settings+'.input','blocked');
  await delay(300);
  assert.equal(await readFile(host.settings+'.input.received','utf8').catch(()=>''),'');
  assert.ok(!(await (await fetch(guest.url+'native-text-clipboard',{headers:{'X-CrossScreen-Native':'1'}})).text()).includes('denied-text'));
  assert.equal((await access(7)).status,202);
  const policy=(key,value)=>post(guest,'settings',{key,value},'X-CrossScreen-Settings');
  const nativePost = (app, route, body) => fetch(new URL(route, app.url), {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-CrossScreen-Native': '1' }, body: JSON.stringify(body),
  });
  const checkLockRestore = process.platform === 'darwin' && previous === launcher;
  const lockCommand = app => readFile(app.settings+'.input.lock','utf8').catch(()=>'');
  const localLockState = async app => {
    const response = await fetch(app.url+'settings',{headers:{'X-CrossScreen-Native':'1'}});
    assert.ok(response.headers.get('X-MR-Generation'));
    const values = await response.json();
    assert.equal('macLockBinding' in values,false);
    return values.macLockControl;
  };
  const verifyLockRestore = async stage => {
    if (!checkLockRestore) return;
    assert.deepEqual(await localLockState(guest),{available:true,enabled:true});
    await until(async()=>!!(await lockCommand(guest)), 'missing fresh adapter policy');
    assert.equal(await lockCommand(guest),'mac-lock-control 1',stage);
    assert.equal(await lockCommand(host),'mac-lock-control 0');
    console.log('PASS: restored opt-in for the paired Mac only, '+stage);
  };
  if (checkLockRestore) {
    assert.deepEqual(await localLockState(guest),{available:true,enabled:false});
    assert.equal((await policy('macLockControl',true)).status,403);
    assert.equal((await policy('macLockBinding','a'.repeat(64))).status,400);
    const optIn = async (value, stamp) => fetch(guest.url+'settings', {
      method:'POST',headers:{'Content-Type':'application/json','X-CrossScreen-Native':'1','X-MR-Generation':stamp},
      body:JSON.stringify({key:'macLockControl',value}),
    });
    assert.equal((await optIn(true,'old-workspace')).status,409);
    for (const value of [true,false,true]) {
      const stamp=(await fetch(guest.url+'settings',{headers:{'X-CrossScreen-Native':'1'}})).headers.get('X-MR-Generation');
      assert.equal((await optIn(value,stamp)).status,202);
      assert.deepEqual(await localLockState(guest),{available:true,enabled:value});
      await until(async()=>await lockCommand(guest)==='mac-lock-control '+Number(value),'local lock policy');
      assert.equal((await localLockState(host)).enabled,false);
      assert.notEqual(await lockCommand(host),'mac-lock-control 1');
    }
    console.log('PASS: opt-in native setting scoped to the trusted local Mac, no page write or policy leak');
  }
  const locator=app=>readFile(app.settings+'.input.locator','utf8').catch(()=>'');
  const expectLocator=async value=>{
    await until(async()=>await locator(guest)==='cursor-locator '+value,'expected locator '+value);
    assert.equal(await locator(host),'cursor-locator 1');
  };
  const animate=async (app,source,result)=>{
    await writeFile(app.settings+'.input.animation',source+' '+result);
    await until(async()=>{
      const report=(await state(app)).cursorLocator;
      return report?.source===source && report?.result===result;
    },'missing local locator outcome');
  };
  assert.equal(await locator(guest),'cursor-locator 1');
  assert.equal((await policy('cursorLocator','false')).status,400);
  for (const enabled of [false,true]) {
    assert.ok((await policy('cursorLocator',enabled)).ok);
    await expectLocator(Number(enabled));
    await animate(guest,'local',enabled?'shown':'disabled');
  }
  const tray = (value,initialize=false) => nativePost(guest,'settings',{key:'petVisible',value,initialize});
  assert.equal((await state(guest)).petVisible,null);
  assert.ok((await tray(false,true)).ok);
  await expectLocator('1 ring');
  assert.ok((await policy('petSkin','orangeWhite')).ok);
  await expectLocator('1 ring');
  assert.ok((await tray(true)).ok);
  await expectLocator('1 orangeWhite');
  assert.ok((await tray(false,true)).ok);
  assert.equal((await state(guest)).petVisible,true,'legacy initialization replaced a saved preference');
  for(const skin of ['shorthair','siamese','oddWhite','tuxedo','ragdoll','bengal','lihua','black']){
    assert.ok((await policy('petSkin',skin)).ok);
    await expectLocator(skin==='black'?'1':'1 '+skin);
  }
  assert.equal((await policy('petSkin','ring')).status,400);
  assert.ok((await policy('petVisible',false)).ok);
  await expectLocator('1 ring');
  assert.ok((await policy('cursorLocator',false)).ok);
  await expectLocator('0');
  assert.ok((await policy('petSkin','siamese')).ok);
  assert.ok((await tray(true)).ok);
  await expectLocator('0');
  assert.ok((await policy('cursorLocator',true)).ok);
  await expectLocator('1 siamese');
  console.log('PASS: local locator defaults, legacy tray initialization, nine coats, ring and master switch');
  await animate(guest,'local','completed');
  for (const [source,result] of [['return','interrupted'],['remote','layer'],['remote','draw'],['return','recovered'],['remote','completed']]) {
    await animate(guest,source,'shown');
    await animate(guest,source,result);
  }
  assert.equal((await state(host)).cursorLocator,undefined);
  console.log('PASS: local locator diagnostics cross the Rust session and never reach the peer');
  for(const [key,value] of Object.entries({edgePolicy:3,convertEditing:false,blockFullscreen:true,excludedApps:['Game.exe','编辑器']}))
    assert.ok((await policy(key,value)).ok);
  const expected='edge-policy 3 0 1 '+Buffer.from('Game.exe\n编辑器').toString('base64');
  await until(async()=>await readFile(guest.settings+'.input.policy','utf8').catch(()=>'')===expected,'native edge preferences not received');
  assert.equal((await policy('excludedApps',['a\nb'])).status,400);
  assert.equal((await policy('edgePolicy',6)).status,400);
  assert.equal((await policy('peerAccess',{})).status,400);
  console.log('PASS: both directions honor access and only validated application filters reach the adapter');
  const desk=async value=>{
    assert.ok((await post(guest,'settings',{key:'deskName',value},'X-CrossScreen-Settings')).ok);
    await until(async()=> (await readFile(host.settings+'.input.spans','utf8').catch(()=>''))?.startsWith('layout-spans left 0 0')===Boolean(value),'desk edge policy');
  };
  await desk('卧室');
  await copyText(host,'desk-private');
  await delay(150);
  assert.ok(!(await (await fetch(guest.url+'native-text-clipboard',{headers:{'X-CrossScreen-Native':'1'}})).text()).includes('desk-private'));
  await desk('');
  console.log('PASS: dual room boundary disables automatic clipboard and native seams');
  const nativeHistory = (app) => fetch(new URL('native-clipboard-history-selection', app.url), {
    headers: { 'X-CrossScreen-Native': '1' },
  });
  const text = '受控剪贴板测试';
  const historyEntry = (app, label) => until(async () => (await state(app)).clipboardHistory?.entries
    .find((entry) => entry.label === label && entry.available), 'clipboard history entry did not synchronize');
  const privacy = (app, mode) => post(app,'clipboard-history',{ action:'mode', mode },'X-CrossScreen-History');
  assert.equal((await privacy(host,'private-once')).status,202);
  assert.equal((await copyText(host,'private')).status,202);
  assert.equal((await state(host)).clipboardMode,'shared');
  const pausedFile=join(root,'paused-copy.txt');
  await writeFile(pausedFile,'fixture');
  const nativeRead=route=>fetch(guest.url+route,{headers:{'X-CrossScreen-Native':'1'}});
  const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEklEQVR4nGP4z8DAAMIM/4EAAB/uBfsL2WiLAAAAAElFTkSuQmCC','base64');
  const historyBeforePause=await Promise.all([host,guest].map(async app=>(await state(app)).clipboardHistory.entries.map(e=>e.id)));
  const assertPrivate=async()=>{
    assert.deepEqual(await Promise.all([host,guest].map(async app=>(await state(app)).clipboardHistory.entries.map(e=>e.id))),historyBeforePause);
    assert.doesNotMatch(await (await nativeRead('native-text-clipboard')).text(),/paused/);
    assert.match(await (await nativeRead('native-image-clipboard')).text(),/^1\n$/);
    assert.ok(!(await (await nativeRead('native-file-clipboard')).json()).file);
  };
  assert.equal((await privacy(host,'paused')).status,202);
  assert.equal((await copyText(host,'paused')).status,202);
  assert.equal((await nativePost(host,'copy-file-clipboard',{path:pausedFile})).status,202);
  assert.equal((await fetch(host.url+'native-image-clipboard',{method:'POST',
    headers:{'X-CrossScreen-Native':'1','Content-Type':'image/png'},body:png})).status,202);
  await delay(200);
  await assertPrivate();
  assert.equal((await privacy(host,'shared')).status,202);
  await delay(300);
  await assertPrivate();
  console.log('PASS: paused text, image and file copies do not enter history or replay on resume');
  const rich = '富文本🙂\0<strong>富文本🙂</strong>\0{\\rtf1\\b hello}';
  assert.equal((await copyText(host,rich)).status,202);
  const richEntry = await historyEntry(guest,'富文本🙂');
  for (const app of [host,guest]) {
    assert.ok(!(await state(app)).clipboardHistory.entries.some(e => ['private','paused'].includes(e.label)));
  }
  assert.equal((await post(guest,'clipboard-history',{id:richEntry.id},'X-CrossScreen-History')).status,202);
  assert.equal(await (await nativeHistory(guest)).text(),'text\n' + rich);
  const clear = app => post(app,'clipboard-history',{action:'clear'},'X-CrossScreen-History');
  assert.equal((await clear(guest)).status,400);
  assert.equal((await clear(host)).status,202);
  await until(async () => (await state(guest)).clipboardHistory.entries.length === 0,'history not cleared');
  assert.equal((await copyText(host, text)).status, 202);
  const textEntry = await historyEntry(guest, text);
  assert.equal((await post(guest, 'clipboard-history', { id: textEntry.id }, 'X-CrossScreen-History')).status, 202);
  assert.equal(await (await nativeHistory(guest)).text(), 'text\n' + text);
  assert.equal(await (await nativeHistory(guest)).text(), '', 'history selection must be single use');

  const source = join(root, 'history-file.txt');
  const target = join(root, 'history-inbox');
  await mkdir(target);
  await writeFile(source, 'first version');
  assert.equal((await nativePost(host, 'copy-file-clipboard', { path: source })).status, 202);
  const fileEntry = await historyEntry(guest, 'history-file.txt');
  await writeFile(source, 'latest version after copy');
  assert.equal((await post(guest, 'clipboard-history', { id: fileEntry.id }, 'X-CrossScreen-History')).status, 202);
  const fileHistory = await (await nativeHistory(guest)).text();
  assert.match(fileHistory, /^remote-file\n[a-f0-9]{32}$/);
  const prepared=await nativePost(guest,'paste-attachment-clipboard',{id:fileHistory.split('\n')[1]});
  assert.equal(prepared.status,200);
  assert.ok(prepared.headers.get('X-MR-Generation'));
  assert.equal(await readFile(await prepared.text(),'utf8'), 'latest version after copy');
  console.log('PASS: authenticated host proxy returns the current checked file for attachment paste');
  const stamp=prepared.headers.get('X-MR-Generation');
  if (previous === launcher) {
    const relayID = fileHistory.split('\n')[1];
    const relayPost = (url,body,revision=stamp) => fetch(guest.url+url,{
      method:'POST', headers:{'X-CrossScreen-Native':'1','Content-Type':'application/json',
        'X-MR-Generation':revision}, body:JSON.stringify(body)
    });
    for (const route of ['native-drag','native-drag-text','native-finder-paste','native-file-clipboard-text',
      'native-relay-state','native-relay-press']) {
      const snapshot=await nativeRead(route);
      assert.equal(snapshot.status,200);
      assert.equal(snapshot.headers.get('X-MR-Generation'),stamp);
      if (route==='native-file-clipboard-text') assert.equal(snapshot.headers.get('X-MR-Count'),'1');
      await snapshot.text();
    }
    assert.equal((await fetch(guest.url+'native-relay-state')).status,403);
    const diagnostic = 'native-drag-diagnostic';
    assert.equal((await nativePost(guest,diagnostic,{reason:'direct'})).status,409);
    assert.equal((await relayPost(diagnostic,{reason:'direct'},'old')).status,409);
    assert.equal((await relayPost(diagnostic,{reason:'unknown-target'})).status,202);
    assert.equal((await state(guest)).dragCheck.reason,'unknown-target');
    assert.ok(!(await state(host)).dragCheck);
    assert.equal((await relayPost('relay-press',{id:relayID,sequence:42},'stale')).status,409);
    assert.equal((await relayPost('relay-press',{id:relayID,sequence:42})).status,202);
    assert.equal((await (await nativeRead('native-relay-press')).json())[0].id,relayID);
    const received=await relayPost('relay-clipboard',{id:relayID});
    assert.equal(received.status,200);
    assert.equal(received.headers.get('X-MR-Generation'),stamp);
    assert.equal(await readFile(await received.text(),'utf8'),'latest version after copy');
    assert.equal(await (await nativeRead('native-relay-state')).text(),relayID+' ready 100');
    assert.equal((await relayPost('cancel-relay',{id:relayID})).status,202);
    console.log('PASS: authenticated relay through desktop proxy, generation, press, verified receipt and dismissal');
  }
  const report = (generation,data={reason:'excluded'}) => fetch(guest.url+'native-paste-check',{
    method:'POST', headers:{'X-CrossScreen-Native':'1','Content-Type':'application/json',
      ...(generation && {'X-MR-Generation':generation})}, body:JSON.stringify(data)
  });
  assert.equal((await report()).status,409);
  assert.equal((await report('older')).status,409);
  assert.equal((await report(stamp)).status,202);
  assert.equal((await state(guest)).pasteCheck.reason,'excluded');
  assert.ok(!(await state(host)).pasteCheck);
  console.log('PASS: local attachment diagnostic rejects missing and stale workspace generations');
  await writeFile(guest.settings+'.input.notice','1');
  await until(async () => (await state(guest)).pasteCheck?.reason==='ready','no native paste event');
  const check = (await state(guest)).pasteCheck;
  assert.deepEqual(check,{reason:'ready',at:check.at});
  const firstState = async () => {
    const response=await fetch(guest.url+'events',{headers:{'X-CrossScreen-Native':'1'}});
    const reader=response.body.pipeThrough(new TextDecoderStream()).getReader();
    try {
      let message='';
      while (!message.includes('\n\n')) message+=(await reader.read()).value;
      return JSON.parse(message.slice(6,message.indexOf('\n\n')));
    } finally { await reader.cancel(); }
  };
  const event=await firstState();
  assert.equal(event.attachmentNotice,'ready');
  assert.equal(event.attachmentRevision,321);
  assert.equal(event.attachmentNoticeAt,check.at);
  const ack={hint:'pointer',at:check.at};
  assert.equal((await report('older',ack)).status,409);
  assert.equal((await report(stamp,ack)).status,202);
  assert.equal((await firstState()).attachmentNotice,undefined);
  assert.deepEqual((await state(guest)).pasteCheck,{...check,hint:'pointer'});
  assert.equal((await report(stamp,{hint:'pet',at:check.at})).status,202);
  assert.deepEqual((await state(guest)).pasteCheck,{...check,hint:'pet'});
  assert.equal((await firstState()).attachmentNotice,undefined);
  assert.ok(!(await state(host)).pasteCheck);
  console.log('PASS: native paste notice reaches only the receiver and stops repeating after acknowledgement');
  assert.equal((await nativePost(guest, 'paste-file-clipboard', { id: fileHistory.split('\n')[1], directory: target })).status, 202);
  assert.equal(await readFile(join(target, 'history-file.txt'), 'utf8'), 'latest version after copy');

  const records = [host.settings+'.pair-host.json',guest.settings+'.pair-guest.json'];
  const savedTrust = await Promise.all(records.map(file=>readFile(file)));
  if (process.env.CROSSSCREEN_PROTECT_PAIR === '1') {
    for (const bytes of savedTrust) {
      const record = JSON.parse(bytes);
      assert.deepEqual(Object.keys(record), ['sealedV1']);
      assert.ok(typeof record.sealedV1 === 'string' && record.sealedV1.length > 40);
    }
    console.log('PASS: both sides saved only protected pairing records');
  }
  async function sameTrust() {
    for (const [index,file] of records.entries())
      assert.ok((await readFile(file)).equals(savedTrust[index]),'saved pairing changed across restart');
  }
  await guest.stop();
  await until(async () => {
    const history = (await state(host)).clipboardHistory;
    return history && !history.online && history.entries.some((entry) => entry.id === textEntry.id && !entry.available);
  },'guest exit lost history');
  await animate(host,'local','shown');
  await animate(host,'local','completed');
  assert.notEqual((await state(host)).connection,'online');
  await writeFile(guest.settings+'.input.locator','');
  // Only a command from the new adapter may satisfy the restart check.
  if (checkLockRestore) await writeFile(guest.settings+'.input.lock','');
  guest = await start('guest');
  await Promise.all([owner(host,'local'),owner(guest,'peer')]);
  await sameTrust();
  await verifyLockRestore('normal restart');
  await expectLocator('1 siamese');
  assert.equal((await state(guest)).cursorLocator,undefined);
  assert.equal((await state(host)).cursorLocator.source,'local');
  assert.equal((await state(host)).cursorLocator.result,'completed');
  console.log('PASS: extended display diagnostics work offline and are not saved across relaunch');
  await historyEntry(host, text);
  const restored = await historyEntry(guest, text);
  assert.equal((await post(guest,'clipboard-history',{id:restored.id},'X-CrossScreen-History')).status,202);
  assert.equal(await (await nativeHistory(guest)).text(), 'text\n' + text);
  const mode=async value=>Promise.all([host,guest].map(app=>until(async()=>(await state(app)).controller?.free===value,'control mode mismatch')));
  await mode(true);
  const settingsHeaders={'X-CrossScreen-Settings':'1',Origin:new URL(guest.url).origin};
  const loadSettings=async()=> (await fetch(new URL('settings',guest.url),{headers:settingsHeaders})).json();
  const deviceScope=(await loadSettings()).jumpKeys.scope;
  const setJump=(key)=>post(guest,'settings',{key:'jumpKeys',value:{scope:deviceScope,id:'hub',chord:key?{mask:5,key}:null}},'X-CrossScreen-Settings');
  assert.equal((await setJump(63)).status,202);
  const mapped=async()=>readFile(guest.settings+'.input.shortcuts','utf8').catch(()=>'');
  await until(async()=>/^jump-keys 1 1343 [0-9]+$/.test(await mapped()),'missing shortcut');
  const handle=(await mapped()).split(' ').at(-1);
  const before=(await state(guest)).trial.crossings;
  if (previous===launcher) {
    for (const reason of ['locked','dark']) {
      await writeFile(host.settings+'.input.gate',reason);
      await writeFile(guest.settings+'.input',reason);
      await until(async()=> (await state(guest)).handoffCheck?.reason==='peer-'+reason,'dual missing '+reason);
      assert.equal((await state(guest)).trial.crossings,before);
    }
    await writeFile(host.settings+'.input.gate','unlocked');
    console.log('PASS: authenticated dual session forwards lock and display refusals without granting control');
  }
  await writeFile(guest.settings+'.input','group-jump k'+handle);
  await until(async()=> (await state(guest)).trial.crossings>before,'shortcut did not reach authenticated peer');
  assert.equal((await setJump(null)).status,202);
  await until(async()=>(await mapped())==='jump-keys 0','shortcut not cleared');
  console.log('PASS: assigned device shortcut crosses via local IPC and Rust with a confirmed handoff');
  await until(async()=> (await readFile(host.settings+'.input.received','utf8').catch(()=>''))==='ok','guest input not received');
  console.log('PASS: guest initiates control and forwards keyboard via Rust');
  for(const free of [false,true]){
    assert.equal((await post(host,'controller',{free},'X-CrossScreen-Controller')).status,202);
    await mode(free);
    if(!free)assert.equal((await post(guest,'layout',{edge:'right',offset:100},'X-CrossScreen-Layout')).status,400);
  }
  console.log('PASS: negotiated dual free control and fixed mode');
  const handoff = app => post(app,'controller',{},'X-CrossScreen-Controller');
  assert.equal((await handoff(guest)).status,400);
  assert.equal((await handoff(host)).status,202);
  await Promise.all([owner(host,'peer'),owner(guest,'local')]);
  await historyEntry(guest,text);
  await guest.stop();
  await host.stop();
  if (checkLockRestore) await writeFile(guest.settings+'.input.lock','');
  host = await start('host',true);
  guest = await start('guest',true);
  await Promise.all([owner(host,'peer'),owner(guest,'local')]);
  await verifyLockRestore('login restart');
  await Promise.all([layoutReady(host,'left',125),layoutReady(guest,'right',-125)]);
  assert.equal((await state(guest)).clipboardHistory.entries.length,0);
  await sameTrust();
  if (previous!==launcher) console.log('PASS: old pair, mixed versions and both upgraded retained identical trust records');
  for (const app of [host,guest]) {
    assert.equal((await post(app,'pairing',{action:'details'},'X-CrossScreen-Pairing')).status,403);
    app.signal('show\nshow\n');
  }
  console.log('PASS: both login launches restore trust, fixed controller and display layout before any foreground request');
  assert.equal((await handoff(guest)).status,202);
  await Promise.all([owner(host,'local'),owner(guest,'peer')]);
  const workspace=async app=>(await (await fetch(app.url+'desktop/status')).json()).workspace;
  const change=async app=>{
    const {generation}=await workspace(app);
    const apply=(action,fields={})=>post(app,'desktop/workspaces',{action,generation,...fields},'X-CrossScreen-Desktop');
    assert.equal((await apply('create',{name:'家庭'})).status,204);
    const home=await workspace(app);
    assert.ok(home.locked && home.reason.includes('锁定'));
    await writeFile(app.settings+'.input.locator','');
    if (checkLockRestore) await writeFile(app.settings+'.input.lock','');
    assert.equal((await apply('select',{id:'default',generation:home.generation})).status,204);
    return generation;
  };
  const setLocale=(app,language)=>post(app,'desktop/language',{language},'X-CrossScreen-Desktop');
  const language=async app=>(await (await fetch(app.url+'desktop/language')).json()).language;
  assert.equal(await language(guest),'system');
  assert.equal((await setLocale(guest,'en')).status,200);
  assert.equal((await setLocale(guest,'../bad')).status,400);
  assert.ok((await tray(false)).ok);
  await expectLocator('1 ring');
  const old=await change(guest);
  assert.equal(await language(guest),'en');
  assert.equal(await language(host),'system');
  await Promise.all([online(host),online(guest)]);
  await verifyLockRestore('workspace return');
  await expectLocator('1 ring');
  assert.ok((await tray(true)).ok);
  await expectLocator('1 siamese');
  const now=await workspace(guest);
  assert.notEqual(old,now.generation);
  const native={'X-CrossScreen-Native':'1'};
  for(const route of ['native-file-clipboard','native-file-clipboard-text','native-text-clipboard','native-image-clipboard']){
    const response=await fetch(guest.url+route,{headers:native});
    assert.equal(response.headers.get('X-MR-Generation'),now.generation);
    assert.equal((await fetch(guest.url+route,{headers:{...native,'X-MR-Generation':old}})).status,409);
  }
  for(const route of ['native-text-clipboard','native-image-clipboard','copy-file-clipboard','paste-history-local','paste-attachment-clipboard']){
    for (const stale of [{},{'X-MR-Generation':old}]) {
      const response=await fetch(guest.url+route,{method:'POST',headers:{...native,...stale},body:'old-space'});
      assert.equal(response.status,409);
    }
  }
  const fresh=await fetch(guest.url+'native-text-clipboard',{method:'POST',headers:{...native,
    'Content-Type':'text/plain; charset=utf-8','X-MR-Generation':now.generation},body:'new-space'});
  assert.equal(fresh.status,202);
  await historyEntry(host,'new-space');
  assert.ok(!(await state(host)).clipboardHistory.entries.some(e=>e.label==='old-space'));
  console.log('PASS: free control layout edits, fixed owner check and native clipboard generation after round-trip');
  await guest.stop();
  await host.stop();
  console.log('PASS: isolated startup, pairing, dual-screen reports, controller handoff/restart, private copy, rich text and file history');
} finally {
  for (const child of processes) child.stdin.end();
}

