// SPDX-License-Identifier: MPL-2.0
// Two real session processes on loopback. Only the physical adapters are simulated.
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {randomBytes,randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {mkdtemp,readFile,writeFile} from 'node:fs/promises';
import {createServer} from 'node:net';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';
import {createCanvas,loadImage} from '@napi-rs/canvas';
import {makeIdentity} from '../pairing.mjs';

const worker=process.env.CROSSSCREEN_TEST_START ?? fileURLToPath(new URL('../start.mjs',import.meta.url));
const directory=await mkdtemp(join(tmpdir(),'mouseroam-review-focus-'));
const fixture=join(directory,'adapter');
await writeFile(fixture, '#!/usr/bin/env node\n'+String.raw`
const fs=require('node:fs');
const event=process.env.CROSSSCREEN_SETTINGS_FILE+'.event';
let count=0;
function dispatch(){
  // A file creation event can precede the first write. An empty file has
  // zero commands. Consume only newline-terminated records, never a prefix.
  const commands=fs.readFileSync(event,'utf8').split('\n');
  commands.pop();
  if(commands.length<=count)return;
  for(const line of commands.slice(count))console.log(line);
  count=commands.length;
  fs.writeFileSync(event+'.dispatched',String(count));
}
fs.watchFile(event,{interval:15,persistent:false},dispatch);
dispatch();
require('node:readline').createInterface({input:process.stdin}).on('line',line=>{
  if (line.startsWith('offer '))console.log('accepted');
  if (line==='accepted' || line==='return') fs.appendFileSync(event+'.handoffs',line+'\n');
});
console.error('[native-display] '+JSON.stringify({screens:[[0,0,1920,1080]],mirrors:[1],builtin:0}));
console.log('ready');
`,{mode:0o700});
const loop='127.0.0.1';
const server=createServer().listen(0,loop);
await once(server,'listening');
const port=String(server.address().port);
await new Promise(resolve=>server.close(resolve));
const identity=await makeIdentity();
const token=randomBytes(32).toString('hex');
const jobs=new Set();
async function until(check,reason) {
  for(const limit=Date.now()+8000;Date.now()<limit;){
    if(await check())return;
    await delay(40);
  }
  assert.fail(reason);
}
async function start(role,edge) {
  const settings=join(directory,role+'.json');
  const session=randomUUID();
  const record=role==='host'?{...identity,token}:{cert:identity.cert,token};
  await writeFile(settings+'.pair-'+role+'.json',JSON.stringify(record),{mode:0o600});
  await writeFile(settings+'.event','',{flag:'wx',mode:0o600});
  const child=spawn(process.execPath,[worker,role,'-',loop,port,fixture,edge],{
    stdio:['ignore','ignore','pipe'],env:{...process.env,HOME:directory,CROSSSCREEN_APP_SESSION:session,
      CROSSSCREEN_STATUS_PORT:'0',CROSSSCREEN_DESKTOP_LOOPBACK:'1',CROSSSCREEN_SETTINGS_FILE:settings,
      CROSSSCREEN_RECEIVE_DIR:directory}
  });
  const ended=once(child,'close');
  const stop=async()=>{if(child.exitCode===null && child.signalCode===null)child.kill();await ended;jobs.delete(stop);};
  jobs.add(stop);
  let url,log='';
  child.stderr.setEncoding('utf8').on('data',chunk=>{
    if(!url){log=(log+chunk).slice(-4096);url=/\[desktop\] (http:\/\/127\.0\.0\.1:\d+\/)/.exec(log)?.[1];}
  });
  await until(()=>url,'missing status server');
  const headers={'X-CrossScreen-Session':session,'X-CrossScreen-Native':'1'};
  return {
    stop,role,
    handoffs:()=>readFile(settings+'.event.handoffs','utf8').catch(()=>''),
    dispatched:async()=>Number(await readFile(settings+'.event.dispatched','utf8').catch(()=>'0')),
    state: async()=>await (await fetch(url+'snapshot',{headers})).json(),
    async desk(value) {
      const response=await fetch(url+'settings',{method:'POST',headers:{'X-CrossScreen-Session':session,
        'X-CrossScreen-Settings':'1',Origin:new URL(url).origin,'Content-Type':'application/json'},
        body:JSON.stringify({key:'deskName',value})});
      assert.equal(response.status,202);
    },
    event:line=>writeFile(settings+'.event',line+'\n',{flag:'a'}),
    async frame(motion=0,checkVisible=false) {
      const response=await fetch(url+'native-pet-frame?'+motion,{headers});
      const bytes=Buffer.from(await response.arrayBuffer());
      const length=bytes.length;
      assert.ok(response.status===200 ? length>0 : response.status===204 && length===0);
      if(checkVisible){
        assert.equal(response.status,200,role+' hid during concurrent local use');
        const image=await loadImage(bytes);
        const ctx=createCanvas(image.width,image.height).getContext('2d');
        ctx.drawImage(image,0,0);
        const {data}=ctx.getImageData(0,0,image.width,image.height);
        let opaque=0;
        for(let i=3;i<data.length;i+=4)if(data[i]>=220)opaque++;
        assert.ok(opaque>1000,role+' replayed a transparent transition');
      }
      return response.status;
    }
  };
}
try {
  const swap=process.argv.includes('--swap');
  const host=await start('host',swap?'right':'left');
  const guest=await start('guest',swap?'left':'right');
  const [win,mac]=swap?[guest,host]:[host,guest];
  const pair=[win,mac];
  for(const app of pair)await until(async()=>{
    const s=await app.state();
    return s.connection==='online' && s.controller?.active && s.controller.free && s.screens?.peer;
  },'free control not ready');
  if (process.argv.includes('--background')) {
    // No status view, frame polls or open SSE clients. Observe the simulated
    // input pipes only, including after an idle interval spanning heartbeats.
    await delay(5000);
    const rounds=process.argv.includes('--stress')?50:5;
    for (let i=1; i<=rounds; ++i) {
      for (const [source,target,edge] of [[mac,win,'right'],[win,mac,'left']]) {
        const previous='accepted\nreturn\n'.repeat(i-1);
        try {
          await source.event('offer '+edge+' 5000');
          await until(async()=>await source.handoffs()===previous+'accepted\n','no background acceptance');
          await target.event('return');
          await until(async()=>await source.handoffs()===previous+'accepted\nreturn\n','no background return');
        } catch(error) {
          console.error('Background round',i,'source',source.role,'dispatch counts',
            await source.dispatched(),await target.dispatched());
          throw error;
        }
      }
    }
    console.log('PASS:',rounds*2,'bidirectional handoffs and returns without UI, pet frames or status polling');
  }
  async function verify(step,source,visible) {
    await until(async()=>{
      const states=await Promise.all(pair.map(app=>app.state()));
      return states.every((s,i)=>s.connection==='online' && !s.switching && s.focus===(pair[i]===source?'peer':'local'));
    },step+' input');
    const expected=pair.map(app=>app===visible?200:204);
    let actual;
    await until(async()=>{
      actual=await Promise.all(pair.map(app=>app.frame()));
      return actual.every((status,i)=>status===expected[i]);
    },step+' pet');
    await delay(130);
    assert.deepEqual(await Promise.all(pair.map(app=>app.frame())),expected,step);
  }
  await win.event('pet-local');
  await verify('Windows mouse used',null,win);
  // Stagger the two adapters. After the initial arrival, inspect real animation
  // pixels as well as HTTP status: a transparent frame can still be a 200.
  for(let i=0;i<12;i++){
    await win.event('pet-local');
    await delay(110);
    await mac.event('pet-local');
    for(let j=0;j<4;j++){
      await delay(48);
      if(i>=2)await Promise.all(pair.map(app=>app.frame(1,true)));
    }
  }
  for(let i=0;i<4;i++){
    await win.event('pet-local');
    await delay(300);
  }
  await verify('only Windows still active',null,win);
  console.log('PASS: 80 visible animated pet frames with concurrent local activity, then single focus');
  for(let i=0;i<3;i++){
    await win.event('offer left 5000');
    await verify('visit Mac',win,mac);
    await mac.event('return');
    await verify('return to Windows',null,win);
  }
  await mac.event('pet-input key 4 1\npet-input key 4 0');
  await delay(620);
  assert.equal(await mac.frame(1),204,'animation or injected input revived the Mac pet');
  await mac.event('pet-local');
  await verify('Mac mouse used',null,mac);
  await mac.event('offer right 5000');
  await verify('visit Windows',mac,win);
  await win.event('return');
  await verify('return to Mac',null,mac);
  await win.event('offer left 5000');
  await verify('visit before takeover',win,mac);
  await mac.event('pet-takeover\nreturn');
  await verify('Mac physical takeover',null,mac);
  await win.event('pet-local');
  await verify('resume Windows',null,win);
  await mac.desk('other');
  await until(async()=>await mac.frame()===200,'desk separation should restore local visibility');
  await mac.event('pet-local');
  await delay(300);
  assert.deepEqual(await Promise.all(pair.map(app=>app.frame())),[200,200],'different desks');
  await mac.desk('');
  await delay(250);
  await win.event('pet-local');
  await verify('same desk restored',null,win);
  await win.stop();
  await until(async()=> (await mac.state()).connection!=='online' && await mac.frame()===200,'offline pet');
  console.log('Pet focus passed: Windows/Mac round trips, takeover, independent input, offline recovery');
} finally {
  await Promise.all([...jobs].map(stop=>stop()));
}
