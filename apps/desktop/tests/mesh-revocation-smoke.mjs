// SPDX-License-Identifier: MPL-2.0
// Real desktop worker, relay and TLS. Only synthetic credentials, simulated
// adapters and loopback endpoints, including after a recipient restarts.
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {createHash,randomBytes,randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {mkdtemp,readFile,writeFile} from 'node:fs/promises';
import {createServer} from 'node:net';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';
import {makeIdentity} from '../pairing.mjs';

const worker=fileURLToPath(new URL('../start.mjs',import.meta.url));
const loop='127.0.0.1';
const digest=s=>createHash('sha256').update(s).digest('hex');
async function until(check,reason){
  for(const limit=Date.now()+8000;Date.now()<limit;){
    if(await check())return;
    await delay(50);
  }
  assert.fail(reason);
}
async function scenario(initiator,multi){
  const directory=await mkdtemp(join(tmpdir(),'mouseroam-review-'));
  const fixture=join(directory,'adapter.mjs');
  await writeFile(fixture,"console.log('ready');process.stdin.resume();\n");
  const reserve=createServer().listen(0,loop);
  await once(reserve,'listening');
  const port=String(reserve.address().port);
  await new Promise(resolve=>reserve.close(resolve));
  const identity=await makeIdentity();
  const token=randomBytes(32).toString('hex');
  const extra=randomBytes(32).toString('hex');
  const settings=i=>join(directory,'member-'+i+'.json');
  const role=i=>i===0?'host':'guest';
  const records=[
    {...identity,token},{cert:identity.cert,token},{cert:identity.cert,token:extra,groupMember:true}
  ];
  const path=i=>settings(i)+'.pair-'+role(i)+'.json';
  for(const [i,record] of records.entries())await writeFile(path(i),JSON.stringify(record),{mode:0o600});
  const registry={binding:digest(token),owner:'hub',epoch:2,positions:[],
    members:[{id:randomBytes(16).toString('hex'),name:'additional',verifier:digest(extra)}]};
  if(multi)await writeFile(settings(0),JSON.stringify({version:1,values:{groupRegistry:registry}}),{mode:0o600});
  const jobs=new Set();
  async function start(i){
    const session=randomUUID();
    const child=spawn(process.execPath,[worker,role(i),'-',loop,port,process.execPath,fixture],{
      stdio:['ignore','ignore','pipe'],
      env:{...process.env,HOME:directory,CROSSSCREEN_APP_SESSION:session,CROSSSCREEN_STATUS_PORT:'0',
        CROSSSCREEN_DESKTOP_LOOPBACK:'1',CROSSSCREEN_SETTINGS_FILE:settings(i),CROSSSCREEN_RECEIVE_DIR:directory}
    });
    const exited=once(child,'close');
    const stop=async()=>{if(child.exitCode===null && child.signalCode===null)child.kill();await exited;jobs.delete(stop);};
    jobs.add(stop);
    let url,log='';
    child.stderr.setEncoding('utf8').on('data',chunk=>{
      if(!url){log=(log+chunk).slice(-4096);url=/\[desktop\] (http:\/\/127\.0\.0\.1:\d+\/)/.exec(log)?.[1];}
    });
    await until(()=>url,'missing isolated status server');
    const headers={'X-CrossScreen-Session':session};
    return {
      stop,
      state:async()=>await (await fetch(url+'snapshot',{headers})).json(),
      async revoke(){
        const response=await fetch(url+'trust/revoke',{method:'POST',headers:{...headers,
          Origin:new URL(url).origin,'Content-Type':'application/json','X-CrossScreen-Trust':'1'},
          body:JSON.stringify({confirmed:true})});
        assert.equal(response.status,202);
      }
    };
  }
  try {
    const apps=[];
    for(const i of (multi?[0,1,2]:[0,1]))apps.push(await start(i));
    if(multi){
      for(const app of apps)await until(async()=>(await app.state()).group?.direct?.length===3,'mesh handshake failed');
    }else await until(async()=>(await apps[0].state()).controller?.canHandoff,'pair handshake failed');
    if(multi && initiator===1){
      await apps[2].revoke();
      for(const app of apps.slice(0,2))await until(async()=>{
        const {trust,group}=await app.state();
        return trust.phase==='trusted' && group?.direct?.length===2;
      },'additional member affected the original pairing');
    }
    await apps[initiator].revoke();
    const revoked=app=>until(async()=>{
      const {trust,group}=await app.state();
      return trust?.phase==='revoked' && !group;
    },'primary revocation was mistaken for a network partition');
    await Promise.all(apps.slice(0,2).map(revoked));
    const recipient=1-initiator;
    await apps[recipient].stop();
    await revoked(await start(recipient));
    for(const i of [0,1])assert.ok(await readFile(path(i),'utf8')===JSON.stringify(records[i]));
  }finally{await Promise.all([...jobs].map(stop=>stop()));}
}
for(const multi of [false,true])for(const sender of [0,1])await scenario(sender,multi);
console.log('PASS: dual and multi-device primary revocation in either direction survives restart, additional member cannot revoke it');
