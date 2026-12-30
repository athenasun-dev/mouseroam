// SPDX-License-Identifier: MPL-2.0
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { crc32, inflateSync } from 'node:zlib';
import { createCanvas, loadImage } from '@napi-rs/canvas';
import { createPetState, transferAppearance } from '../pet-state.mjs';
import { openPreferences } from '../preferences.mjs';
import { openStatusServer } from '../status-server.mjs';

test('consecutive pet frames are independently decodable within the native byte limit',async()=>{
  const pet=createPetState();
  pet.update({connection:'online',focus:'local'});
  try {
    for (let i=0; i<40; i++) {
      const frame=await pet.render(true,[i/40,0],false,'black',Date.now()+i*40);
      assert.ok(frame.length < 256*1024);
      const payload=[];
      let at=8;
      while (at<frame.length) {
        const size=frame.readUInt32BE(at);
        const end=at+8+size;
        assert.equal(frame.readUInt32BE(end),crc32(frame.subarray(at+4,end)));
        if (frame.toString('ascii',at+4,at+8)==='IDAT') payload.push(frame.subarray(at+8,end));
        at=end+4;
      }
      assert.equal(at,frame.length);
      assert.equal(inflateSync(Buffer.concat(payload)).length,240*(1+260*4));
    }
  } finally {pet.close();}
});

test('frame settings share only immutable visual fields until the next successful write',async()=>{
  const path=join(await mkdtemp(join(tmpdir(),'mroam-pet-')),'settings.json');
  const prefs=await openPreferences({path,defaults:{petVisible:true,petScale:100,unrelated:1},apply(){}});
  const initial=prefs.readPet();
  assert.ok(Object.isFrozen(initial));
  assert.equal(initial.unrelated,undefined);
  assert.equal(prefs.readPet(),initial);
  await assert.rejects(prefs.set('petScale',113));
  assert.equal(prefs.readPet(),initial);
  await prefs.set('petVisible',false);
  assert.equal(prefs.readPet().petVisible,false);
  assert.equal(initial.petVisible,true);
});

test('switching off cancels pending frames and a retired worker cannot disable its replacement',async t=>{
  const pet=createPetState();
  const show=petVisible=>pet.update({connection:'online',focus:'local',petVisible});
  const draw=()=>pet.render(true,[0,0]);
  try {
    show(true);
    assert.ok(await draw());
    t.mock.timers.enable({apis:['setTimeout']});
    const late=draw();
    show(false);
    assert.equal(await late,null);
    assert.equal(draw(),null);
    t.mock.timers.tick(29000);
    show(true);
    t.mock.timers.tick(2000);
    assert.ok(await draw());
    show(false);
    t.mock.timers.tick(30001);
    show(true);
    const png=await draw();
    const image=await loadImage(png);
    assert.deepEqual([image.width,image.height],[260,240]);
    assert.ok(await draw());
  } finally {pet.close();}
});

test('resting sprite wakes on input, focus, lift and incoming transfer without waiting for a timer',async()=>{
  const pet=createPetState();
  const local={connection:'online',focus:'local'};
  const now=Date.now();
  pet.update(local,now-1000);
  try {
    await pet.render(true,undefined,false,'black',now);
    const input=pet.rest(undefined,false,now);
    assert.ok(input);
    pet.input('button 0 1');
    assert.equal(await Promise.race([input,Promise.resolve('late')]),undefined);
    assert.equal(pet.rest(undefined,false,now),undefined);
    await pet.render(true,undefined,false,'black',now+500);
    const focus=pet.rest(undefined,false,now+1000);
    assert.ok(focus);
    pet.update({...local,focus:'peer'},now+1000);
    assert.equal(await Promise.race([focus,Promise.resolve('late')]),undefined);
    pet.update(local,now+1001);
    await pet.render(true,undefined,false,'black',now+1500);
    assert.equal(pet.rest(undefined,true,now+1800),undefined);
    await pet.render(true,undefined,false,'black',now+2000);
    const transfer=pet.rest(undefined,false,now+2500);
    assert.ok(transfer);
    pet.update({...local,transfer:{direction:'incoming',state:'receiving',id:'a',bytes:1,total:10}},now+2500);
    assert.equal(await Promise.race([transfer,Promise.resolve('late')]),undefined);
  } finally { pet.close(); }
});

