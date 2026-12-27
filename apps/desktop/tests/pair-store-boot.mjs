// SPDX-License-Identifier: MPL-2.0
// Run only in an isolated macOS build. Compile the simulated Keychain,
// then exercise the real host, worker and relay over inherited pipes.
import { strict as assert } from 'node:assert';
import { execFileSync, spawn } from 'node:child_process';
import { randomInt, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { copyFile, lstat, mkdir, mkdtemp, readFile, readdir, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { makeIdentity } from '../pairing.mjs';
import { discoveryFingerprint } from '../discovery.mjs';

assert.equal(process.platform, 'darwin');
const src = fileURLToPath(new URL('../', import.meta.url));
const root = await mkdtemp('/private/tmp/mouseroam-review-pairboot-');
const app = join(root,'apps/desktop'), relay = join(root,'prototypes/dual-device-native/relay');
const helper = join(app,'target/macos');
await mkdir(helper,{recursive:true});
await mkdir(relay,{recursive:true});
for (const path of await readdir(src)) if (path.endsWith('.mjs')) await copyFile(join(src,path),join(app,path));
for (const path of ['ui','node_modules']) await symlink(join(src,path),join(app,path));
await copyFile(join(src,'../../prototypes/dual-device-native/relay/peer.mjs'),join(relay,'peer.mjs'));
await copyFile(join(src,'native/macos/PairStore.swift'),join(helper,'main.swift'));
await copyFile(join(src,'tests/pair-store-macos.swift'),join(helper,'fixture.swift'));
const env = {HOME:root,TMPDIR:root+'/',PATH:process.env.PATH,SWIFT_MODULECACHE_PATH:join(root,'ModuleCache')};
execFileSync('xcrun',['swiftc','-D','PAIR_STORE_TESTS','main.swift','fixture.swift','-o','fake'],{cwd:helper,env});
assert.doesNotMatch(execFileSync('nm',['-u',join(helper,'fake')]).toString(), /SecItemCopyMatching|SecItemUpdate|SecItemAdd|SecItemDelete|SecKeychain/);
const adapter = join(root,'adapter');
await writeFile(adapter,'#!'+process.execPath+'\nconsole.log("ready");process.stdin.resume();\n',{mode:0o700});
const pair = await makeIdentity();
const payload = Buffer.from(JSON.stringify(pair)).toString('base64');
const sealed = execFileSync(join(helper,'fake'),['--serve'],{input:'seal '+payload+'\n',env}).toString().trim();
assert.ok(sealed.startsWith('ok '));
const record = JSON.stringify({sealedV1:sealed.slice(3)});
const settings = join(root,'profile.json'), file=settings+'.pair-host.json';
await writeFile(file,record,{mode:0o600});
await writeFile(settings+'.launch.json',JSON.stringify({role:'host',address:'127.0.0.1'}));

async function until(check,limit=5000) {
  for (const end=Date.now()+limit;Date.now()<end;) {
    if (await check()) return;
    await delay(50);
  }
  assert.fail('Isolated startup state not reached');
}
async function run(mode,login=false,ms=0) {
  const session=randomUUID();
  const wrapper=join(helper,'MouseRoam');
  const count=join(root,session+'.starts');
  await writeFile(wrapper,'#!/bin/sh\necho start >> '+count+'\n'+(mode==='exit'?'exit 1\n':
    'export MOUSEROAM_TEST_PAIR_CASE='+mode+' MOUSEROAM_TEST_PAIR_DELAY_MS='+ms+'\nexec '+helper+'/fake "$@"\n'),{mode:0o700});
  const server=createServer();
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  const port=String(server.address().port);
  await new Promise(resolve=>server.close(resolve));
  const child=spawn(process.execPath,[join(app,'desktop-host.mjs'),'0',...(login?['--login-item']:[])],{
    env:{...env,CROSSSCREEN_APP_SESSION:session,CROSSSCREEN_DESKTOP_LOOPBACK:'1',CROSSSCREEN_PROTECT_PAIR:'1',
      CROSSSCREEN_SETTINGS_FILE:settings,CROSSSCREEN_SESSION_BIN:join(src,'target/debug/crossscreen-session'),
      CROSSSCREEN_DESKTOP_ADAPTER:adapter,CROSSSCREEN_DESKTOP_SHARED_PORT:port},cwd:app});
  const end=once(child,'close');
  let output='',errors='';
  child.stdout.on('data',data=>{output+=data;});
  child.stderr.on('data',data=>{errors+=data;});
  const events=()=>output.trim().split('\n').slice(1);
  const state=async path=>(await fetch(output.split('\n')[0]+path,{headers:{'X-CrossScreen-Session':session}})).json();
  try {
    await until(()=>/^http:\/\/127\.0\.0\.1:\d+\/\n/.test(output));
    if (login) {
      await until(async()=>!(await state('desktop/status')).launching);
      assert.equal((await state('desktop/status')).ready,false);
      assert.deepEqual(events(),[]);
      child.stdin.write('show\n');
    }
    if (ms) {
      await until(()=>events().includes('keychain-wait'));
      await delay(ms-1000);
      assert.equal((await state('desktop/status')).launching,true);
      assert.deepEqual(events(),['keychain-wait']);
    }
    if (mode==='deny' || mode==='exit') {
      await until(()=>events().includes('keychain-denied'));
      await delay(350);
      assert.deepEqual(events(),mode==='exit'?['keychain-denied']:['keychain-wait','keychain-denied']);
    } else {
      await until(async()=>(await state('desktop/status')).ready);
      await until(()=>errors.includes('已监听'));
      assert.equal((await state('snapshot')).trust?.phase,'trusted');
      assert.deepEqual(events(),mode==='prompt'?['keychain-wait','keychain-ready']:[]);
    }
    assert.equal((await readFile(count,'utf8')).trim(),'start');
    assert.ok((await readFile(file,'utf8'))===record);
    for (const secret of [payload,record,pair.token,pair.key,session]) assert.ok(!(output+errors).includes(secret));
  } finally {
    child.stdin.end();
    const timer=setTimeout(()=>child.kill('SIGKILL'),6000);
    const [code]=await end;
    clearTimeout(timer);
    assert.equal(code,0);
  }
  console.log('PASS',mode,login?'login then show':'foreground',ms+'ms');
}
await run('deny');
await run('exit',true);
await run('prompt',true);
await run('allow');
await run('prompt',false,32000);
// A second run through the same synthetic helper exercises writing the
// initial encrypted pair, confirming it, and reopening both sides silently.
await writeFile(join(helper,'MouseRoam'),'#!/bin/sh\nexec '+helper+'/fake "$@"\n',{mode:0o700});
const dual = spawn(process.execPath,[join(src,'tests/desktop-host-smoke.mjs')],{
  cwd:src,stdio:['ignore','inherit','inherit'],
  env:{...env,CROSSSCREEN_TEST_LAUNCHER:join(app,'desktop-host.mjs'),CROSSSCREEN_PROTECT_PAIR:'1',
    CROSSSCREEN_SESSION_BIN:join(src,'target/debug/crossscreen-session')}});
const [exitCode]=await once(dual,'close');
assert.equal(exitCode,0);

// Exercise both sides of the actual pairing handshake. A guest saves a
// pending record before commit, while a host goes straight to commit.
const displayAdapter=join(root,'display-adapter');
await writeFile(displayAdapter,'#!'+process.execPath+'\n'+
  "console.error('[native-display] {\"screens\":[[0,0,1920,1080]],\"builtin\":0}');\n"+
  "console.log('ready');process.stdin.resume();\n",{mode:0o700});
async function reservePort() {
  for (let i=0; i<30; i++) {
    const port=randomInt(20000,30000);
    const servers=[port,port+1].map(value=>createServer().listen(value,'127.0.0.1'));
    const results=await Promise.allSettled(servers.map(server=>once(server,'listening')));
    await Promise.all(servers.filter(server=>server.listening).map(server=>new Promise(resolve=>server.close(resolve))));
    if (results.every(r=>r.status==='fulfilled')) return port;
  }
  assert.fail('No loopback ports available');
}

async function recover(lost) {
  const port=await reservePort();
  const missing=join(root,'missing-'+lost);
  await mkdir(missing);
  // Keep only the test Keychain alive across actual app restarts. The
  // private Unix pipe lives beneath mkdtemp's 0700 root. A fresh helper
  // marks its first add with an empty file and retains the key in memory.
  await copyFile(join(helper,'fake'),join(missing,'fake'));
  const pipe=join(missing,'fixture.sock');
  await writeFile(join(missing,'bridge'),'#!'+process.execPath+'\n'+
    'const pipe=require("node:net").connect('+JSON.stringify(pipe)+');\n'+
    'process.stdin.pipe(pipe).pipe(process.stdout);\n',{mode:0o700});
  await writeFile(join(helper,'MouseRoam'),'#!/bin/sh\nif [ "$HOME" = "'+missing+'" ]; then\n'+
    '  exec "'+missing+'/bridge"\nfi\nexec "'+helper+'/fake" "$@"\n',{mode:0o700});
  const hostId=discoveryFingerprint(pair.cert);
  const values={petVisible:false,edgePolicy:2,fileClipboardSend:false,
    hostPlacement:{edge:'right',offset:0},layoutProfiles:[{id:hostId,edge:'left',offset:10}]};
  const existing=new Map(), stops=[];
  async function preserve(path,data) {
    await writeFile(path,data,{flag:'wx',mode:0o600});
    existing.set(path,data);
  }
  const multi=lost==='host';
  async function seed(role) {
    const path=join(root,lost+'-lost-'+role+'.json');
    const pairPath=path+'.pair-'+role+'.json';
    const address=role==='host'?'127.0.0.1':'auto';
    await preserve(path+'.launch.json',JSON.stringify({role,address}));
    await preserve(path+'.revoked-'+discoveryFingerprint((await makeIdentity()).cert),'blocked');
    await writeFile(path,JSON.stringify({version:1,values}),{flag:'wx',mode:0o600});
    const guest={cert:pair.cert,token:pair.token,address:'127.0.0.1',port};
    const sealedGuest=execFileSync(join(helper,'fake'),['--serve'],{env,
      input:'seal '+Buffer.from(JSON.stringify(guest)).toString('base64')+'\n'}).toString().trim();
    assert.ok(sealedGuest.startsWith('ok '));
    const original=role==='host'?record:JSON.stringify({sealedV1:sealedGuest.slice(3)});
    await writeFile(pairPath,original,{flag:'wx',mode:0o600});
    // A plain, implicit default is sufficient. Also cover an existing
    // secondary space without granting recovery access to any of its files.
    if (multi) {
      const id=randomUUID(), other=path+'.space-'+id;
      await preserve(path+'.workspaces.json',JSON.stringify({version:1,locked:true,active:'default',
        items:[{id:'default',name:'Default'},{id,name:'Other'}]}));
      await preserve(other,JSON.stringify({version:1,values:{petVisible:true}}));
      await preserve(other+'.pair-'+role+'.json',original);
      await preserve(other+'.revoked-'+hostId,'blocked');
    }
    return {role,path,pairPath,original};
  }
  async function start(profile,restart=false) {
    const {role,path,original}=profile;
    const login=restart || lost===role, session=randomUUID();
    const child=spawn(process.execPath,[join(app,'desktop-host.mjs'),'0',...(login?['--login-item']:[])],{
      env:{...env,HOME:lost===role?missing:root,CROSSSCREEN_APP_SESSION:session,CROSSSCREEN_DESKTOP_LOOPBACK:'1',
        CROSSSCREEN_PROTECT_PAIR:'1',CROSSSCREEN_SETTINGS_FILE:path,CROSSSCREEN_DESKTOP_ADAPTER:displayAdapter,
        CROSSSCREEN_SESSION_BIN:join(src,'target/debug/crossscreen-session'),CROSSSCREEN_DESKTOP_SHARED_PORT:String(port)},cwd:app});
    let output='',errors='';
    child.stdout.on('data',chunk=>{output+=chunk;});
    child.stderr.on('data',chunk=>{errors+=chunk;});
    const end=once(child,'close');
    stops.push(async()=>{
      child.stdin.end();
      const timer=setTimeout(()=>child.kill('SIGKILL'),6000);
      const [code]=await end;
      clearTimeout(timer);
      assert.equal(code,0);
      for (const secret of [original,pair.key,pair.token,session]) assert.ok(!(output+errors).includes(secret));
    });
    await until(()=>/^http:\/\/127\.0\.0\.1:\d+\/\n/.test(output));
    const url=output.split('\n')[0], headers={'X-CrossScreen-Session':session};
    const read=async route=>(await fetch(url+route,{headers,redirect:'error'})).json();
    const status=()=>read('desktop/status'), snapshot=()=>read('snapshot');
    await until(async()=>!(await status()).launching);
    const {workspace,ready}=await status();
    assert.equal(workspace.active,'default');
    assert.equal(workspace.items.length,multi?2:1);
    const post=(route,body,override={})=>fetch(url+route,{method:'POST',redirect:'error',headers:{
      ...headers,'X-MR-Generation':workspace.generation,Origin:new URL(url).origin,'Content-Type':'application/json',
      [route==='pairing'?'X-CrossScreen-Pairing':'X-CrossScreen-Trust']:'1',...override},body:JSON.stringify(body)});
    const reset=(body={confirmed:true},override)=>post('trust/recover',body,override);
    if (restart) {
      assert.equal(ready,true,'A confirmed pair must reconnect on login without a foreground request');
    } else if (login) {
      assert.equal(ready,false);
      assert.equal((await reset()).status,403);
      child.stdin.write('show\n');
      await until(async()=>(await status()).ready);
    }
    return {...profile,post,reset,snapshot,status};
  }
  const keychain=spawn(join(missing,'fake'),['--serve'],{env:{...env,MOUSEROAM_TEST_PAIR_CASE:'fresh'}});
  const end=once(keychain,'close');
  let active;
  const bridge=createServer(socket=>{
    assert.ok(!active);
    active=socket;
    socket.pipe(keychain.stdin,{end:false});
    keychain.stdout.pipe(socket);
    socket.once('close',()=>{
      keychain.stdout.unpipe(socket);
      active=undefined;
    });
  });
  const quit=async()=>Promise.all(stops.splice(0).map(stop=>stop()));
  try {
    bridge.listen(pipe);
    await once(bridge,'listening');
    const hostProfile=await seed('host'), guestProfile=await seed('guest');
    const host=await start(hostProfile), guest=await start(guestProfile);
    const [invalid,peer]=lost==='guest'?[guest,host]:[host,guest];
    const unchanged=async()=>{
      for (const device of [invalid,peer]) assert.ok(await readFile(device.pairPath,'utf8')===device.original);
      assert.ok(!(await readdir(missing)).includes('created'));
      assert.ok(!(await readdir(root)).some(name=>join(root,name).startsWith(invalid.pairPath+'.unreadable-')));
    };
    const before=await invalid.snapshot();
    assert.equal(before.trust.phase,'unavailable');
    assert.equal(before.trust.recoverable,true);
    assert.notEqual(before.pairing?.phase,'listening');
    assert.equal((await peer.snapshot()).trust.phase,'trusted');
    assert.ok(!(await peer.reset()).ok);
    assert.equal((await invalid.reset({confirmed:false})).status,400);
    assert.equal((await invalid.reset({confirmed:true,space:'another'})).status,400);
    assert.equal((await invalid.reset(undefined,{Origin:'http://example.test'})).status,403);
    assert.equal((await invalid.reset(undefined,{'X-CrossScreen-Trust':'0'})).status,403);
    assert.equal((await invalid.reset(undefined,{'X-CrossScreen-Session':randomUUID()})).status,403);
    assert.equal((await invalid.reset(undefined,{'X-MR-Generation':''})).status,409);
    assert.equal((await invalid.reset(undefined,{'X-MR-Generation':randomUUID()})).status,409);
    assert.equal((await invalid.snapshot()).trust.phase,'unavailable');
    await unchanged();
    assert.equal((await invalid.reset()).status,202);
    assert.equal((await invalid.reset()).status,409);
    assert.equal((await invalid.snapshot()).trust.phase,null);
    assert.equal((await peer.snapshot()).trust.phase,'trusted');
    await unchanged();
    assert.equal((await peer.post('trust/revoke',{confirmed:true})).status,202);
    await until(async()=>(await host.snapshot()).pairing?.phase==='listening');
    const details=await (await host.post('pairing',{action:'details'})).json();
    assert.ok(/^\d{6}$/.test(details.code) && details.address==='127.0.0.1');
    const joinPeer=code=>guest.post('pairing',{action:'join',address:details.address,code});
    const wrong=String((Number(details.code)+1)%1000000).padStart(6,'0');
    await until(async()=>{
      // Guest revocation can still be draining the old relay.
      const response=await joinPeer(wrong);
      if (response.status===409) return false;
      assert.equal(response.status,400);
      assert.equal((await response.json()).reason,'invalid-code');
      return true;
    });
    await unchanged();
    assert.equal((await joinPeer(details.code)).status,202);
    async function verify(device) {
      await until(async()=>(await device.snapshot()).connection==='online',10000);
      assert.equal((await device.snapshot()).trust.phase,'trusted');
      await until(async()=>{
        const {edge,layout}=await device.snapshot();
        const localHost=device.role==='host';
        return layout?.phase==='ready' && edge===(localHost?'left':'right') && layout.offset===(localHost?10:-10);
      });
      const next=await readFile(device.pairPath,'utf8');
      assert.ok(next!==device.original);
      assert.deepEqual(Object.keys(JSON.parse(next)),['sealedV1']);
      assert.equal((await device.status()).workspace.active,'default');
      const saved=JSON.parse(await readFile(device.path,'utf8')).values;
      for (const [key,value] of Object.entries(values)) assert.deepEqual(saved[key],value);
    }
    await Promise.all([verify(host),verify(guest)]);
    await quit();
    await until(()=>!active);
    const committed=await Promise.all([host,guest].map(device=>readFile(device.pairPath)));
    const resumedHost=await start(hostProfile,true), resumedGuest=await start(guestProfile,true);
    await Promise.all([verify(resumedHost),verify(resumedGuest)]);
    for (const [i,device] of [resumedHost,resumedGuest].entries())
      assert.ok(committed[i].equals(await readFile(device.pairPath)));
    assert.ok((await readdir(missing)).includes('created'));
    const files=(await readdir(root)).map(name=>join(root,name));
    assert.ok(files.includes(peer.path+'.revoked-'+hostId));
    if (lost==='guest') assert.ok(!files.some(path=>path.endsWith('.workspaces.json')));
    const saved=files.filter(path=>path.startsWith(invalid.pairPath+'.unreadable-'));
    assert.equal(saved.length,1);
    assert.equal((await lstat(saved[0])).mode&0o077,0);
    assert.ok(await readFile(saved[0],'utf8')===invalid.original);
    for (const [path,data] of existing) assert.ok(await readFile(path,'utf8')===data);
    console.log('PASS',lost,'lost key: default re-pair, no premature writes, preserved layout/settings/revocations, silent restart');
  } finally {
    try { await quit(); }
    finally {
      active?.destroy();
      bridge.close();
      keychain.stdin.end();
      assert.equal((await end)[0],0);
    }
  }
}
await recover('guest');
await recover('host');
console.log('Retained isolated fixture:',root);
