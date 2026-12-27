// SPDX-License-Identifier: MPL-2.0
import test from 'node:test';
import assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomBytes } from 'node:crypto';
import dgram from 'node:dgram';
import { mkdtemp, readFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import net from 'node:net';
import os from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import tls from 'node:tls';
import { makeIdentity } from '../pairing.mjs';
import { openPreferences } from '../preferences.mjs';
import { desktopGroup } from '../desktop-group.mjs';
import { signGrant } from '../mesh-grant.mjs';
import { offlinePlan, sealCache } from '../mesh-cache.mjs';
import { addressProofs, meshRoaming } from '../mesh-roaming.mjs';

const [admin,first,second,other]=await Promise.all(Array.from({length:4},makeIdentity));
const ids=['first','1'.repeat(32)];
const members=[first,second].map(({cert},i)=>({id:ids[i],cert,ip:'192.168.88.'+(10+i)}));
const epoch=3,issued=Date.now(),grant=signGrant(admin,{epoch,issued,free:true,members});
const pairs=ids.map((id,i)=>({cert:admin.cert,token:randomBytes(32).toString('hex'),...(i && {groupMember:true})}));
const record=(i,proof=grant)=>({
  identity:[first,second][i],epoch:proof.body.epoch,issued:proof.body.issued,grant:proof,
  roster:{self:ids[i],devices:members.map(({id,ip},k)=>({id,ip,online:true,grants:true,
    screens:[[0,0,1920,1080]],origin:[k*1920,0]})),free:true,paused:false,owner:'hub',focus:'hub'}
});
const plans=pairs.map((pair,i)=>offlinePlan(pair,record(i)));
const caller={address:'192.168.99.200',port:35123},remote={address:'192.168.99.210',port:32457};

test('both directions prove freshness and bind the caller and TLS endpoint without broadcasting a member ID',()=>{
  let clock=issued+500;
  const [a,b]=plans.map((plan,i)=>addressProofs(ids[i],plan,()=>clock));
  const query=a.ask(ids[1],caller);
  assert.ok(/^MR3 Q [0-9]{13} [a-f0-9]{32} [a-f0-9]{64}$/.test(query));
  assert.ok(!a.answer(query,caller));
  assert.ok(!b.answer(query,{...caller,port:caller.port+1}));
  assert.ok(!b.answer(query,{...caller,address:'192.168.99.201'}));
  assert.ok(!b.answer(query.replace(String(clock),String(clock+1)),caller));
  const verified=b.answer(query,caller);
  assert.ok(verified);
  assert.ok(!b.answer(query,caller));
  const response=verified.response(remote.address,23900);
  assert.ok(!verified.response(remote.address,23900));
  assert.ok(/^MR3 R [a-f0-9]{32} 23900 [a-f0-9]{64}$/.test(response));
  for(const secret of [...ids,admin.cert,plans[0].links[0].token,grant.body.authority,caller.address,remote.address]){
    assert.ok(!query.includes(secret) && !response.includes(secret));
  }
  assert.ok(!b.accept(response,remote,caller));
  assert.ok(!a.accept(response.replace(' 23900 ',' 23901 '),remote,caller));
  assert.ok(!a.accept(response,{...remote,address:'192.168.99.211'},caller));
  assert.ok(!a.accept(response,remote,{...caller,port:5000}));
  const accepted=a.accept(response,remote,caller);
  assert.equal(accepted.address,remote.address);
  assert.equal(accepted.port,23900);
  assert.equal(accepted.peer,ids[1]);
  assert.ok(accepted.cert===second.cert && accepted.token===plans[0].links[0].token);
  assert.ok(!a.accept(response,remote,caller));
  const late=b.answer(a.ask(ids[1],caller),caller).response(remote.address,23900);
  clock+=2400;
  assert.ok(!a.accept(late,remote,caller));
  const stale=a.ask(ids[1],caller);
  clock+=60001;
  assert.ok(!b.answer(stale,caller));
});

test('address proofs do not cross epochs or authorities, bypass grant expiry or override a mismatched identity',()=>{
  let clock=issued+1;
  const [a,b]=plans.map((plan,i)=>addressProofs(ids[i],plan,()=>clock));
  const q=a.ask(ids[1],caller);
  for(const [authority,revision] of [[other,epoch],[admin,epoch+1]]){
    const proof=signGrant(authority,{epoch:revision,issued,free:true,members});
    const plan=offlinePlan({...pairs[1],cert:authority.cert},record(1,proof));
    assert.ok(!addressProofs(ids[1],plan,()=>clock).answer(q,caller));
  }
  const pending=b.answer(q,caller);
  const response=b.answer(a.ask(ids[1],caller),caller).response(remote.address,23900);
  for(const time of [issued-1,grant.body.expires]){
    clock=time;
    assert.ok(!a.ask(ids[1],caller));
    assert.ok(!a.accept(response,remote,caller));
    assert.ok(!b.answer(q,caller));
    assert.ok(!pending.response(remote.address,23900));
  }
  for(const i of [0,1]){
    const pair=pairs[i],base=record(i);
    assert.ok(!offlinePlan({...pair,groupMember:!pair.groupMember},base));
    assert.ok(!offlinePlan(pair,{...base,epoch:epoch-1}));
    assert.ok(!offlinePlan(pair,{...base,issued:issued-1}));
  }
});

// Only loopback sockets are opened. Virtual interfaces emulate separate NICs;
// UDP datagrams, TLS proof exchange and desktop group state are the real code.
function virtualNetwork(t){
  const scope=new AsyncLocalStorage();
  const ips=['192.168.99.200','192.168.99.210'];
  const udp=new Map(),tcp=new Map(),dials=[],packets=[];
  const loop='127.0.0.1';
  let receiver;
  const listen=net.Server.prototype.listen,connect=tls.connect,create=dgram.createSocket;
  t.mock.method(os,'networkInterfaces',()=>({test:[ips[scope.getStore()]].filter(Boolean)
    .map(address=>({address,internal:false,family:'IPv4'}))}));
  t.mock.method(net.Server.prototype,'listen',function(port,address,...rest){
    const i=scope.getStore();
    if(!ips[i] || ips[i]!==address)throw Error('stale bind address');
    if(port!==0)throw Object.assign(Error('reserved port occupied'),{code:'EADDRINUSE'});
    let bound;
    this.once('listening',()=>{bound=this.address().port;tcp.set(bound,address);});
    this.once('close',()=>tcp.delete(bound));
    return listen.call(this,0,loop,...rest);
  });
  t.mock.method(tls,'connect',function(options,...rest){
    const address=options.host;
    dials.push(address);
    if(!ips.includes(address) || tcp.get(options.port)!==address)throw Error('old route unavailable');
    return connect.call(this,{...options,host:loop},...rest);
  });
  t.mock.method(dgram,'createSocket',(...args)=>{
    const socket=create(...args);
    const bind=socket.bind.bind(socket),send=socket.send.bind(socket),emit=socket.emit.bind(socket);
    socket.bind=(port,address,cb)=>bind(0,loop,()=>{
      const bound=socket.address().port;
      udp.set(bound,address);
      if(port===39513)receiver=bound;
      socket.once('close',()=>{udp.delete(bound);if(receiver===bound)receiver=undefined;});
      cb();
    });
    socket.addMembership=socket.setMulticastInterface=()=>{};
    socket.send=(data,port,address,cb)=>{
      if(address==='239.255.39.13')port=receiver;
      else if(udp.get(port)!==address)return cb();
      if(!port)return cb();
      packets.push(String(data).split(' ')[1]);
      return send(data,port,loop,cb);
    };
    socket.emit=(event,...args)=>{
      if(event==='message')args[1].address=udp.get(args[1].port);
      return emit(event,...args);
    };
    return socket;
  });
  syncBuiltinESMExports();
  t.after(()=>{t.mock.restoreAll();syncBuiltinESMExports();});
  return {scope,ips,dials,packets,tcp};
}

async function until(check,reason){
  const limit=performance.now()+11000;
  while(performance.now()<limit){
    if(check())return;
    await delay(50);
  }
  assert.fail(reason);
}

test('merge checks revocation and expiry, storage errors and timeouts fail closed, stale checks cannot reopen',async t=>{
  let sockets=0,connections=0;
  t.mock.method(dgram,'createSocket',()=>{sockets++;throw Error('unexpected discovery');});
  t.mock.method(os,'networkInterfaces',()=>({test:[{address:'192.168.99.200',internal:false}]}));
  syncBuiltinESMExports();
  t.after(()=>{t.mock.restoreAll();syncBuiltinESMExports();});
  const expired=[],workers=[];
  const start=(name,trust,options={})=>{
    const worker=meshRoaming({
      self:ids[0],plan:plans[0],active:()=>true,mayConnect:()=>false,trust,
      current:()=>undefined,connect(){connections++;},disconnect(){},
      expire(){expired.push(name);},...options
    });
    workers.push(worker);
    return worker;
  };
  t.after(()=>workers.forEach(w=>w.close()));
  let checks=0,late,finish;
  start('revoked',async()=>++checks===1);
  start('error',async()=>{throw Error('unavailable');});
  start('timeout',()=>new Promise(resolve=>{late=resolve;}));
  start('expired',async()=>{await delay(100);return true;},
    {plan:{...plans[0],expires:Date.now()+40}});
  const stale=start('stale',()=>new Promise(resolve=>{finish=resolve;}),{mayConnect:()=>true});
  await until(()=>finish && late,'trust check not started');
  stale.close();
  finish(true);
  await until(()=>expired.includes('timeout'),'storage timeout left the lease open');
  late(true);
  await delay(20);
  assert.deepEqual(expired.sort(),['error','expired','revoked','timeout']);
  assert.equal(checks,2);
  assert.equal(sockets,0);
  assert.equal(connections,0);
});

test('cold offline restart with two stale IPs, port collision, a second NIC change and local revocation',async t=>{
  const root=await mkdtemp(join(os.tmpdir(),'mouseroam-review-'));
  const paths=pairs.map((_,i)=>join(root,'test-'+i+'.json'));
  const prefs=await Promise.all(paths.map(async(path,i)=>{
    const store=await openPreferences({path,defaults:{clipboardHistoryCapacity:30},apply(){}});
    await store.set('meshCache',sealCache(pairs[i],record(i)));
    return store;
  }));
  const original=await Promise.all(paths.map(path=>readFile(path,'utf8')));
  const {scope,ips,dials,packets,tcp}=virtualNetwork(t);
  const views=[],inbox=[[],[]],errors=[];
  const groups=pairs.map((pair,i)=>scope.run(i,()=>desktopGroup({
    role:'guest',platform:i?'mac':'windows',address:members[i].ip,pair,preferences:prefs[i],
    permissions:Object.assign(()=>({control:true,text:true,files:true}),{blockedControl:()=>[]}),
    canStart:()=>true,initialEdge:()=>'right',localDisplays:()=>({local:[[0,0,1920,1080]]}),
    filters:()=>({send:true,receive:true,history:true}),history:{availability(){},remember(){}},
    ipc(){},activate(){},onRoster(){},status:{publishGroup:g=>views[i]=g,publishGroupError:s=>errors.push(s)},
    onText(item,direction){if(direction==='peer')inbox[i].push(item.body.toString());}
  })));
  t.after(()=>groups.forEach(g=>g.stop()));
  const connected=()=>ids.every((id,i)=>views[i]?.isolated && views[i].direct.includes(ids[1-i]));
  await until(connected,'offline roster failed to restore direct session on new LAN');
  assert.ok(dials.includes(members[1].ip) && dials.includes(ips[1]));
  assert.ok(packets.includes('Q') && packets.includes('R'));
  assert.ok(groups[1].copyText(Buffer.from('before move')));
  await until(()=>inbox[0].includes('before move'),'TLS did not deliver clipboard');
  const oldIP=ips[1];
  ips[1]='192.168.99.222';
  await until(()=>dials.includes(ips[1]) && connected(),'listener did not rebind and reconnect');
  assert.ok(![...tcp.values()].includes(oldIP));
  for(const view of views)assert.equal(view.devices.find(d=>d.id===ids[1]).ip,ips[1]);
  assert.ok(groups[0].copyText(Buffer.from('after move')));
  await until(()=>inbox[1].includes('after move'),'new TLS session did not deliver clipboard');
  for(const view of views)assert.equal(view.authorizedUntil,grant.body.expires);
  assert.deepEqual(errors,[]);
  await prefs[1].revoke(createHash('sha256').update(pairs[1].token).digest('hex'));
  await until(()=>!groups[1].active() && !connected(),'revocation did not terminate the offline session');
  assert.equal(groups[1].copyText(Buffer.from('blocked')),false);
  assert.deepEqual(errors,['离线授权不可用。']);
  groups[0].stop();
  assert.equal(groups[0].active(),false);
  assert.equal(groups[0].copyText(Buffer.from('stopped')),false);
  for(const i of [0,1])assert.ok(original[i]===await readFile(paths[i],'utf8'));
});