test('receiving only, recovery keeps bytes, and completion requires a confirmed job', () => {
  const incoming = {direction:'incoming',state:'receiving',total:100,bytes:53};
  assert.deepEqual(transferAppearance(incoming,0,100),{mode:'transfer',ratio:.53});
  assert.equal(transferAppearance({...incoming,direction:'outgoing'},0,0),null);
  assert.deepEqual(transferAppearance({...incoming,recovering:true},0,5000),{mode:'paused',ratio:.53});
  assert.deepEqual(transferAppearance({...incoming,bytes:100},0,100),{mode:'saving',ratio:1});
  assert.deepEqual(transferAppearance({...incoming,state:'completed',bytes:100},500,1000),{mode:'done',ratio:1});
  assert.equal(transferAppearance({...incoming,state:'completed',bytes:100},500,2301),null);
  assert.deepEqual(transferAppearance({...incoming,state:'waiting',total:0},0,100),{mode:'preparing',ratio:0});
  assert.equal(transferAppearance({...incoming,state:'interrupted',reason:'cancelled'},0,100),null);
});

test('local native rendering tracks focus, keeps the incoming ring on offline recovery and exposes no input in snapshots', async () => {
  const server = await openStatusServer({platform:'mac',role:'host',edge:'right'});
  const url = new URL('native-pet-frame?0',server.url);
  const native = {headers:{'X-CrossScreen-Native':'1'}};
  const focus = state => server.observe('[desktop-session] ' + JSON.stringify({event:'focus',state}));
  const frame = async (query = '') => {
    const request = new URL(url);
    request.search += query;
    const response=await fetch(request,native);
    assert.equal(response.status,200);
    const png=Buffer.from(await response.arrayBuffer());
    assert.equal(png.subarray(0,8).toString('hex'),'89504e470d0a1a0a');
    return png;
  };
  try {
    assert.equal((await fetch(url)).status,403);
    focus('local');
    const idle=await frame();
    const lifted=await frame('&x=0&y=0&lift=1');
    assert.notDeepEqual(lifted,idle);
    const lowered=await frame('&x=0&y=0');
    assert.notDeepEqual(lowered,lifted);
    server.petInput('key 4 1');
    assert.notDeepEqual(await frame(),idle);
    const snapshot=await (await fetch(new URL('snapshot',server.url))).text();
    assert.doesNotMatch(snapshot,/key 4|pet-input/);
    focus('remote');
    assert.equal((await fetch(url,native)).status,204);
    server.publishTransfer({id:'fixture',direction:'incoming',state:'receiving',total:100,bytes:40,recovering:true});
    focus('offline');
    await frame();
    server.publishTransfer({id:'fixture',direction:'incoming',state:'completed',total:100,bytes:100});
    await frame();
  } finally { server.close(); }
});

