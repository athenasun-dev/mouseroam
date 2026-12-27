// SPDX-License-Identifier: MPL-2.0
import assert from 'node:assert/strict';
import test from 'node:test';
import { groupProfileId, groupProfiles, rememberGroupProfile, matchGroupProfile } from '../layout.mjs';

const third='3'.repeat(32);
const devices=['hub','first',third].map((id,i)=>({
  id, origin:[1920*i,0], screens:[[0,0,1920,1080]], info:{builtin:-1,mirrors:[1]},
  displayId:String(i).repeat(32),
}));
const registry={members:[{id:third}]};
const move=(id,x)=>({id,origin:[x,120]});

test('group layout matches only the exact verified devices and monitor combination',()=>{
  const other=structuredClone(devices);
  other[1].displayId='a'.repeat(32);
  const saved=rememberGroupProfile([],devices,move(third,100));
  const profiles=rememberGroupProfile(saved,other,move(third,200));
  const rejoined=devices.map(d=>({...d,ip:'192.0.2.8',name:'changed'})).reverse();
  assert.equal(profiles.length,2);
  assert.deepEqual(matchGroupProfile(profiles,rejoined)[2].origin,[100,120]);
  assert.deepEqual(matchGroupProfile(profiles,other)[2].origin,[200,120]);
  for(const variant of [{id:'b'.repeat(32)},{screens:[[0,0,1600,900]]},{info:{builtin:-1,mirrors:[2]}},
      {displayPending:true},{displayId:undefined}]){
    assert.equal(matchGroupProfile(profiles,[devices[0],{...devices[1],...variant},devices[2]]),undefined);
  }
  assert.equal(groupProfileId(devices.slice(0,1)),undefined);
  assert.ok(!JSON.stringify(profiles).includes(devices[1].displayId));
});

test('subset edits cannot replace full group or capture offline members',()=>{
  const subset=devices.slice(0,2);
  const saved=rememberGroupProfile([],devices,move('first',100));
  assert.equal(rememberGroupProfile(saved,subset,move(third,777)),saved);
  const changed=rememberGroupProfile(saved,subset,move('first',200));
  assert.equal(matchGroupProfile(changed,subset).length,2);
  assert.deepEqual(matchGroupProfile(changed,devices)[1].origin,[100,120]);
  const persisted=groupProfiles({...registry,layouts:JSON.parse(JSON.stringify(changed))});
  assert.deepEqual(persisted,changed);
  assert.deepEqual(groupProfiles({members:[],layouts:changed}),[changed[0]]);
});

test('old geometry-only placements still work, exact monitor matches take precedence',()=>{
  const positions=devices.map(({displayId,...d})=>d);
  const legacy=groupProfiles({...registry,placed:true,positions});
  assert.deepEqual(matchGroupProfile(legacy,devices)[1].origin,[1920,0]);
  const saved=rememberGroupProfile(legacy,devices,move('first',45));
  assert.deepEqual(matchGroupProfile(saved,devices)[1].origin,[45,120]);
  assert.deepEqual(matchGroupProfile(saved,positions)[1].origin,[1920,0]);
  assert.deepEqual(groupProfiles({...registry,placed:false,positions}),[]);
});

test('group layout history is bounded and ignores malformed optional metadata',()=>{
  let profiles=[];
  for(let i=0;i<36;i++){
    const changed=[{...devices[0],displayId:i.toString(16).padStart(32,'0')},...devices.slice(1)];
    profiles=rememberGroupProfile(profiles,changed,move('first',i));
  }
  assert.equal(profiles.length,32);
  assert.equal(profiles[0].positions[1].origin[0],35);
  const bad=structuredClone(profiles[0]);
  bad.positions[0].origin=[Number.MAX_SAFE_INTEGER,0];
  assert.deepEqual(groupProfiles({...registry,layouts:[bad,null,{id:'other'},profiles[1]]}),[profiles[1]]);
  assert.deepEqual(groupProfiles({...registry,layouts:'bad'}),[]);
});
