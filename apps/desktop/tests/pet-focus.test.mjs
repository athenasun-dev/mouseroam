// SPDX-License-Identifier: MPL-2.0
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createController} from '../controller.mjs';
import {createPetFocus} from '../pet-state.mjs';

const online={connection:'online',focus:'local',controller:{active:true,free:true}};

test('a visiting pointer leaving differs from local takeover, regardless of IPC order',()=>{
  for(const action of ['return','takeover-first','return-first']){
    let count=0;
    const pet=createPetFocus(()=>{count++;});
    assert.equal(pet.update(online,'local'),'local');
    assert.equal(pet.update(online,'receiving'),'local');
    assert.equal(pet.activity(false),false);
    if(action==='takeover-first')pet.activity(true);
    pet.update(online,'local');
    if(action==='return-first')pet.activity(true);
    const expected=action==='return'?'peer':'local';
    for(const phase of ['local','accepting','local','offering','local']){
      assert.equal(pet.update(online,phase),expected);
    }
    assert.equal(count,action==='return'?0:1);
    pet.activity(false);
    assert.equal(pet.update(online,'local'),'local');
    assert.equal(count,1);
    assert.equal(pet.update(online,'remote'),'peer');
    assert.equal(pet.activity(false),false);
    assert.equal(pet.update(online,'local'),'local');
  }
});

test('a takeover notification arriving before return is bounded to that crossing',()=>{
  const pet=createPetFocus();
  for(const elapsed of [10,500]){
    assert.equal(pet.update(online,'remote',0),'peer');
    assert.equal(pet.peer(10),false);
    assert.equal(pet.update(online,'remote',15),'peer');
    assert.equal(pet.update(online,'local',10+elapsed),elapsed===10?'peer':'local');
    assert.equal(pet.update(online,'remote',600),'peer');
    assert.equal(pet.update(online,'local',610),'local');
  }
});

test('pause, disconnect, mode and desk changes invalidate stale visual decisions',()=>{
  for(const interruption of [{paused:true},{peerPaused:true},{connection:'disconnected'},null]){
    const pet=createPetFocus();
    pet.update(online,'local',0);
    assert.equal(pet.peer(0),true);
    assert.equal(pet.update(online,'local',0),'local');
    assert.equal(pet.peer(300),false);
    assert.equal(pet.update(online,'local',320),'peer');
    if(interruption){
      assert.equal(pet.update({...online,...interruption},'local'),'local');
      assert.equal(pet.peer(),false);
    }else pet.reset();
    assert.equal(pet.update(online,'local'),'local');
    const fixed={...online,controller:{free:false,owner:'peer'}};
    assert.equal(pet.update(fixed,'local'),'peer');
    assert.equal(pet.update(fixed,'receiving'),'local');
    assert.equal(pet.activity(false),false);
  }
});

test('two concurrent group flows stay independent and a lost visitor restores local visibility',()=>{
  const devices=['A','B','C','D'];
  const pets=devices.map(()=>createPetFocus(()=>assert.fail('unexpected dual claim')));
  function view(seats, direct=devices){
    return pets.map((pet,i)=>{
      const self=devices[i];
      const group={self,free:true,direct,focus:seats[self]??self,source:Object.keys(seats).find(id=>seats[id]===self)??self};
      return pet.update({...online,group},'local');
    });
  }
  assert.deepEqual(view({A:'B',C:'D'}),['peer','local','peer','local']);
  assert.deepEqual(view({C:'D'}),['local','peer','peer','local']);
  assert.equal(pets[1].activity(false),true);
  assert.deepEqual(view({C:'D'}),['local','local','peer','local']);
  assert.deepEqual(view({},['A','B','D']),['local','local','local','local']);
});

