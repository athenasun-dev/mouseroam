// SPDX-License-Identifier: MPL-2.0
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,readFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {once} from 'node:events';
import {randomBytes,createHash} from 'node:crypto';
import {loadIndex,saveIndex,editIndex,workspacePath,uniqueMatch,presenceKey,presenceKeys,presenceListener,probePresence} from '../workspaces.mjs';
import {groupCrossing,groupSides} from '../group-session.mjs';
import {makeIdentity} from '../pairing.mjs';
import {discoveryFingerprint} from '../discovery.mjs';
import {sealCache} from '../mesh-cache.mjs';
import {signGrant} from '../mesh-grant.mjs';
import {pollVisible} from '../ui/workspaces.mjs';

test('hidden page stops advisory polling, resumes immediately and releases its listener',t=>{
  t.mock.timers.enable({apis:['setInterval']});
  const page=new EventTarget();
  let count=0;
  page.hidden=true;
  const stop=pollVisible(()=>count++,page);
  const hide=value=>{page.hidden=value; page.dispatchEvent(new Event('visibilitychange'));};
  t.mock.timers.tick(5000);
  assert.equal(count,0);
  hide(false);
  assert.equal(count,1);
  t.mock.timers.tick(2500);
  assert.equal(count,2);
  hide(true);
  t.mock.timers.tick(5000);
  assert.equal(count,2);
  hide(false);
  assert.equal(count,3);
  stop();
  hide(false);
  t.mock.timers.tick(2500);
  assert.equal(count,3);
});

