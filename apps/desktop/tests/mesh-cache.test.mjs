// SPDX-License-Identifier: MPL-2.0
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makeIdentity } from '../pairing.mjs';
import { desktopGroup } from '../desktop-group.mjs';
import { openPreferences } from '../preferences.mjs';
import { sealCache, openCache, offlinePlan } from '../mesh-cache.mjs';
import { signGrant } from '../mesh-grant.mjs';

const [admin, laptop, desktop, other] = await Promise.all(Array.from({length:4}, makeIdentity));
const ids = ['first', '1'.repeat(32)];
const members = [laptop, desktop].map(({cert}, i) => ({id: ids[i], cert, ip: '127.0.0.1'}));
const epoch=7, issued=Date.now(), now=issued+1000;
const grant=signGrant(admin,{epoch,issued,free:true,members});
const pairing=i=>({cert:admin.cert,token:randomBytes(32).toString('hex'),...(i===1 && {groupMember:true})});
const record=i=>({
  identity:[laptop,desktop][i],epoch,issued,grant,
  roster:{self:ids[i],devices:members.map(({id})=>({id,online:true})),free:true,paused:false},
});

test('same workspace after restart yields complementary deterministic endpoints and preserves the original expiry',()=>{
  const plans=[0,1].map(i=>{
    const pair=pairing(i),saved=record(i);
    const first=sealCache(pair,saved),second=sealCache(pair,saved);
    assert.notEqual(first,second);
    assert.equal(first.includes('PRIVATE KEY'),false);
    const a=offlinePlan(pair,openCache(pair,first),now);
    const b=offlinePlan(pair,openCache(pair,second),now+60000);
    assert.ok(a && b);
    assert.equal(a.expires,grant.body.expires);
    assert.equal(a.expires,b.expires);
    assert.equal(a.links.length,1);
    const link=a.links[0];
    assert.equal(link.peer,ids[1-i]);
    assert.ok(link.token===b.links[0].token);
    assert.equal(link.port,b.links[0].port);
    assert.ok(link.port>=22000 && link.port<46000);
    return link;
  });
  assert.ok(plans[0].token===plans[1].token);
  for(const property of ['listener','cert','address','port']) assert.equal(plans[0][property],plans[1][property]);
  assert.ok(ids.includes(plans[0].listener));
});

test('sealed identity rejects pairing changes, incomplete enrollment and corrupted bytes',()=>{
  const pair=pairing(1),sealed=sealCache(pair,record(1));
  for(const different of [pairing(1),{...pair,cert:other.cert},{...pair,pending:true},{...pair,key:admin.key}]){
    assert.ok(!openCache(different,sealed));
  }
  for(const token of [pair.token+'x',pair.token+'0',pair.token.slice(0,63)])
    assert.ok(!openCache({...pair,token},sealed));
  for(const bad of [null,{},'',sealed.slice(0,24),'x'.repeat(180001)])assert.ok(!openCache(pair,bad));
  for(const index of [0,12,28,-1]){
    const blob=Buffer.from(sealed,'base64');
    blob[index<0?blob.length-1:index]^=1;
    assert.ok(!openCache(pair,blob.toString('base64')));
  }
});

test('authenticated activation advances the persisted security floor before a new roster arrives',async t=>{
  const root=await mkdtemp(join(tmpdir(),'mouseroam-review-'));
  const path=join(root,'synthetic.json');
  const pair=pairing(1);
  const open=()=>openPreferences({path,defaults:{clipboardHistoryCapacity:30},apply(){}});
  const prefs=await open();
  await prefs.set('meshCache',sealCache(pair,record(1)));
  const make=preferences=>desktopGroup({
    role:'guest',address:'127.0.0.1',platform:'mac',pair,preferences,
    filters:()=>({send:true,receive:true}),initialEdge:()=>'right',
    permissions:Object.assign(()=>({control:true,files:true,text:true}),{blockedControl:()=>[]}),
    localDisplays:()=>({local:[[0,0,1920,1080]]}),canStart:()=>false,
    activate(){},onRoster(){},ipc(){},history:{observeGroupEpoch(){},setCapacity(){}},
    status:{publishGroup(){},publishGroupError(){assert.fail('cannot persist isolated test cache');}}
  });
  const g=make(prefs);
  t.after(()=>g.stop());
  const activate=(group,version)=>{
    group.handle({type:'file:online'});
    group.handle({type:'group:packet',data:{type:'activate',epoch:version,id:ids[1]}});
  };
  const persisted=async settings=>{
    // Wait for any queued writes and re-read from disk, just as a restart would.
    await settings.set('clipboardHistoryCapacity',30);
    return openCache(pair,(await open()).read().meshCache);
  };
  activate(g,epoch+1);
  g.handle({type:'file:offline'});
  const saved=await persisted(prefs);
  assert.equal(saved.epoch,epoch+1);
  assert.ok(!saved.grant && !offlinePlan(pair,saved));
  assert.ok(saved.identity.cert===desktop.cert);
  g.stop();
  assert.equal(g.active(),false);

  const next=await open(),restarted=make(next);
  t.after(()=>restarted.stop());
  activate(restarted,epoch);
  const roster=proof=>restarted.handle({type:'group:packet',data:{
    type:'roster',self:ids[1],free:true,paused:false,grantProtocol:1,grant:proof,
    devices:ids.map((id,i)=>({id,origin:[1920*i,0],online:true,screens:[[0,0,1920,1080]]}))
  }});
  roster(grant);
  const rejected=await persisted(next);
  assert.equal(rejected.epoch,epoch+1);
  assert.ok(!offlinePlan(pair,rejected));
  roster(signGrant(admin,{members,free:true,epoch:epoch+1,issued:Date.now()}));
  assert.ok(offlinePlan(pair,await persisted(next)));
  restarted.stop();
  assert.equal(restarted.active(),false);
});

test('a stale grant cannot revive a removed member, an expired authorization or a disabled free mode',()=>{
  const pair=pairing(0),base=record(0);
  for(const at of [issued-1,grant.body.expires,grant.body.expires+1]) assert.ok(!offlinePlan(pair,base,at));
  const patch=edits=>({...base,...edits});
  const signed=changes=>patch({grant:signGrant(admin,{epoch,issued,free:true,members,...changes})});
  for(const data of [
    undefined,{},patch({epoch:epoch+1}),patch({issued:issued+1}),patch({grant:undefined}),
    patch({identity:other}),patch({identity:{cert:laptop.cert,key:other.key}}),
    patch({roster:{...base.roster,self:ids[1]}}),patch({roster:{...base.roster,paused:true}}),
    patch({roster:{...base.roster,free:false}}),patch({roster:{...base.roster,devices:[{id:ids[0]}]}}),
    signed({free:false}),signed({epoch:epoch+1,members:[members[1]]}),signed({epoch:epoch+1,members:[members[0]]}),
  ])assert.ok(!offlinePlan(pair,data,now));
  const forged=structuredClone(base);
  forged.grant.body.members[1].ip='192.168.0.1';
  assert.ok(!offlinePlan(pair,forged,now));
  for(const modified of [{...pair,cert:other.cert},{...pair,pending:true},{...pair,key:admin.key}]){
    assert.ok(!offlinePlan(modified,base,now));
  }
  const next=signed({epoch:epoch+1});
  next.epoch=epoch+1;
  assert.ok(offlinePlan(pair,next,now).links[0].token!==offlinePlan(pair,base,now).links[0].token);
});
