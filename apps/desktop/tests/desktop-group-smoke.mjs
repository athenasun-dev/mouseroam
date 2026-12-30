// SPDX-License-Identifier: MPL-2.0
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { randomUUID, randomInt } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, realpath, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { createCanvas } from '@napi-rs/canvas';

const session=randomUUID();
const auth={'X-CrossScreen-Session':session};
const root = await mkdtemp(join(tmpdir(), 'crossscreen-desktop-'));
const adapter = join(root, 'adapter');
await writeFile(adapter, '#!' + process.execPath + '\n' +
  "function report(tag){console.error('[native-display] '+JSON.stringify({screens:[[0,0,1920,1080],[0,-900,1600,900]],mirrors:[1,2],builtin:0,ids:['0'.repeat(32),tag.repeat(32)]}));}\n" +
  "const fs=require('node:fs'), trigger=process.env.CROSSSCREEN_SETTINGS_FILE+'.point';fs.watchFile(trigger,{interval:40,persistent:false},()=>{if(fs.existsSync(trigger)){console.log('group-point 800 -900');console.log('offer up 5000')}});\n" +
  "const monitor=trigger+'.display';function screen(){const tag=fs.existsSync(monitor)?fs.readFileSync(monitor,'utf8'):'a';if(/^[ab]$/.test(tag))report(tag);} screen();fs.watchFile(monitor,{interval:40,persistent:false},screen);\n" +
  "const hotkey=trigger+'.jump';fs.watchFile(hotkey,{interval:40,persistent:false},()=>{if(fs.existsSync(hotkey))console.log('group-jump k'+fs.readFileSync(hotkey,'utf8'));});\n" +
   "console.log('ready'); let edge='right'; require('node:readline').createInterface({input:process.stdin}).on('line',l=>{ if(l.startsWith('cursor-locator '))fs.writeFileSync(trigger+'.locator',l); if(l.startsWith('jump-keys '))fs.writeFileSync(trigger+'.bindings',l); if(l.startsWith('recover-control '))console.log('input-result '+l.split(' ')[2]+' clear'); if(l.startsWith('layout-spans '))fs.writeFileSync(trigger+'.spans',l); if(l.startsWith('layout-edge ')) edge=l.split(' ')[1]; if(l==='group-jump') console.log('offer '+edge+' 5000'); if(l.startsWith('offer ')){const state=fs.existsSync(trigger+'.gate')?fs.readFileSync(trigger+'.gate','utf8'):''; console.log(['locked','dark'].includes(state)?'return '+state:'accepted');} if(l==='return locked'||l==='return dark')console.error('[handoff-check] peer-'+ l.slice(7)); });\n", { mode: 0o700 });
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
  for (const limit = Date.now() + 9000; Date.now() < limit;) {
    const result = await check();
    if (result) return result;
    await delay(30);
  }
  assert.fail(typeof error === 'function' ? error() : error);
}

