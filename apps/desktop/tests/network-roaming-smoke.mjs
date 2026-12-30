// SPDX-License-Identifier: MPL-2.0
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { randomInt, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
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
  "console.log('ready');\nrequire('node:readline').createInterface({input:process.stdin}).on('line',line=>{"+
  "if(line.startsWith('mac-lock-control ')) require('node:fs').writeFileSync(require('node:path').join(process.env.MR_TEST_LAN,process.env.MR_TEST_ROLE+'.lock'),line);"+
  "if(line.startsWith('recover-control ')) console.log('input-result '+line.split(' ')[2]+' clear')});\n", { mode: 0o700 });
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
const processes = new Set();

async function until(check, error) {
  for (const limit = Date.now() + 16000; Date.now() < limit;) {
    const result = await check();
    if (result) return result;
    await delay(30);
  }
  assert.fail(error);
}

async function start(name, login=false, settings=join(root, name + '.json')) {
  const child = spawn(process.execPath, [launcher, '0', ...(login?['--login-item']:[])], { stdio: ['pipe', 'pipe', 'pipe'], env: {
    ...process.env, CROSSSCREEN_APP_SESSION:session, CROSSSCREEN_DESKTOP_LOOPBACK: '0', MR_TEST_LAN: root, MR_TEST_ROLE: name,
    NODE_OPTIONS: '--import=' + new URL('./virtual-lan.mjs', import.meta.url).href, CROSSSCREEN_SETTINGS_FILE: settings,
    CROSSSCREEN_DESKTOP_ADAPTER: adapter, CROSSSCREEN_DESKTOP_SHARED_PORT: String(sharedPort),
    CROSSSCREEN_DESKTOP_PET: '',
  } });
  const ended = once(child, 'close');
  processes.add(child);
  child.stderr.on('data', data => { if (/Error:/.test(String(data))) console.error(String(data).split('\n').find(l=>l.includes('Error:'))); });
  let output = '';
  child.stdout.setEncoding('ascii').on('data', (data) => { output += data; });
  const url = await until(() => /^http:\/\/127\.0\.0\.1:\d+\//.exec(output)?.[0], 'missing local startup address');
  return { url, settings, show:()=>child.stdin.write('show\n'), async stop() { child.stdin.end(); await ended; processes.delete(child); } };
}

async function post(app, path, payload, header, origin = new URL(app.url).origin) {
  const {generation}= (await status(app)).workspace;
  return fetch(app.url + path, { method: 'POST', headers: {
    'Content-Type': 'application/json', [header]: '1', Origin: origin,'X-MR-Generation': generation,
  }, body: JSON.stringify(payload) });
}
async function state(app) {
  const response = await fetch(app.url + 'snapshot').catch(()=>({ok:false}));
  return response.ok ? response.json() : {};
}
const waitForPairing = (app) => until(async () => (await state(app)).pairing?.phase === 'listening', 'pairing listener not ready');

const change = (role, addresses) => writeFile(join(root,role+'.net'),addresses);
const status = async app => (await fetch(app.url+'desktop/status')).json();
const hostA='192.168.88.10', hostB='192.168.88.11', guestA='192.168.88.20', guestB='192.168.88.21';
const pair = (app, payload) => post(app,'pairing',payload,'X-CrossScreen-Pairing');
const online = (guest, local, peer) => until(async () => {
  const s=await state(guest);
  return s.connection==='online' && s.trust?.phase==='trusted' && s.endpoints?.local===local && s.endpoints?.peer===peer;
}, 'missing authenticated session '+local+' -> '+peer);
try {
  await change('host','');
  await change('guest',guestA);
  await writeFile(join(root,'host.json.launch.json'),JSON.stringify({role:'host',address:hostA}));
  let host=await start('host');
  assert.equal((await status(host)).waitingForHostAddress,true);
  const offlineFrame=await fetch(host.url+'native-pet-frame?0',{headers:{'X-CrossScreen-Native':'1'}});
  assert.equal(offlineFrame.status,200);
  assert.equal(offlineFrame.headers.get('content-type'),'image/png');
  await offlineFrame.arrayBuffer();
  assert.equal((await status(host)).ready,false);
  console.log('PASS: offline host shows the pet before the network starts');
  await change('host',hostB);
  await waitForPairing(host);
  assert.equal((await (await pair(host,{action:'details'})).json()).address,hostB);
  await change('host',hostA);
  await until(async()=> (await status(host)).ready && JSON.parse(await readFile(host.settings+'.launch.json')).address===hostA, 'pairing listener not rebound');
  await waitForPairing(host);
  let guest=await start('guest');
  assert.equal((await post(guest,'desktop/start',{role:'guest'},'X-CrossScreen-Desktop')).status,204);
  const details=await (await pair(host,{action:'details'})).json();
  assert.equal(details.address,hostA);
  assert.equal((await pair(guest,{action:'join',...details})).status,202);
  await online(guest,guestA,hostA);
  console.log('PASS: offline launch resumes pairing after network recovery');
  await until(async()=>!JSON.parse(await readFile(guest.settings+'.pair-guest.json','utf8')).pending,'guest trust still pending');
  const trustFiles=[host.settings+'.pair-host.json',guest.settings+'.pair-guest.json'];
  const records=await Promise.all(trustFiles.map(f=>readFile(f)));
  await Promise.all([host.stop(),guest.stop()]);
  await Promise.all([change('host',''),change('guest','')]);
  [host,guest]=await Promise.all([start('host',true),start('guest',true)]);
  assert.equal((await status(host)).waitingForHostAddress,true);
  await change('guest',guestA);
  await until(async()=> (await status(guest)).ready,'offline login guest not ready');
  assert.notEqual((await state(guest)).connection,'online');
  await change('host',hostA);
  await online(guest,guestA,hostA);
  for (const [i,path] of trustFiles.entries()) assert.ok(records[i].equals(await readFile(path)));
  console.log('PASS: both login items started offline and auto-connected over restored LAN without a window, re-pair or trust rewrite');
  // A single workspace can become readable after the login probe. Model this
  // with a second synthetic profile, never altering an existing trust record.
  const delayed=join(root,'delayed.json');
  await writeFile(delayed+'.launch.json',await readFile(guest.settings+'.launch.json'));
  await guest.stop();
  const waiting=await start('guest',true,delayed);
  await until(async()=>!(await status(waiting)).launching,'initial trust check stalled');
  assert.equal((await status(waiting)).ready,false);
  await writeFile(delayed+'.pair-guest.json',records[1],{flag:'wx',mode:0o600});
  await online(waiting,guestA,hostA);
  assert.ok((await readFile(delayed+'.pair-guest.json')).equals(records[1]));
  await waiting.stop();
  guest=await start('guest',true);
  await online(guest,guestA,hostA);
  host.show(); guest.show();
  console.log('PASS: late credential availability automatically restores a single paired workspace while still hidden');
  const input = (app,action,origin) => post(app,'input-control',{action},'X-CrossScreen-Diagnostics',origin);
  assert.equal((await input(guest,'recover','https://example.invalid')).status,403);
  for (const [app,action] of [[guest,'recover'],[host,'restart']]) {
    assert.equal((await input(app,action)).status,202);
    await until(async()=>{
      const state=await (await fetch(app.url+'snapshot')).json();
      return state.connection==='online' && state.recovery?.action===action && state.recovery.local==='clear'
        && state.recovery.peer==='clear' && !state.recovery.running;
    },'authenticated input recovery not confirmed');
  }
  console.log('PASS: both diagnostic entry points through the desktop host and authenticated relay');
  const guestLock=join(root,'guest.lock');
  const expectLock=async enabled=>{
    if (process.platform!=='darwin') return;
    await until(async()=> (await readFile(guestLock,'utf8').catch(()=>''))==='mac-lock-control '+Number(enabled),
      'wrong adapter lock policy after network or workspace change');
  };
  if (process.platform==='darwin') {
    const {generation}=(await status(guest)).workspace;
    const enabled=await fetch(guest.url+'settings',{method:'POST',
      headers:{'X-CrossScreen-Native':'1','Content-Type':'application/json','X-MR-Generation':generation},
      body:JSON.stringify({key:'macLockControl',value:true})});
    assert.equal(enabled.status,202);
    await expectLock(true);
  }
  await change('guest','');
  await until(async()=> (await state(guest)).connection!=='online','guest stayed online');
  await change('guest',guestB);
  await online(guest,guestB,hostA);
  console.log('PASS: guest interface loss and new source address');
  await change('host','');
  await delay(1800);
  await change('host',hostA);
  await delay(1800);
  await online(guest,guestB,hostA);
  if (process.platform==='darwin') await writeFile(guestLock,'');
  await change('host',hostB);
  await online(guest,guestB,hostB);
  await expectLock(true);
  await until(async()=> JSON.parse(await readFile(guest.settings+'.launch.json')).lastHost===hostB,'verified IP not cached');
  console.log('PASS: host rebind, authenticated rediscovery and address cache');
  const space=async(app,action,fields={})=>{
    const {generation}=(await status(app)).workspace;
    return post(app,'desktop/workspaces',{action,generation,...fields},'X-CrossScreen-Desktop');
  };
  const setLayout=async (edge,offset)=>{
    await until(async()=> (await state(host)).layout?.phase==='ready','layout not ready');
    assert.equal((await post(host,'layout',{edge,offset},'X-CrossScreen-Layout')).status,202);
    await checkLayout(edge,offset);
  };
  const checkLayout=(edge,offset)=>until(async()=>{
    const s=await state(guest);
    return s.layout?.phase==='ready' && s.edge===(edge==='left'?'right':'left') && s.layout.offset===-offset;
  },'incorrect workspace layout');
  await setLayout('left',125);
  const prior=await readFile(guest.settings+'.pair-guest.json');
  const old=(await status(guest)).workspace.generation;
  assert.equal((await space(guest,'rename',{name:'公司'})).status,204);
  assert.equal((await space(guest,'create',{name:'公司'})).status,400);
  for(const app of [guest,host]){
    assert.equal((await space(app,'create',{name:'家里'})).status,204);
    assert.equal((await status(app)).ready,false);
  }
  assert.equal((await space(guest,'auto',{generation:old})).status,409);
  assert.equal((await post(host,'desktop/start',{role:'host',address:hostB},'X-CrossScreen-Desktop')).status,204);
  await waitForPairing(host);
  assert.equal((await post(guest,'desktop/start',{role:'guest'},'X-CrossScreen-Desktop')).status,204);
  const home=await (await pair(host,{action:'details'})).json();
  assert.equal((await pair(guest,{action:'join',...home})).status,202);
  await online(guest,guestB,hostB);
  const settings=async app=>(await fetch(app.url+'settings',{headers:{'X-CrossScreen-Settings':'1'}})).json();
  assert.equal((await settings(guest)).textClipboard,false);
  await expectLock(false);
  assert.deepEqual(await readFile(guest.settings+'.pair-guest.json'),prior);
  await setLayout('right',60);
  const homeGuest=(await status(guest)).workspace.active;
  const homeHost=(await status(host)).workspace.active;
  assert.equal((await space(guest,'auto')).status,204);
  for(const [to,expected] of [['default','default'],[homeHost,homeGuest],['default','default']]){
    assert.equal((await space(host,'select',{id:to})).status,204);
    await until(async()=> (await status(guest)).workspace.active===expected,'automatic workspace selection');
    await online(guest,guestB,hostB);
    assert.equal((await settings(guest)).textClipboard,expected==='default');
    await expectLock(expected==='default');
    if(expected==='default')await checkLayout('left',125);
    else await checkLayout('right',60);
  }
  console.log('PASS: independent workspace pairing, stale generation, authenticated automatic switching and clipboard settings');
  await writeFile(join(root,'no-multicast'),'1');
  await guest.stop();
  const resumed=await start('guest');
  await online(resumed,guestB,hostB);
  await change('host',hostA+' 192.168.88.12');
  await until(async()=> (await status(host)).waitingForHostAddress,'missing network selector');
  assert.equal((await post(host,'desktop/start',{role:'host',address:hostA},'X-CrossScreen-Desktop')).status,204);
  await until(async()=> (await state(resumed)).connection!=='online','old guest session still active');
  const connect = address => post(resumed, 'join', {action:'connect',address}, 'X-CrossScreen-Join');
  assert.equal((await connect('192.168.88.99')).status,202);
  await until(async()=> (await state(resumed)).join?.phase==='failed','wrong target did not fail');
  assert.equal(JSON.parse(await readFile(resumed.settings+'.launch.json')).lastHost,hostB);
  assert.equal((await connect(hostA)).status,202);
  await online(resumed,guestB,hostA);
  await expectLock(true);
  await until(async()=> JSON.parse(await readFile(resumed.settings+'.launch.json')).lastHost===hostA,'manual address not saved');
  console.log('PASS: blocked multicast, unverified address ignored, manual IP only');
  console.log('PASS: restart and explicit multi-interface choice without re-pairing');
} finally {
  for (const child of processes) child.stdin.end();
}