async function fixture(){
  return join(await mkdtemp(join(tmpdir(),'mroam-space-')),'settings.json');
}
test('default retains legacy paths, new spaces isolate files, lock and ambiguous matches fail closed',async()=>{
  const base=await fixture();
  let state=await loadIndex(base);
  assert.equal(workspacePath(base,state.active),base);
  assert.throws(()=>workspacePath(base,'../unsafe'));
  state=editIndex(state,{action:'rename',name:'公司'});
  assert.throws(()=>editIndex(state,{action:'create',name:' 公司 '}));
  state=editIndex(state,{action:'create',name:'家里'});
  assert.notEqual(workspacePath(base,state.active),base);
  assert.equal(uniqueMatch(state,new Set(['default'])),null);
  state=editIndex(state,{action:'auto'});
  assert.equal(uniqueMatch(state,new Set(['default',state.active])),null);
  assert.equal(uniqueMatch(state,new Set(['default'])),'default');
  await saveIndex(base,state);
  assert.deepEqual(await loadIndex(base),state);
  await writeFile(base+'.workspaces.json','{');
  await assert.rejects(loadIndex(base));
  assert.equal(await readFile(base+'.workspaces.json','utf8'),'{');
});
test('presence excludes pending and revoked pairs, unknown keys and reflected challenges',async()=>{
  const base=await fixture(),pair=await makeIdentity();
  const file=base+'.pair-guest.json';
  await writeFile(file,JSON.stringify({...pair,pending:true}),{mode:0o600});
  assert.equal(await presenceKey(base,'guest'),undefined);
  await writeFile(file,JSON.stringify(pair));
  const key=await presenceKey(base,'guest');
  const ip='127.0.0.1',listener=presenceListener(ip,key,'host',true);
  try{
    await once(listener.socket,'listening');
    const matches=await probePresence(ip,[{id:'home',key,role:'guest'},
      {id:'mirror',key,role:'host'},{id:'other',key:randomBytes(32),role:'guest'}],listener.socket.address().port);
    assert.deepEqual([...matches],['home']);
  }finally{listener.close();}
  await writeFile(base+'.revoked-'+discoveryFingerprint(pair.cert),'1');
  assert.equal(await presenceKey(base,'guest'),undefined);
});
test('operator and additional members discover each other without first guest, and recheck removal before replying',async()=>{
  const host=await fixture(),guest=await fixture(),pair=await makeIdentity();
  const token=randomBytes(32).toString('hex'),digest=value=>createHash('sha256').update(value).digest('hex');
  const groupPair={cert:pair.cert,token,groupMember:true};
  const member={id:randomBytes(16).toString('hex'),verifier:digest(token),name:'卧室台式机'};
  const saveGroup=async (members,binding=digest(pair.token))=>writeFile(host,JSON.stringify({
    version:1,values:{groupRegistry:{binding,members,positions:[]}}
  }),{mode:0o600});
  await writeFile(host+'.pair-host.json',JSON.stringify(pair),{mode:0o600});
  await writeFile(guest+'.pair-guest.json',JSON.stringify({...groupPair,pending:true}),{mode:0o600});
  assert.deepEqual(await presenceKeys(guest,'guest'),[]);
  await writeFile(guest+'.pair-guest.json',JSON.stringify(groupPair));
  await saveGroup([member],digest('different pairing'));
  assert.equal((await presenceKeys(host,'host')).length,1);
  await saveGroup([member]);
  const keys=await presenceKeys(host,'host'),key=await presenceKey(guest,'guest');
  assert.equal(keys.length,2);
  assert.ok(!keys[0].equals(key) && keys[1].equals(key));
  const ip='127.0.0.1',home=presenceListener(ip,keys,'host',true,
    async candidate=>(await presenceKeys(host,'host')).some(k=>k.equals(candidate)));
  const memberListener=presenceListener(ip,key,'guest',true);
  try{
    await Promise.all([once(home.socket,'listening'),once(memberListener.socket,'listening')]);
    const guestQuery=()=>probePresence(ip,[{id:'home',role:'guest',key}],home.socket.address().port);
    const [guestHits,hostHits]=await Promise.all([guestQuery(),
      probePresence(ip,keys.map(key=>({id:'home',role:'host',key})),memberListener.socket.address().port)]);
    assert.deepEqual([...guestHits],['home']);
    assert.deepEqual([...hostHits],['home']);
    await saveGroup([]);
    assert.equal((await guestQuery()).size,0);
    await saveGroup([member]);
    await writeFile(guest+'.revoked-'+member.verifier,'1');
    assert.deepEqual(await presenceKeys(guest,'guest'),[]);
    await writeFile(host+'.revoked-'+member.verifier,'1');
    assert.equal((await presenceKeys(host,'host')).length,1);
    await writeFile(host+'.revoked-'+discoveryFingerprint(pair.cert),'1');
    assert.deepEqual(await presenceKeys(host,'host'),[]);
  }finally{home.close();memberListener.close();}
});
test('two matching workspaces are ambiguous even when a credential appears more than once',async()=>{
  const ip='127.0.0.1',key=randomBytes(32);
  const index=editIndex(editIndex(await loadIndex(await fixture()),{action:'create',name:'家庭'}),{action:'auto'});
  const listener=presenceListener(ip,key,'guest',true);
  try{
    await once(listener.socket,'listening');
    const entries=index.items.map(({id})=>({key,id,role:'host'}));
    const matches=await probePresence(ip,[...entries,entries[0]],listener.socket.address().port);
    assert.equal(matches.size,2);
    assert.equal(uniqueMatch(index,matches),null);
  }finally{listener.close();}
});
test('signed ordinary members discover each other without the hub, reject reflections, invalid roles and expired leases',async t=>{
  const [hub,a,b,first]=await Promise.all(Array.from({length:4},()=>makeIdentity()));
  const members=[a,b,first].map(({cert},i)=>({cert,id:i===2?'first':randomBytes(16).toString('hex'),ip:'127.0.0.1'}));
  const epoch=3,issued=Date.now(),grant=signGrant(hub,{epoch,issued,free:true,members});
  const setup=async (identity,i,additional=i!==2)=>{
    const path=await fixture(),pair={cert:hub.cert,token:randomBytes(32).toString('hex'),...(additional && {groupMember:true})};
    await writeFile(path+'.pair-guest.json',JSON.stringify(pair),{mode:0o600});
    const record={identity,epoch,issued,grant,roster:{self:members[i].id,free:true,paused:false,devices:members.map(({id})=>({id}))}};
    const update=async changes=>writeFile(path,JSON.stringify({version:1,values:{meshCache:sealCache(pair,{...record,...changes})}}),{mode:0o600});
    await update({});
    const read=()=>presenceKeys(path,'guest');
    const revoke=()=>writeFile(path+'.revoked-'+createHash('sha256').update(pair.token).digest('hex'),'1');
    return {read,update,revoke,keys:await read()};
  };
  const [left,right,initial,invalid,wrong]=await Promise.all([
    setup(a,0),setup(b,1),setup(first,2),setup(first,2,true),setup(a,0,false)
  ]);
  assert.equal(left.keys.length,3);
  assert.equal(right.keys.length,3);
  assert.equal(initial.keys.length,3);
  assert.equal(invalid.keys.length,1);
  assert.equal(wrong.keys.length,1);
  const ip='127.0.0.1';
  const listen=device=>presenceListener(ip,device.keys,'guest',true,
    async key=>(await device.read()).some(k=>key.equals(k)));
  const l=listen(left),r=listen(right);
  const probe=(listener,device)=>probePresence(ip,[
    ...device.keys.map(key=>({key,id:'home',role:'guest'})),
    ...device.keys.slice(1).map(key=>({key,id:'wrong-role',role:'host'}))
  ],listener.socket.address().port);
  try{
    await Promise.all([once(l.socket,'listening'),once(r.socket,'listening')]);
    const [leftHits,rightHits,firstHits,reflected]=await Promise.all([
      probe(l,right),probe(r,left),probe(l,initial),probe(l,left)
    ]);
    for(const hits of [leftHits,rightHits,firstHits])assert.deepEqual([...hits],['home']);
    assert.equal(reflected.size,0);
    await left.update({epoch:epoch+1});
    assert.equal((await left.read()).length,1);
    await right.revoke();
    assert.deepEqual(await right.read(),[]);
    assert.equal((await probe(l,initial)).size,0);
    await left.update({});
    t.mock.timers.enable({apis:['Date'],now:grant.body.expires-1});
    assert.equal((await left.read()).length,3);
    const inFlight=probe(l,initial);
    await new Promise(resolve=>setTimeout(resolve,80));
    t.mock.timers.tick(1);
    assert.equal((await inFlight).size,0);
    assert.equal((await left.read()).length,1);
    assert.equal((await probe(l,initial)).size,0);
  }finally{l.close();r.close();}
});
test('group edge uses secondary display, negative origin, partial overlap and target screen',()=>{
  const devices=[
    {id:'a',online:true,origin:[0,0],screens:[[0,0,1920,1080],[0,-900,1600,900]]},
    {id:'b',online:true,origin:[1600,-1700],screens:[[0,0,900,800],[0,800,600,800]]}];
  const hit=groupCrossing(devices,'a','right',1000,[1599,-500]);
  assert.equal(hit.id,'b');
  assert.equal(hit.monitor,1);
  assert.deepEqual(hit.point,[0,1200]);
  assert.equal(hit.fraction,5000);
  assert.deepEqual(groupSides(devices,'a'),['right']);
  assert.equal(groupCrossing(devices,'a','right',5000),undefined);
  assert.equal(groupCrossing(devices,'a','right',5000,[1599,-30]),undefined);
  assert.equal(groupCrossing([...devices,{...devices[1],id:'c'}],'a','right',1000,[1599,-500]),undefined);
  devices[1].desk='卧室';
  assert.deepEqual(groupSides(devices,'a'),[]);
  assert.equal(groupCrossing(devices,'a','right',1000,[1599,-500]),undefined);
});
test('a local display takes precedence over another machine behind its edge',()=>{
  const a={id:'a',online:true,origin:[0,0],screens:[[0,0,1000,800],[1000,0,600,600]]};
  const b={id:'b',online:true,origin:[1000,0],screens:[[0,0,600,800]]};
  assert.equal(groupCrossing([a,b],'a','right',100,[999,50]),undefined);
  assert.equal(groupCrossing([a,b],'a','right',100,[999,650]).id,'b');
});