async function start(name) {
  const settings = join(root, name + '.json');
  const temp = join(root, name + '.tmp');
  await mkdir(temp,{recursive:true});
  const child = spawn(process.execPath, [launcher, '0'], { stdio: ['pipe', 'pipe', 'pipe'], env: {
    ...process.env, CROSSSCREEN_APP_SESSION:session, CROSSSCREEN_DESKTOP_LOOPBACK: '1', CROSSSCREEN_SETTINGS_FILE: settings,
    HOME:temp, TMPDIR:temp, TMP:temp, TEMP:temp,
    CROSSSCREEN_DESKTOP_ADAPTER: adapter, CROSSSCREEN_DESKTOP_SHARED_PORT: String(sharedPort),
    CROSSSCREEN_DESKTOP_PET: '',
  } });
  const ended = once(child, 'close');
  processes.add(child);
  child.stderr.on('data', data=>{ if (/Error|Exception|failed/.test(String(data))) console.error(name,String(data).slice(0,500)); });
  let output = '';
  child.stdout.setEncoding('ascii').on('data', (data) => { output += data; });
  const url = await until(() => /^http:\/\/127\.0\.0\.1:\d+\//.exec(output)?.[0], 'missing local startup address');
  return { url, settings, temp:await realpath(temp), async stop() { child.stdin.end(); await ended; processes.delete(child); } };
}

function post(app, path, payload, header, origin = new URL(app.url).origin) {
  return fetch(app.url + path, { method: 'POST', headers: {
    ...auth, 'Content-Type': 'application/json', [header]: '1', Origin: origin,
  }, body: JSON.stringify(payload) });
}
async function state(app) {
  const response = await fetch(app.url + 'snapshot',{headers:auth});
  return response.ok ? response.json() : {};
}
const waitForPairing = (app) => until(async () => (await state(app)).pairing?.phase === 'listening', 'pairing listener not ready');

const count = Number(process.argv[2] ?? 4);
const devices = [];
const command = (app,body)=>post(app,'group',body,'X-CrossScreen-Group');
const native = async (index,path,body) => {
  const headers={...auth,'X-CrossScreen-Native':'1'};
  const binary=Buffer.isBuffer(body);
  if (body!==undefined) headers['Content-Type']=binary?'image/png':typeof body==='string'?'text/plain; charset=utf-8':'application/json';
  return fetch(devices[index].url+path,{method:body===undefined?'GET':'POST',headers,body:binary||typeof body==='string'?body:JSON.stringify(body)});
};
async function waitGroup(size) {
  for (const [index,app] of devices.entries()) if (app) {
    let online, direct, isolated;
    await until(async()=>{
      const {group}=await state(app);
      online=group?.devices.filter(d=>d.online).length;
      direct=group?.direct?.length;
      isolated=group?.isolated;
      return online===size;
    },()=>`membership mismatch: expected=${size} device=${index} online=${online} direct=${direct} isolated=${isolated}`);
  }
}
try {
  let host=await start('host');
  devices.push(host);
  for (const path of ['snapshot','desktop/status','events','settings','native-text-clipboard']) {
    assert.equal((await fetch(host.url+path)).status,403);
  }
  assert.equal((await fetch(host.url+'group',{method:'POST',headers:{'X-CrossScreen-Group':'1'}})).status,403);
  assert.equal((await post(host,'desktop/start',{role:'host'},'X-CrossScreen-Desktop')).status,204);
  await waitForPairing(host);
  for(let i=1;i<count;i++) {
    const guest=await start('guest'+i);
    devices.push(guest);
    assert.equal((await post(guest,'desktop/start',{role:'guest'},'X-CrossScreen-Desktop')).status,204);
    const details=i===1 ? await post(host,'pairing',{action:'details'},'X-CrossScreen-Pairing') : await command(host,{action:'invite'});
    assert.equal(details.status,202);
    const resp=await post(guest,'pairing',{...await details.json(),action:'join'},'X-CrossScreen-Pairing');
    assert.equal(resp.status,202);
    if(i===1) await until(async()=> (await state(host)).controller?.canHandoff,'first pair');
    else await waitGroup(i+1);
    console.log('connected',i+1);
  }
  const ids=await Promise.all(devices.map(async d=>(await state(d)).group.self));
  assert.equal(new Set(ids).size,count);
  if (count===8) assert.ok((await command(host,{action:'invite'})).status>=400);
  // Put a whole two-monitor machine above the host. Any free-mode member can edit, stale plans are rejected.
  const roster=(await state(host)).group.devices;
  const rootDevice=roster.find(d=>d.id===ids[0]);
  const above=[rootDevice.origin[0],rootDevice.origin[1]-1980];
  const placement={action:'place',to:ids[2],origin:above};
  const layoutRevision=(await state(host)).group.layoutRevision;
  assert.equal((await command(devices[1],{...placement,layoutRevision})).status,202);
  const moved=async device=>{
    const d=(await state(device)).group?.devices.find(p=>p.id===ids[2]);
    return d?.screens.length===2 && d.info?.builtin===0 && d.info?.mirrors[1]===2 && d.origin.every((n,i)=>n===above[i]);
  };
  await Promise.all(devices.map(device=>until(()=>moved(device),'vertical placement not synchronized')));
  assert.equal((await command(host,{...placement,layoutRevision,origin:[1,1]})).status,409);
  assert.equal((await command(devices[1],{...placement,origin:[1e6,1]})).status,400);
  assert.equal((await command(devices[1],{action:'remove',to:ids[2]})).status,400);
  const direct=async()=>Promise.all(devices.map(app=>until(async()=>(await state(app)).group?.direct?.length===count,'direct mesh incomplete')));
  await direct();
  // All members receive the same two events. Their arrival order can differ,
  // and one source already has the winning content in its local clipboard.
  for(let round=0;round<10;round++){
    const prefix='overlap-'+round+'-';
    const posted=await Promise.all([0,1].map(i=>native(i,'native-text-clipboard',prefix+i)));
    assert.ok(posted.every(r=>r.status===202));
    const winner=await until(async()=>{
      const heads=await Promise.all(devices.map(async d=>(await state(d)).clipboardHistory.entries[0]?.label));
      return heads[0]?.startsWith(prefix) && heads.every(v=>v===heads[0]) && heads[0];
    },'concurrent clipboard history diverged');
    for(let i=0;i<count;i++){
      const pending=await (await native(i,'native-text-clipboard')).text();
      if(winner===prefix+i)assert.equal(pending,'1\n','a delayed peer copy replaced local text');
      else assert.ok(pending.endsWith(winner),'peer did not retain the winning selection');
    }
  }
  console.log('PASS: 10 concurrent copy rounds converge across all recipients');
  const switchDisplay=async tag=>{
    const revision=(await state(host)).group.layoutRevision;
    await writeFile(devices[1].settings+'.point.display',tag);
    await until(async()=> (await state(host)).group.layoutRevision>revision,'monitor change did not invalidate layout revision');
    assert.equal((await command(host,{...placement,layoutRevision:revision})).status,409);
  };
  const at=async x=>{
    const member=(await state(host)).group?.devices.find(p=>p.id===ids[2]);
    return member?.origin[0]===x && member.origin[1]===above[1];
  };
  const shift=async x=>{
    assert.equal((await command(host,{...placement,origin:[x,above[1]]})).status,202);
    await until(()=>at(x),'group edit not applied');
  };
  await switchDisplay('b');
  await shift(123);
  await switchDisplay('a');
  await until(()=>moved(host),'same-resolution monitor A failed to restore');
  assert.ok(!(await state(host)).group.devices.some(d=>d.displayId));
  console.log('PASS: same-resolution display change restores A and rejects stale edits');
  if(count>=4){
    const disconnect=async()=>{
      await devices[3].stop();
      devices[3]=null;
      await waitGroup(count-1);
    };
    const reconnect=async()=>{
      devices[3]=await start('guest3');
      await waitGroup(count);
      await direct();
      await until(()=>moved(host),'subset edit replaced complete group layout');
    };
    await disconnect();
    await shift(246);
    await reconnect();
    await disconnect();
    assert.ok(await moved(host),'short disconnect shifted remaining devices immediately');
    await until(()=>at(246),'saved subset layout not restored');
    await reconnect();
    console.log('PASS: loss grace period and independent subset placement across reconnect');
  }
  const checkFocus=(i,to)=>until(async()=>(await state(devices[i])).group?.focus===ids[to],'focus '+i+' -> '+to);
  const origin=devices[1], settingsUrl=new URL('settings',origin.url);
  const settings=async()=> (await fetch(settingsUrl,{headers:{...auth,'X-CrossScreen-Settings':'1',Origin:settingsUrl.origin}})).json();
  const scoped=(await settings()).jumpKeys;
  const locator=app=>readFile(app.settings+'.point.locator','utf8').catch(()=>'');
  assert.equal(await locator(origin),'cursor-locator 1');
  for(const [key,value,expected] of [
    ['cursorLocator',false,'0'],['cursorLocator',true,'1'],['petSkin','ragdoll','1 ragdoll'],
    ['petVisible',false,'1 ring'],['petVisible',true,'1 ragdoll'],
  ]){
    assert.ok((await post(origin,'settings',{key,value},'X-CrossScreen-Settings')).ok);
    await until(async()=>await locator(origin)==='cursor-locator '+expected,'group locator did not update');
    assert.equal(await locator(host),'cursor-locator 1');
  }
  assert.ok(scoped.scope);
  assert.equal((await settings()).deviceShortcuts,undefined);
  const bind=(id,chord)=>post(origin,'settings',{key:'jumpKeys',value:{scope:scoped.scope,id,chord}},'X-CrossScreen-Settings');
  const key={mask:5,key:13};
  assert.equal((await bind(ids[2],key)).status,202);
  assert.equal((await bind(ids[0],key)).status,400);
  assert.equal((await bind(ids[0],{mask:7,key:30})).status,400);
  const fields=async()=>readFile(origin.settings+'.point.bindings','utf8').catch(()=>'');
  await until(async()=>/^jump-keys 1 1293 [0-9]+$/.test(await fields()),'binding not delivered');
  const handle=(await fields()).split(' ').at(-1);
  async function lockedTarget(mode) {
    const prior=(await state(origin)).handoffCheck?.at;
    await writeFile(devices[2].settings+'.point.gate','locked');
    assert.equal((await command(origin,{action:'jump',to:ids[2]})).status,202);
    await until(async()=>{
      const item=(await state(origin)).handoffCheck;
      return item?.reason==='peer-locked' && item.at!==prior;
    },mode+' did not return the lock reason');
    await checkFocus(1,1);
    await writeFile(devices[2].settings+'.point.gate','unlocked');
    console.log('PASS: '+mode+' declined a locked target, sender kept control');
  }
  await lockedTarget('free');
  await writeFile(origin.settings+'.point.jump',handle);
  await checkFocus(1,2);
  assert.equal(await locator(origin),'cursor-locator 1 ragdoll','temporary focus loss changed local preference');
  assert.equal(await locator(devices[2]),'cursor-locator 1','sender overwrote receiver preference');
  await command(origin,{action:'jump',to:ids[1]});
  await checkFocus(1,1);
  assert.equal((await bind(ids[2],null)).status,202);
  await until(async()=>await fields()==='jump-keys 0','removed shortcut still active');
  await writeFile(origin.settings+'.point.jump',handle);
  await delay(250);
  await checkFocus(1,1);
  console.log('PASS: named jump targets a verified device, rejects duplicates and ignores stale triggers');
  if(count===8){
    let routes=0;
    for(let source=0;source<count;source++)for(let destination=0;destination<count;destination++){
      if(source===destination)continue;
      const origin=devices[source],target=devices[destination];
      assert.equal((await command(origin,{action:'jump',to:ids[destination]})).status,202);
      await checkFocus(source,destination);
      await until(async()=> (await state(target)).group?.source===ids[source],'destination did not acknowledge sender');
      await command(origin,{action:'jump',to:ids[source]});
      await checkFocus(source,source);
      await until(async()=> (await state(target)).group?.source===ids[destination],'destination retained previous sender');
      routes++;
    }
    assert.equal(routes,56);
    console.log('PASS: all 56 directed handoffs and returns over eight real loopback TLS peers');
  }
  const desk=async value=>{
    assert.ok((await post(devices[2],'settings',{key:'deskName',value},'X-CrossScreen-Settings')).ok);
    await until(async()=> (await state(host)).group.devices.find(d=>d.id===ids[2]).desk===value,'desk not synchronized');
  };
  const prior=join(root,'prior-desk.txt');
  await writeFile(prior,'only available on the same desk');
  assert.equal((await native(0,'copy-file-clipboard',{paths:[prior]})).status,202);
  const advertised=async index=>(await (await native(index,'native-file-clipboard')).json()).file;
  const offer=await until(()=>advertised(2),'initial same-desk file');
  await until(()=>advertised(1),'second same-desk recipient');
  await desk('另一房间');
  assert.equal(await advertised(2),null);
  assert.ok((await native(2,'paste-attachment-clipboard',{id:offer.id})).status>=400);
  assert.ok((await post(devices[2],'clipboard-history',{id:offer.id},'X-CrossScreen-History')).status>=400);
  assert.equal((await advertised(1)).name,'prior-desk.txt');
  console.log('PASS: moving desks withdraws unrequested offers and blocks history fetch without affecting other peers');
  assert.equal((await native(0,'native-text-clipboard','desk-only')).status,202);
  await until(async()=> (await (await native(1,'native-text-clipboard')).text()).endsWith('desk-only'),'same desk clipboard');
  assert.ok(!(await (await native(2,'native-text-clipboard')).text()).includes('desk-only'));
  assert.equal((await command(host,{action:'target',to:ids[2]})).status,202);
  assert.equal((await native(0,'native-text-clipboard','explicit')).status,202);
  await until(async()=> (await (await native(2,'native-text-clipboard')).text()).endsWith('explicit'),'explicit cross-desk copy');
  const png=createCanvas(3,2).toBuffer('image/png');
  const pendingImage=async index=>(await (await native(index,'native-image-clipboard')).text()).split('\n')[1];
  assert.equal((await command(host,{action:'target',to:ids[2]})).status,202);
  assert.equal((await native(0,'native-image-clipboard',png)).status,202);
  const imageId=await until(()=>pendingImage(2),'explicit cross-desk image');
  assert.deepEqual(Buffer.from(await (await native(2,'clipboard-image-body/'+imageId)).arrayBuffer()),png);
  assert.ok(!(await (await native(2,'native-text-clipboard')).text()).includes('explicit'));
  assert.ok(!await pendingImage(1));
  const scopedFile=join(root,'only-here.txt');
  await writeFile(scopedFile,'test');
  assert.equal((await command(host,{action:'target',to:ids[2]})).status,202);
  assert.equal((await native(0,'copy-file-clipboard',{paths:[scopedFile]})).status,202);
  await until(async()=> (await (await native(2,'native-file-clipboard')).json()).file?.name==='only-here.txt','explicit cross-desk file');
  assert.equal((await (await native(1,'native-file-clipboard')).json()).file,null);
  assert.ok(!await pendingImage(2));
  assert.equal((await native(2,'clipboard-image-body/'+imageId)).status,404);
  console.log('PASS: clipboard limited to this desk, cross-desk copy by explicit selection');
  await writeFile(host.settings+'.point','a');
  await delay(350);
  await checkFocus(0,0);
  await desk('');
  assert.equal((await advertised(2)).name,'only-here.txt');
  await writeFile(host.settings+'.point','ab');
  await checkFocus(0,2);
  assert.match(await readFile(devices[2].settings+'.point.spans','utf8'),/^layout-spans down 0 1920 0 0 1920 1080 0 1920$/);
  await command(host,{action:'jump',to:ids[0]});
  await checkFocus(0,0);
  await delay(200);
  console.log('PASS: cross-room edge blocked, secondary display crosses to correct landing screen via Rust');
  const access=(from,to,rule)=>post(devices[from],'access',{id:ids[to],rule},'X-CrossScreen-Settings');
  assert.equal((await access(2,1,4)).status,202);
  await until(async()=> (await command(devices[1],{action:'jump',to:ids[2]})).status===503,'remote input access did not narrow');
  await command(devices[1],{action:'target',to:ids[2]});
  await native(1,'native-text-clipboard','do-not-share');
  await delay(150);
  assert.ok(!(await (await native(2,'native-text-clipboard')).text()).includes('do-not-share'));
  assert.equal((await access(2,1,7)).status,202);
  const privacy=(index,mode)=>post(devices[index],'clipboard-history',{action:'mode',mode},'X-CrossScreen-History');
  assert.ok((await privacy(1,'private-once')).ok);
  assert.equal((await native(1,'native-text-clipboard','keep-local')).status,202);
  assert.equal((await native(1,'native-text-clipboard','share-again')).status,202);
  await until(async()=> (await (await native(0,'native-text-clipboard')).text()).endsWith('share-again'),'private copy did not reset');
  assert.ok((await privacy(2,'paused')).ok);
  await command(host,{action:'target',to:ids[2]});
  await native(0,'native-text-clipboard','blocked-while-paused');
  await delay(120);
  assert.ok((await privacy(2,'shared')).ok);
  await delay(120);
  for(const d of devices){
    const history=(await state(d)).clipboardHistory.entries;
    assert.ok(!history.some(e=>e.label==='keep-local'));
    if(d!==host)assert.ok(!history.some(e=>e.label==='blocked-while-paused'));
  }
  console.log('PASS: device permissions checked locally and across a direct link');
  if(count>=4){
    await Promise.all([command(host,{action:'jump',to:ids[1]}),command(devices[2],{action:'jump',to:ids[3]})]);
    await Promise.all([checkFocus(0,1),checkFocus(2,3)]);
    const checkPets=expected=>until(async()=>{
      const actual=await Promise.all(expected.map(async(_,i)=>{
        const frame=await native(i,'native-pet-frame?0');
        await frame.arrayBuffer();
        return frame.status;
      }));
      return actual.every((status,i)=>status===expected[i]);
    },'peer pet visibility did not converge');
    await checkPets([204,200,204,200]);
    await command(host,{action:'jump',to:ids[3]});
    await checkFocus(0,0);
    await delay(150);
    await checkFocus(2,3);
    await checkPets([200,204,204,200]);
    console.log('PASS: independent pets during two crossings, one return and a rejected takeover');
    await command(host,{action:'jump',to:ids[1]});
    await checkFocus(0,1);
    assert.equal((await post(host,'input-control',{action:'recover'},'X-CrossScreen-Diagnostics')).status,202);
    await until(async()=>(await state(host)).recovery?.peer==='clear','paired control recovery acknowledgement');
    await Promise.all([checkFocus(0,0),checkFocus(2,3)]);
    assert.equal((await state(devices[2])).recovery,undefined);
    console.log('PASS: input recovery is scoped to one pair and leaves independent control active');
    await command(devices[2],{action:'jump',to:ids[2]});
    await checkFocus(2,2);
    console.log('PASS: two concurrent sources, occupied target rejects competitor');
  }
  const consensus=async excluded=>until(async()=>{
    const states=await Promise.all(devices.filter(Boolean).map(state));
    const elected=states.map(s=>s.group?.coordinator);
    return elected[0] && elected[0]!==excluded && elected.every(v=>v===elected[0]) && elected[0];
  },'coordinator did not converge');
  if(count>=4){
    const elected=await consensus();
    const i=ids.indexOf(elected);
    if(i>0){
      await devices[i].stop();
      devices[i]=null;
      await waitGroup(count-1);
      const next=await consensus(elected);
      devices[i]=await start('guest'+i);
      await waitGroup(count);
      await direct();
      assert.equal(await consensus(),next);
      console.log('PASS: elected peer loss, successor retained after rejoin');
    }
  }
  const protectedPair=await readFile(host.settings+'.pair-host.json');
  const partitionPath=join(root,'partition.bin'), inbox=join(root,'partition-inbox');
  await mkdir(inbox);
  const bytes=Buffer.alloc(32*1024*1024,0x52);
  await writeFile(partitionPath,bytes);
  await native(1,'copy-file-clipboard',{paths:[partitionPath]});
  const manifest=await until(async()=>(await (await native(2,'native-file-clipboard')).json()).file,'partition manifest');
  const receiving=native(2,'paste-file-clipboard',{id:manifest.id,directory:inbox});
  await until(async()=> (await state(devices[2])).transfer?.state==='receiving','transfer did not start');
  await host.stop();
  assert.equal((await receiving).status,202);
  assert.ok((await readFile(join(inbox,'partition.bin'))).equals(bytes));
  console.log('PASS: file delivery across host shutdown');
  await until(async()=> (await state(devices[1])).group?.isolated,'partition did not retain peers');
  await command(devices[1],{action:'jump',to:ids[2]});
  await checkFocus(1,2);
  await command(devices[1],{action:'jump',to:ids[1]});
  await checkFocus(1,1);
  assert.equal((await native(1,'native-text-clipboard','partition')).status,202);
  await until(async()=> (await (await native(2,'native-text-clipboard')).text()).endsWith('partition'),'partition text');
  console.log('PASS: control and clipboard with administrator offline');
  const peer=devices[2];
  const oldGrant=(await state(peer)).group.authorizedUntil;
  assert.ok(oldGrant>Date.now()+60000*60*12);
  assert.equal((await access(2,1,0)).status,409);
  assert.equal((await command(peer,placement)).status,503);
  assert.equal((await command(peer,{action:'remove',to:ids[1]})).status,503);
  assert.equal((await command(peer,{action:'fixed'})).status,503);
  assert.equal((await (await native(2,'settings')).json()).meshCache,undefined);
  await devices[2].stop();
  devices[2]=await start('guest2');
  await until(async()=>{
    const g=(await state(devices[2])).group;
    return g?.isolated && g.direct?.includes(ids[1]) && g.authorizedUntil===oldGrant;
  },'offline authenticated restart failed');
  await command(devices[2],{action:'jump',to:ids[1]});
  await checkFocus(2,1);
  console.log('PASS: signed offline restart, no renewal or membership changes while isolated');
  const mergeInbox=join(root,'rejoin-inbox');
  await mkdir(mergeInbox);
  await command(devices[1],{action:'target',to:ids[2]});
  await native(1,'copy-file-clipboard',{paths:[partitionPath]});
  const second=await until(async()=> (await (await native(2,'native-file-clipboard')).json()).file,'isolated file not advertised');
  const merging=native(2,'paste-file-clipboard',{id:second.id,directory:mergeInbox});
  await until(async()=> (await state(devices[2])).transfer?.state==='receiving','offline transfer not started');
  devices[0]=host=await start('host');
  assert.equal((await merging).status,202);
  assert.ok((await readFile(join(mergeInbox,'partition.bin'))).equals(bytes));
  console.log('PASS: confirmed file survives same-epoch administrator rejoin');
  await waitGroup(count);
  await direct();
  await checkFocus(2,2);
  await until(()=>moved(host),'layout not restored on host restart');
  await switchDisplay('b');
  await until(()=>at(123),'monitor B not restored after restart');
  await switchDisplay('a');
  await until(()=>moved(host),'monitor A not restored after restart');
  console.log('PASS: vertical placement synchronized and restored');
  assert.ok(protectedPair.equals(await readFile(host.settings+'.pair-host.json')));
  assert.equal((await command(devices[2],{action:'handoff',to:ids[1]})).status,400);
  const privateSettings=await (await native(0,'settings')).json();
  assert.ok(!Object.hasOwn(privateSettings,'groupRegistry'));
  assert.equal((await fetch(host.url+'snapshot',{headers:{'X-CrossScreen-Session':randomUUID()}})).status,403);
  console.log('PASS: startup with existing trust and session authorization');
  const focus=async to=>until(async()=> (await state(host)).group?.focus===to,'focus was not acknowledged');
  for (const to of ids.slice(1)) {
    assert.equal((await command(host,{action:'jump',to})).status,202);
    await focus(to);
  }
  await command(host,{action:'jump',to:ids[0]});
  await focus(ids[0]);
  console.log('PASS: actual Rust focus handoff with simulated native adapters');
  const text='新内容\0<b>新内容</b>\0';
  assert.equal((await native(1,'native-text-clipboard',text)).status,202);
  for (const index of [0,2]) await until(async()=> (await (await native(index,'native-text-clipboard')).text()).endsWith(text),'text not shared');
  assert.equal((await command(devices[2],{action:'target',to:ids[1]})).status,202);
  assert.equal((await native(2,'native-text-clipboard','only-one')).status,202);
  await until(async()=> (await (await native(1,'native-text-clipboard')).text()).endsWith('only-one'),'target copy failed');
  assert.ok(!(await (await native(0,'native-text-clipboard')).text()).includes('only-one'));
  console.log('PASS: group rich text and scoped copy');
  const source=join(root,'sample.txt'), directory=join(root,'inbox');
  await mkdir(directory);
  await writeFile(source,'direct transfer');
  const beforeCopy=await Promise.all(devices.map(state));
  const checkPulls=async receivers=>{
    for(const [index,device] of devices.entries()) {
      const caches=(await readdir(device.temp)).filter(name=>name.startsWith('mouseroam-attachments-'));
      const jobs=(await Promise.all(caches.map(name=>readdir(join(device.temp,name))))).flat()
        .filter(name=>name.startsWith('job-') && !name.endsWith('.json'));
      assert.equal(jobs.length,Number(receivers.includes(index)),'unexpected local attachment count on peer '+index);
      const current=await state(device);
      assert.equal(current.activeTransfers?.length??0,0,'unexpected active transfer on peer '+index);
      const previous=new Set(beforeCopy[index].transferHistory?.map(item=>item.id));
      const changes=(current.transferHistory??[]).filter(item=>!previous.has(item.id));
      const expected=index===1?receivers.length:Number(receivers.includes(index));
      assert.equal(changes.length,expected,'unexpected number of transfers on peer '+index);
      assert.ok(changes.every(t=>t.state==='completed' && t.direction===(index===1?'outgoing':'incoming')));
    }
  };
  assert.equal((await native(1,'copy-file-clipboard',{paths:[source]})).status,202);
  const offers=await Promise.all(devices.map((_,index)=>index===1 ? null : until(async()=>{
    const file=(await (await native(index,'native-file-clipboard')).json()).file;
    return file?.name==='sample.txt' && file.id!==manifest.id && file;
  },'no manifest on peer '+index)));
  const pull=async index=>{
    const attachment=await native(index,'paste-attachment-clipboard',{id:offers[index].id});
    assert.equal(attachment.status,200);
    const path=await attachment.text();
    assert.equal(dirname(dirname(dirname(path))),devices[index].temp);
    assert.equal(await readFile(path,'utf8'),'direct transfer');
    assert.ok(!JSON.stringify(await state(devices[index])).includes(path));
    return path;
  };
  const offered=offers[2];
  await checkPulls([]);
  assert.equal((await command(devices[1],{action:'jump',to:ids[2]})).status,202);
  await checkFocus(1,2);
  await command(devices[1],{action:'jump',to:ids[1]});
  await checkFocus(1,1);
  await checkPulls([]);
  console.log('PASS: no attachment staged or transferred on copy, crossing or return');
  const attachmentPath=await pull(2);
  await checkPulls([2]);
  assert.ok((await native(0,'paste-attachment-clipboard',{id:offered.id})).status>=400,
    'a selection from one direct link must not authorize a different receiver');
  assert.equal(await pull(2),attachmentPath,'repeated paste must reuse the same local receipt');
  await checkPulls([2]);
  assert.notEqual(await pull(0),attachmentPath);
  await checkPulls([2,0]);
  console.log('PASS: descriptors only, one attachment per requesting peer and no transfer on repeated paste');
  const result=await native(2,'paste-file-clipboard',{id:offered.id,directory});
  assert.equal(result.status,202);
  assert.equal(await readFile(join(directory,'sample.txt'),'utf8'),'direct transfer');
  console.log('PASS: clipboard file between two guests on an independent TLS channel');
  const entry=(await state(devices[2])).clipboardHistory.entries.find(e=>e.label==='sample.txt');
  assert.ok(entry?.available);
  await mkdir(join(root,'restored'));
  await writeFile(source,'latest');
  assert.equal((await post(devices[2],'clipboard-history',{id:entry.id},'X-CrossScreen-History')).status,202);
  const file=(await (await native(2,'native-file-clipboard')).json()).file;
  assert.notEqual(file.id,offered.id);
  assert.equal((await native(2,'paste-file-clipboard',{id:file.id,directory:root+'/restored'})).status,202);
  assert.equal(await readFile(join(root,'restored','sample.txt'),'utf8'),'latest');
  console.log('PASS: historical file fetched from original guest');
  await command(host,{action:'handoff',to:ids[1]});
  await until(async()=> (await state(devices[1])).group.owner===ids[1],'handoff');
  assert.equal((await command(host,placement)).status,400);
  assert.equal((await access(2,1,4)).status,202);
  await until(async()=> (await command(devices[1],{action:'jump',to:ids[2]})).status===503,'fixed control ignored device policy');
  assert.equal((await access(2,1,7)).status,202);
  await lockedTarget('fixed');
  await until(async()=> (await command(devices[1],{action:'jump',to:ids[2]})).status===202,'fixed permissions not restored');
  await focus(ids[2]);
  await devices[2].stop();
  devices[2]=null;
  await waitGroup(count-1);
  await focus(ids[1]);
  devices[2]=await start('guest2');
  await waitGroup(count);
  await focus(ids[1]);
  await command(devices[1],{action:'handoff',to:ids[0]});
  await until(async()=> (await state(host)).group.owner===ids[0],'handoff back');
  if(count>=4){
    assert.equal((await command(host,{action:'free'})).status,202);
    await until(async()=> (await state(devices[2])).group?.authorizedUntil>Date.now(),'free-mode grant not issued');
    const untrusted=await readFile(devices[2].settings+'.pair-guest.json');
    await devices[2].stop();
    devices[2]=null;
    await waitGroup(count-1);
    assert.equal((await command(host,{action:'remove',to:ids[2]})).status,202);
    await host.stop();
    devices[0]=host=await start('host');
    await waitGroup(count-1);
    const removed=await start('guest2');
    await until(async()=> (await state(removed)).trust?.phase==='revoked','offline removal not enforced on reconnect');
    assert.deepEqual(await readFile(removed.settings+'.pair-guest.json'),untrusted);
    await removed.stop();
    console.log('PASS: persisted revocation after administrator restart overrides an unexpired grant');
  }else{
    assert.equal((await command(host,{action:'remove',to:ids[2]})).status,202);
    devices[2]=null;
  }
  await waitGroup(count-1);
  await until(async()=> (await state(host)).group.devices.length===count-1,'removed member still registered');
  console.log('PASS: delegated controller, disconnection, focus recovery, rejoin and removal');
} finally { for (const child of processes) child.stdin.end(); }