test('only a live administrator hint painted beside Mo changes the face, never typing or paws', async t => {
  // The two workers receive identical clocks, gaze and input. Compare the
  // real PNGs so an ignored notice or a stuck expression cannot pass.
  let now = 0;
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  t.mock.method(performance,'now',()=>now);
  const advance = ms => { now += ms; t.mock.timers.tick(ms); };
  const settings = {petVisible:true};
  const open = () => openStatusServer({platform:'windows',role:'host',edge:'left',preferences:{read:()=>settings}});
  const a = await open(), b = await open();
  t.after(()=>{a.close(); b.close();});
  const headers = {'X-CrossScreen-Native':'1'};
  const focus = state => {
    for (const hub of [a,b]) hub.observe('[desktop-session] '+JSON.stringify({event:'focus',state}));
  };
  const snapshot = async () => (await fetch(a.url+'snapshot')).json();
  const warn = async (reason='elevated-input') => {
    a.observe('[handoff-check] '+reason);
    return (await snapshot()).handoffCheck.at;
  };
  const paint = async (at,hint,expected=202) => {
    const result = await fetch(a.url+'native-input-hint',{method:'POST',
      headers:{...headers,'Content-Type':'application/json'},body:JSON.stringify({at,hint})});
    assert.equal(result.status,expected);
  };
  async function pixels(hub,query) {
    const response = await fetch(hub.url+'native-pet-frame?'+query,{headers});
    assert.equal(response.status,200);
    const image = await loadImage(Buffer.from(await response.arrayBuffer()));
    const ctx = createCanvas(image.width,image.height).getContext('2d');
    ctx.drawImage(image,0,0);
    return Buffer.from(ctx.getImageData(0,0,image.width,image.height).data);
  }
  async function compare(changed=false,query='1') {
    const [shown,ordinary] = await Promise.all([pixels(a,query),pixels(b,query)]);
    const label = settings.petSkin+' '+now+' '+query;
    assert.equal(shown.equals(ordinary),!changed,label);
    if (changed) assert.ok(shown.subarray(105*260*4).equals(ordinary.subarray(105*260*4)),label+' paws and keyboard');
  }
  focus('local');
  for (const skin of ['black','orangeWhite','shorthair','siamese','oddWhite','tuxedo','ragdoll','bengal','lihua']) {
    settings.petSkin=skin;
    const at=await warn();
    await compare();
    await paint(at,'pet');
    advance(200);
    await compare(true);
    assert.equal((await snapshot()).typing,false);
    advance(400);
    await compare(true);
    advance(550);
    await compare();
    advance(2400);
  }
  const held=await warn('edge-key-held elevated');
  for (const hint of ['missed','busy','covered','pointer']) {
    await paint(held,hint);
    advance(180);
    await compare();
  }
  await paint(held,'pet');
  advance(250);
  await compare(true);
  await compare(false,'0');
  await compare(false,'1&x=0&y=0&lift=1');
  await paint(held,'pointer');
  await compare();
  await paint(held,'pet');
  advance(200);
  await compare();
  const repeat=await warn();
  await paint(repeat,'pet');
  advance(200);
  await compare();
  advance(3500);
  await paint(repeat,'pointer',409);
  await compare();
  const blocked=await warn();
  await paint(blocked,'pet');
  advance(300);
  await compare(true);
  a.observe('[handoff-check] input-resumed');
  await compare();
  for (const reason of ['input-denied','pointer-placement']) {
    advance(13000);
    await paint(await warn(reason),'pet');
    advance(300);
    await compare();
  }
  advance(4000);
  await paint(await warn(),'pet');
  advance(250);
  for (const hub of [a,b]) hub.petInput('key 4 1');
  await compare(true);
  for (const hub of [a,b]) hub.petInput('key 4 0');
  focus('remote');
  focus('local');
  advance(600);
  await compare();
});

