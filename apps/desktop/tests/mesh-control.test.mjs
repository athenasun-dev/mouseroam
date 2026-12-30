// SPDX-License-Identifier: MPL-2.0
import test from 'node:test';
import assert from 'node:assert/strict';
import {meshControl} from '../mesh-control.mjs';
import {meshCoordinator} from '../mesh-coordinator.mjs';

test('display denials keep the seat local and cannot affect another offer or peer',()=>{
  const wire=[], received=[];
  const build=()=>meshControl({native:x=>received.push(x),changed(){},send:(id,m)=>wire.push(m)});
  const a=build(),b=build();
  for (const code of ['locked','dark']) {
    a.local('offer right 900','b');
    b.receive('a',wire.at(-1));
    b.local('return '+code);
    const reply=wire.at(-1);
    assert.equal(reply.line,'return');
    assert.equal(reply.display,code);
    a.receive('c',reply);
    assert.ok(a.state());
    a.receive('b',reply);
    assert.deepEqual(received.slice(-2),['return '+code,'primary-control local']);
    assert.ok(!a.state() && !b.state());
    a.local('offer right 900','b');
    a.receive('b',reply);
    assert.ok(a.state());
    a.receive('b',{...reply,ticket:a.state().ticket,display:'locked\nkey 4 1'});
    assert.equal(received.at(-2),'return');
  }
});

test('target release, replay, stale ticket, cooldown, no injected echo',()=>{
  const log=[],wire=[];
  let at=0;
  const seat=meshControl({native:l=>log.push(l),send:(p,m)=>wire.push([p,m]),changed(){},now:()=>at});
  const offer={type:'seat',ticket:'a'.repeat(32),seq:1,line:'offer left 1000'};
  seat.receive('a',offer);
  seat.local('accepted');
  seat.receive('a',{...offer,seq:2,line:'key 4 1'});
  seat.local('key 4 1');
  assert.equal(wire.length,1);
  seat.local('return');
  seat.receive('b',{...offer,ticket:'b'.repeat(32)});
  assert.equal(wire.at(-1)[1].line,'return');
  at=801;
  seat.receive('a',offer);
  assert.equal(seat.state(),undefined);
  seat.receive('c',{...offer,ticket:'c'.repeat(32)});
  seat.local('accepted');
  seat.receive('a',{...offer,seq:3,line:'key 4 0'});
  assert.equal(log.at(-1),'offer left 1000');
  seat.lost('c');
  assert.ok(log.includes('input-control return'));
});

for(const size of [2,4,8])test('reachable coordinator and rejoin '+size,()=>{
  const ids=['hub',...Array.from({length:size-1},(_,i)=>'p'+i)];
  const map=new Map(ids.map(self=>[self,meshCoordinator({self,changed(){},
    send:(id,msg)=>map.get(id).receive(self,msg)})]));
  function connect(group){
    for(const id of group)map.get(id).update(group,id);
    for(let i=0;i<3;i++)for(const id of group)map.get(id).pulse();
    assert.equal(new Set(group.map(id=>map.get(id).state().coordinator)).size,1);
    return map.get(group[0]).state().coordinator;
  }
  assert.equal(connect(ids),'hub');
  assert.equal(connect(ids.slice(1)),'p0');
  assert.equal(connect(ids),'p0');
  if(size>2){
    const split=ids.slice(size/2);
    assert.equal(connect(split),split[0]);
    assert.equal(connect(ids.slice(0,size/2)),'p0');
    assert.equal(connect(ids),split[0]);
  }
});
