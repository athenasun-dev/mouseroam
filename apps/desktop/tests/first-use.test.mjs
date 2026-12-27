// SPDX-License-Identifier: MPL-2.0
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {firstUse} from '../ui/first-use.mjs';
import {openStatusServer} from '../status-server.mjs';

test('a fresh pairing walks through permissions, layout, authenticated handoff and an actual delivered drop',async()=>{
  let adapter='input-monitoring';
  const status=await openStatusServer({role:'guest',platform:'mac',edge:'left',diagnostics:{adapter:()=>adapter}});
  const read=async()=> (await fetch(new URL('/snapshot',status.url))).json();
  const focus=state=>status.observe('[desktop-session] '+JSON.stringify({event:'focus',state,locked:false}));
  const guide=firstUse(), stage=async()=>guide.update(await read());
  const push=(id,state,edgeDrag=true)=>status.publishTransfer({direction:'incoming',id,edgeDrag,state});
  try{
    assert.equal(await stage(),0);
    status.publishPairing({phase:'paired'});
    assert.equal(await stage(),1);
    status.publishTrust({phase:'trusted'});
    focus('local');
    assert.equal(await stage(),2);
    adapter='ready';
    status.publishLayout({edge:'left',phase:'syncing'});
    assert.equal(guide.confirm(await read()),false);
    status.publishLayout({edge:'left',phase:'ready'});
    focus('remote');
    assert.equal(await stage(),3);
    push('old','receiving');
    assert.ok(guide.confirm(await read()));
    focus('remote');
    assert.equal(await stage(),4);
    focus('offering');
    focus('local');
    assert.equal(await stage(),4);
    focus('receiving');
    assert.equal(await stage(),5);
    push('old','completed');
    assert.equal(await stage(),5);
    for(const [id,final,drop] of [['cancel','cancelled',true],['plain','completed',false],['bad','failed',true]]){
      push(id,'receiving',drop);
      assert.equal(await stage(),5);
      push(id,final,drop);
      assert.equal(await stage(),5);
    }
    push('good','placing');
    assert.equal(await stage(),5);
    push('good','completed');
    assert.equal(await stage(),6);
    guide.close();
    assert.equal(await stage(),0);
    guide.start();
    assert.equal(await stage(),3);
    assert.ok(guide.confirm(await read()));
    focus('offline');
    assert.equal(await stage(),1);
    focus('local');
    assert.equal(await stage(),3);
    status.publishTrust({phase:'revoked'});
    assert.equal(await stage(),0);
  }finally{await status.close();}
});