test('incoming progress and results stay visible without the pet when control leaves', async (t) => {
  const server = await openStatusServer({platform:'mac',role:'guest',edge:'right'});
  t.after(()=>server.close());
  server.publishController({owner:'peer',free:true,active:true});
  const focus = state => server.observe('[desktop-session] ' + JSON.stringify({event:'focus',state}));
  const receive = (state,bytes,extra) =>
    server.publishTransfer({id:'transfer',direction:'incoming',state,total:100,bytes,...extra});
  async function frame(query='0') {
    const response = await fetch(new URL('native-pet-frame?'+query,server.url),
      {headers:{'X-CrossScreen-Native':'1'}});
    assert.equal(response.status,200);
    const image = await loadImage(Buffer.from(await response.arrayBuffer()));
    const ctx = createCanvas(image.width,image.height).getContext('2d');
    ctx.drawImage(image,0,0);
    const {data} = ctx.getImageData(0,0,image.width,image.height);
    const stats = {outside:0,center:0,ring:0,blue:0,green:0,red:0,
      pixels:Buffer.from(data),ringOnly:response.headers.get('X-CrossScreen-Pet-Ring-Only')==='1'};
    // The 260×240 surface has a centered ring, including its lower-right status badge.
    for (let i=0; i<data.length; i+=4) {
      if (data[i+3] < 128) continue;
      const radius = Math.hypot(i/4%image.width-image.width/2, Math.floor(i/4/image.width)-image.height/2);
      if (radius>84) stats.outside++;
      else if (radius<30) stats.center++;
      else stats.ring++;
      if (data[i+2]>data[i]+100) stats.blue++;
      if (data[i+1]>data[i]+70) stats.green++;
      if (data[i]>data[i+1]+90) stats.red++;
    }
    return stats;
  }
  focus('local');
  const idle = await frame();
  assert.equal(idle.ringOnly,false);
  receive('receiving',25);
  const local = await frame();
  assert.ok(local.center>1000 && !local.ringOnly);
  server.petInput('key 4 1');
  await frame();
  focus('remote');
  // The very first departure frame must not retain even a lifted or typing cat.
  const early = await frame('1&x=10&y=10&lift=1');
  assert.equal(early.ringOnly,true);
  assert.equal(early.center,0);
  assert.equal(early.outside,0);
  assert.ok(early.ring>9000 && early.blue>0);
  receive('receiving',75);
  assert.ok((await frame()).blue>early.blue*2);
  for (const [state,bytes,extra] of [['waiting',0],['receiving',75,{recovering:true}],['placing',100],
    ['completed',100],['failed',100]]) {
    receive(state,bytes,extra);
    const stats = await frame();
    assert.equal(stats.ringOnly,true,state);
    assert.equal(stats.outside,0,state);
    assert.ok(stats.ring>9000,state);
    assert.equal(stats.center>0,state==='placing',state);
    assert.equal(stats.green>0,state==='completed',state);
    assert.equal(stats.red>0,state==='failed',state);
  }
  server.publishTransfer(null);
  focus('local');
  assert.ok((await frame()).pixels.equals(idle.pixels),'no key glow or floating key label after returning');
});

test('cancelling or expiring a standalone ring cannot replay the departure animation', async (t) => {
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  const server = await openStatusServer({platform:'mac',role:'guest',edge:'right'});
  t.after(()=>server.close());
  server.publishController({owner:'peer',free:true,active:true});
  const focus = state => server.observe('[desktop-session] ' + JSON.stringify({event:'focus',state}));
  const incoming = {id:'receipt',direction:'incoming',total:100,bytes:100};
  async function frame(status,ringOnly=false) {
    const response = await fetch(new URL('native-pet-frame?1',server.url),{headers:{'X-CrossScreen-Native':'1'}});
    await response.arrayBuffer();
    assert.equal(response.status,status);
    assert.equal(response.headers.get('X-CrossScreen-Pet-Ring-Only')==='1',ringOnly);
  }
  focus('local');
  focus('remote');
  await frame(200);
  t.mock.timers.tick(560);
  await frame(204);

  focus('local');
  server.publishTransfer({...incoming,state:'completed'});
  t.mock.timers.tick(1799);
  focus('remote');
  await frame(200,true);
  t.mock.timers.tick(2);
  await frame(204);

  focus('local');
  server.publishTransfer({...incoming,state:'receiving',bytes:42});
  focus('remote');
  await frame(200,true);
  server.publishTransfer({...incoming,state:'interrupted',reason:'cancelled'});
  await frame(204);
});