test('no input in visual hints, late handshake retries once, legacy peers and permission gates stay quiet',async()=>{
  let allowed=false;
  const outgoing=[];
  let changes=0;
  const controller=createController({role:'host',readOwner:()=> 'host',isBusy:()=>false,
    send:m=>outgoing.push(m),publish:()=>{},pet:{allowed:()=>allowed,peer:()=>changes++}});
  controller.setOnline(true);
  await controller.receive({command:'controller-hello',mesh:2});
  const hint={command:'controller-pet',round:1};
  assert.equal(controller.claimPet(),false);
  await controller.receive(hint);
  await controller.receive({command:'controller-hello',mesh:2,pet:1});
  await controller.receive(hint);
  assert.equal(changes,0);
  const pet=createPetFocus(()=>controller.claimPet());
  pet.update(online,'local');
  pet.activity(false);
  assert.equal(outgoing.some(m=>m.command===hint.command),false);
  allowed=true;
  pet.update(online,'local');
  for(let i=0;i<50;i++)pet.activity(false);
  assert.deepEqual(outgoing.filter(m=>m.command===hint.command),[hint]);
  await controller.receive(hint);
  assert.equal(changes,0);
  await controller.receive({...hint,round:2});
  assert.equal(changes,1);
  for(const round of [2,1,-1,2.5,'3',NaN])await controller.receive({...hint,round});
  assert.equal(changes,1);
  controller.setOnline(false);
  assert.equal(controller.claimPet(),false);
});

async function dualPets(){
  let now=0;
  const messages=[];
  const peers=['host','guest'].map(role=>{
    const pet=createPetFocus(()=>controller.claimPet());
    const controller=createController({role,readOwner:()=> 'host',isBusy:()=>false,
      send:m=>messages.push([role,m]),publish:()=>{},pet:{allowed:()=>true,peer:()=>pet.peer(now)}});
    controller.setOnline(true);
    pet.update(online,'local',now);
    return {pet,controller};
  });
  const visible=()=>peers.map(p=>p.pet.update(online,'local',now));
  async function flush(check){
    while(messages.length){
      const [role,message]=messages.shift();
      await peers[role==='host'?1:0].controller.receive(message);
      check?.(visible());
    }
  }
  await flush();
  return async (time,active=[],check)=>{
    now=time;
    for(const i of active) peers[i].pet.activity(false,now);
    check?.(visible());
    await flush(check);
    return visible();
  };
}

test('simultaneous activity settles by round; a new operator appears immediately',async()=>{
  const at=await dualPets();
  assert.deepEqual(await at(0,[0,1]),['local','local']);
  assert.deepEqual(await at(900),['local','peer']);
  for(let i=1;i<9;i++){
    assert.equal((await at(i*1000,[i%2]))[i%2],'local');
    assert.deepEqual(await at(i*1000+320),i%2?['peer','local']:['local','peer']);
  }
});

test('both pets stay visible throughout overlapping local motion, then follow the remaining mouse',async()=>{
  for(const offset of [0,110,270])for(const remaining of [0,1]){
    const at=await dualPets();
    for(let ms=0;ms<6000;ms+=10){
      const active=[];
      if(ms%300===0 && ms!==3000)active.push(0); // Miss one adapter sample.
      if(ms%300===offset)active.push(1);
      await at(ms,active,view=>assert.deepEqual(view,['local','local'],`offset ${offset} at ${ms}`));
    }
    const expected=remaining?['peer','local']:['local','peer'];
    for(let ms=6000;ms<=7500;ms+=300){
      const view=await at(ms,[remaining]);
      assert.equal(view[remaining],'local');
      if(ms>=6900)assert.deepEqual(view,expected);
    }
    assert.deepEqual(await at(9000),expected);
  }
});

test('the visual timeout follows renewed activity without polling and never overrides a handoff',t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  let now=0;
  const frames=[];
  const pet=createPetFocus(undefined,()=>frames.push(pet.update(online,'local',now)));
  const tick=ms=>{now+=ms;t.mock.timers.tick(ms);};
  const update=()=>pet.update(online,'local',now);
  update();
  pet.activity(false,now);
  pet.peer(now);
  assert.equal(update(),'local');
  tick(600);
  pet.activity(false,now);
  pet.peer(now);
  assert.equal(update(),'local');
  tick(300);
  assert.deepEqual(frames,['local']);
  tick(600);
  assert.deepEqual(frames,['local','peer']);
  for(const state of ['remote','receiving','paused','reset']){
    update();
    pet.activity(false,now);
    pet.peer(now);
    assert.equal(update(),'local');
    if(state==='reset')pet.reset();
    else if(state==='paused')pet.update({...online,paused:true},'local',now);
    else assert.equal(pet.update(online,state,now),state==='remote'?'peer':'local');
    tick(1000);
    assert.equal(frames.length,2,state);
  }
});
