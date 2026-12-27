// SPDX-License-Identifier: MPL-2.0
import test from 'node:test';
import assert from 'node:assert/strict';
import {setTimeout as delay} from 'node:timers/promises';
import {createInputRecovery} from '../input-recovery.mjs';

function fixture(peer=true) {
  const events=[], commands=[], frames=[];
  let previews=0, at=100;
  const api=createInputRecovery({
    native:line=>commands.push(line), connected:()=>true, partner:()=>peer,
    send:(to,frame)=>frames.push({to,...frame}), publish:status=>events.push(status),
    resetPreview:()=>previews++, timeout:20, now:()=>at
  });
  return {api, events, commands, frames, previews:()=>previews, advance:()=>at+=3000,
    id:()=>commands.at(-1).split(' ').at(-1), state:()=>events.at(-1)};
}

test('offline recovery needs local completion, protects held input and never waits for a peer',()=>{
  const f=fixture(null);
  f.api.request('recover');
  assert.equal(f.previews(),1);
  assert.equal(f.frames.length,0);
  assert.throws(()=>f.api.request('restart'),{reason:'busy'});
  f.api.result('not-current','clear');
  assert.equal(f.state().running,true);
  f.api.result(f.id(),'held');
  assert.equal(f.state().local,'held');
  assert.equal(f.state().running,false);
});

test('peer cannot restart a process, replay a request, or choose an adapter ticket',()=>{
  const f=fixture(), id='a'.repeat(32);
  f.api.receive(true,{command:'restart',id});
  f.api.receive(true,{command:'input-recover',id:'invalid'});
  assert.equal(f.commands.length,0);
  const frame={command:'input-recover',id,action:'restart'};
  f.api.receive(true,frame);
  assert.notEqual(f.id(),id);
  assert.match(f.commands[0],/^input-control recover /);
  f.api.result(f.id(),'clear');
  assert.deepEqual(f.frames,[{to:true,command:'input-recovered',id,state:'clear'}]);
  f.api.receive(true,{...frame,id:'b'.repeat(32)});
  f.advance();
  f.api.receive(true,frame);
  assert.equal(f.previews(),1);
});

test('a stale or wrong-peer acknowledgement cannot turn a timeout into success',async()=>{
  const f=fixture();
  f.api.request('recover');
  f.api.result(f.id(),'clear');
  const ack={command:'input-recovered',id:f.id(),state:'clear'};
  f.api.receive('wrong',ack);
  f.api.receive(true,{...ack,state:'bogus'});
  await delay(40);
  assert.equal(f.state().peer,'timeout');
  f.api.request('recover');
  f.api.receive(true,ack);
  f.api.result(f.id(),'clear');
  assert.equal(f.state().running,true);
  f.api.disconnected();
  assert.equal(f.state().peer,'timeout');
});

test('only local hooks restart, a peer can report a real held key first',()=>{
  const f=fixture();
  f.api.request('restart');
  assert.match(f.commands[0],/^input-control restart /);
  assert.equal(f.frames[0].command,'input-recover');
  f.api.receive(true,{command:'input-recovered',id:f.id(),state:'held'});
  f.api.result(f.id(),'clear');
  assert.deepEqual([f.state().local,f.state().peer,f.state().running],['clear','held',false]);
});