test('pet visibility and nine skins are local settings that survive a restart', async () => {
  const storage = await mkdtemp(join(tmpdir(), 'crossscreen-pet-preferences-'));
  const configuration = { path: join(storage, 'settings.json'), defaults: { petSkin: 'black' }, apply() {} };
  const preferences = await openPreferences(configuration);
  const hub = await openStatusServer({ platform: 'mac', role: 'host', edge: 'right', preferences });
  const native = { 'X-CrossScreen-Native': '1' };
  const frame = () => fetch(new URL('/native-pet-frame?0', hub.url), { headers: native });
  const save = (key, value, initialize = false, authorization = { 'X-CrossScreen-Settings': '1' }) =>
    fetch(new URL('/settings', hub.url), {
      method: 'POST', headers: { ...authorization, 'Content-Type': 'application/json' },
      body: JSON.stringify({ key, value, initialize }),
    });
  const snapshot = async () => (await fetch(new URL('/snapshot', hub.url))).json();

  async function brightness() {
    const response = await frame();
    assert.equal(response.status, 200);
    const image = await loadImage(Buffer.from(await response.arrayBuffer()));
    const ctx = createCanvas(image.width, image.height).getContext('2d');
    ctx.drawImage(image, 0, 0);
    const { data } = ctx.getImageData(65, 32, 130, 100);
    let total = 0;
    let count = 0;
    for (let i = 0; i < data.length; i += 4) {
      if (data[i + 3] < 220) continue;
      total += data[i] + data[i + 1] + data[i + 2];
      count++;
    }
    assert.ok(count > 0);
    return total / (count * 3);
  }

  try {
    hub.observe('[desktop-session] {"event":"focus","state":"local"}');
    const black = await brightness();
    for (const skin of ['orangeWhite', 'shorthair', 'oddWhite', 'ragdoll', 'bengal', 'lihua', 'tuxedo', 'siamese']) {
      assert.equal((await save('petSkin', skin)).status, 202);
      assert.equal((await openPreferences(configuration)).read().petSkin, skin);
      assert.ok(await brightness() > black + 10, skin);
    }
    assert.equal((await save('petSkin', 'missing')).status, 400);
    assert.equal((await save('petVisible', 'false')).status, 400);
    assert.equal((await save('petVisible', false, true)).status, 400);
    assert.equal((await save('petVisible', false, true, native)).status, 202);
    assert.equal((await snapshot()).petVisible, false);
    hub.publishTransfer({ id: 'fixture', direction: 'incoming', state: 'receiving', total: 100, bytes: 40 });
    const hidden = await frame();
    assert.equal(hidden.status, 204);
    assert.equal(hidden.headers.get('X-CrossScreen-Pet-Visible'), '0');
    assert.equal((await save('petVisible', true)).status, 202);
    assert.equal((await save('petVisible', false, true, native)).status, 202);
    assert.equal((await snapshot()).petVisible, true);
    const shown = await frame();
    assert.equal(shown.status, 200);
    assert.equal(shown.headers.get('X-CrossScreen-Pet-Visible'), '1');
    await shown.arrayBuffer();
    assert.equal((await save('petReducedMotion','yes')).status,400);
    assert.equal((await save('petReducedMotion',true)).status,202);
    const reopened = await openPreferences(configuration);
    assert.deepEqual(reopened.read(), { petVisible: true, petSkin: 'siamese', petReducedMotion:true });
  } finally { hub.close(); }
});

test('offline pet belongs to the controller, independent of the network listener role', async () => {
  for (const [platform,role] of [['windows','host'],['mac','guest']]) {
    const server=await openStatusServer({platform,role,edge:'left'});
    const frame=async expected=>{
      const response=await fetch(new URL('native-pet-frame?0',server.url),{headers:{'X-CrossScreen-Native':'1'}});
      assert.equal(response.status,expected);
      await response.arrayBuffer();
    };
    const focus=state=>server.observe('[desktop-session] '+JSON.stringify({event:'focus',state}));
    try {
      await frame(role==='host'?200:204);
      focus('offline');
      await frame(role==='host'?200:204);
      server.publishController({owner:'local',active:true});
      focus('remote');
      await frame(204);
      focus('offline');
      await frame(200);
      server.publishController({owner:'peer',active:false});
      await frame(204);
      server.publishTransfer({id:'offline',direction:'incoming',state:'receiving',total:100,bytes:40,recovering:true});
      await frame(200);
      server.publishTransfer({id:'offline',direction:'incoming',state:'interrupted',reason:'cancelled'});
      await frame(204);
      focus('receiving');
      await frame(200);
    } finally { server.close(); }
  }
});
