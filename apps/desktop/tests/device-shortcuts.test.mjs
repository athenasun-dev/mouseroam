// SPDX-License-Identifier: MPL-2.0
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {mkdtemp} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {deviceShortcuts,validJumpKeys} from '../device-shortcuts.mjs';
import {defaultBinding} from '../ui/history-shortcut.mjs';
import {openPreferences} from '../preferences.mjs';

const other='f'.repeat(32),a='e'.repeat(64),b='d'.repeat(64);
const assignment={id:'first',key:13,mask:5};
test('reject invalid or conflicting device shortcuts including reserved system and screen controls',()=>{
  const valid=keys=>validJumpKeys({binding:a,keys});
  assert.ok(valid([assignment]));
  for(const keys of [[null],[{}],[{...assignment,id:'0'}],[assignment,{...assignment,id:other}],
    [assignment,{...assignment,key:14}],[{...assignment,key:61,mask:4}],
    [{...assignment,key:63,mask:7}],[{...assignment,key:30,mask:7}],[{...assignment,key:26,mask:8}]]){
    assert.ok(!valid(keys));
  }
});
test('local shortcut uses stable membership, rejects stale handles and cannot follow another pairing', async()=>{
  const path=join(await mkdtemp(join(tmpdir(),'mr-jump-')),'isolated.json');
  let binding=a, shortcuts, online=['first',other], line;
  const hits=[];
  const start=async()=>{
    const preferences=await openPreferences({path,defaults:{historyBinding:defaultBinding()},apply:()=>shortcuts.update()});
    shortcuts=deviceShortcuts({preferences,binding:()=>binding,member:id=>id===other || id==='first',
      enabled:id=>online.includes(id),send:value=>line=value,jump:id=>hits.push(id)});
    return preferences;
  };
  const prefs=await start();
  const scope=shortcuts.read().scope;
  const save=(id,chord)=>shortcuts.save({id,scope,chord});
  await assert.rejects(save('first',{mask:4,key:25}));
  await assert.rejects(save('hub',{mask:5,key:13}));
  await save('first',assignment);
  const old=line.split(' ').at(-1);
  assert.equal(shortcuts.trigger(old),true);
  await assert.rejects(save(other,assignment));
  await assert.rejects(prefs.set('historyBinding',{mask:5,key:13,winV:false}));
  online=[other];
  assert.equal(shortcuts.trigger(old),false);
  assert.equal(line,'jump-keys 0');
  online=[other,'first'];
  shortcuts.update();
  assert.equal(shortcuts.trigger(old),false);
  assert.equal(shortcuts.trigger(line.split(' ').at(-1)),true);
  assert.deepEqual(hits,['first','first']);
  await start();
  assert.deepEqual(shortcuts.read().keys,[assignment]);
  binding=b;
  assert.deepEqual(shortcuts.read().keys,[]);
  await assert.rejects(save('first',assignment));
  binding=a;
  await save('first',null);
  assert.deepEqual(shortcuts.read().keys,[]);
});
