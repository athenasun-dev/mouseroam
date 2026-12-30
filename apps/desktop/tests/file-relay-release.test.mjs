// SPDX-License-Identifier: MPL-2.0
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createFileJobs } from '../file-jobs.mjs';
import { openStatusServer } from '../status-server.mjs';

const id = 'a'.repeat(32), other = 'b'.repeat(32);

test('only a local, matching, armed preview can carry a release and cancel always wins', () => {
  let allowed = true;
  const output = [];
  const jobs = createFileJobs({role:'guest', allowFiles:()=>allowed, publish(){}, sendFrame:line=>output.push(line)});
  const preview = key => jobs.onFrame('file '+JSON.stringify({
    command:'drag-preview', id:key, handoff:true, name:'photo.jpg', size:45,
    release:'remote',releaseX:200,releaseY:900
  }));
  const up = {id,release:'physical',x:-2100,y:50};
  try {
    jobs.setOnline(true);
    preview(id);
    jobs.noteDragRelease(up);
    assert.equal(jobs.nativePreview().release,undefined);
    jobs.armIncoming(id);
    for (const edit of [{id:other},{x:Infinity},{x:0.2},{y:null},{release:'cleanup'}])
      jobs.noteDragRelease({...up,...edit});
    allowed = false;
    jobs.noteDragRelease(up);
    allowed = true;
    assert.equal(jobs.nativePreview().release,undefined);
    jobs.noteDragRelease(up);
    jobs.noteDragRelease({...up,x:100});
    assert.deepEqual(jobs.nativePreview(),{id,name:'photo.jpg',size:45,handoff:true,
      release:'physical',releaseX:-2100,releaseY:50});
    jobs.noteDragRelease({id,release:'cancelled'});
    jobs.noteDragRelease(up);
    assert.equal(jobs.nativePreview().release,'cancelled');
    assert.equal(jobs.nativePreview().releaseX,undefined);
    assert.throws(()=>jobs.reserveRelay(id,'drag'),{reason:'source'});
    jobs.abandonDrag(id);
    preview(other);
    jobs.armIncoming(other);
    jobs.noteDragRelease(up);
    assert.equal(jobs.nativePreview().release,undefined);
    jobs.noteDragRelease({...up,release:'remote',id:other});
    assert.equal(jobs.nativePreview().release,'remote');
    jobs.setOnline(false);
    assert.equal(jobs.nativePreview(),null);
    assert.doesNotMatch(output.join(' '),/release|-2100|physical|remote/);
  } finally { jobs.stop(); }
});

test('drag diagnostic accepts only local fixed results, carries no content and expires on disconnect', async () => {
  const hub = await openStatusServer({platform:'windows',role:'guest',edge:'left'});
  const send = async (data,headers={}) => (await fetch(hub.url+'native-drag-diagnostic',{
    method:'POST',headers:{'X-CrossScreen-Native':'1','Content-Type':'application/json',...headers},
    body:JSON.stringify(data)
  })).status;
  const read = async () => (await (await fetch(hub.url+'snapshot')).json()).dragCheck;
  try {
    assert.equal(await send({reason:'direct'}),409);
    hub.observe('[desktop-session] {"event":"focus","state":"local"}');
    assert.equal(await send({reason:'direct'},{'X-CrossScreen-Native':'0'}),403);
    assert.equal(await send({reason:'direct'},{Origin:new URL(hub.url).origin}),403);
    for (const invalid of [{reason:'photo.jpg'},{reason:'direct',id},{reason:['direct']},{}])
      assert.equal(await send(invalid),400);
    for (const reason of ['direct','preparing','cancelled','no-release','unknown-target',
                          'partial','unavailable','full','rejected','accepted']) {
      assert.equal(await send({reason}),202);
      const item = await read();
      assert.deepEqual(item,{reason,at:item.at});
      assert.ok(Number.isSafeInteger(item.at));
    }
    hub.observe('[desktop-session] {"event":"focus","state":"offline"}');
    assert.equal(await read(),undefined);
  } finally { hub.close(); }
});
