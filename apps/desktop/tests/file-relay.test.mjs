// SPDX-License-Identifier: MPL-2.0
import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as flush } from 'node:timers/promises';
import { createFileRelay } from '../file-relay.mjs';

function fixture() {
  let allowed = true, time = 0, chosen;
  const calls = [], gates = new Map(), claims = new Set(), closed = [];
  const key = n => String(n).padStart(32,'0');
  const clipboard = () => ({id:chosen,name:'example.txt',size:24});
  const jobs = {
    clipboardState: () => ({file:clipboard()}),
    reserveRelay(id) {
      assert(!claims.has(id));
      claims.add(id);
      return {
        selection:{id,descriptor:clipboard()},
        valid:()=>true,
        close() { closed.push(id); gates.get(id)?.reject(new Error('cancelled')); },
        complete() { closed.push(id); }
      };
    }
  };
  const cache = {
    async prepare(files, receive, current, selection, options) {
      const {id} = selection;
      assert.equal(options.relay,true);
      assert(current());
      calls.push(id);
      options.progress(10,24);
      return new Promise((resolve,reject) => gates.set(id,{resolve,reject}));
    },
    async verified(item) { return [item.id]; }
  };
  const queue = createFileRelay(cache,()=>allowed,()=>time);
  return {queue,key,calls,closed,claims,
    start:(n,ctrl=new AbortController())=>queue.prepare(key(n),'clipboard',jobs,ctrl.signal),
    press(n) { chosen=key(n);queue.press({id:chosen,sequence:n},jobs); },
    done:n=>gates.get(key(n)).resolve([key(n)]),
    fail:n=>gates.get(key(n)).reject(new Error('interrupted')),
    tick(ms) { time+=ms;queue.sweep(); },
    revoke() { allowed=false;queue.sweep(); }
  };
}

test('two active batches, FIFO waiting, duplicate presses reuse only their own result',async()=>{
  const {queue,start,calls,key,done} = fixture();
  const first=start(1), second=start(2), third=start(3), duplicate=start(1), fourth=start(4);
  assert.deepEqual(calls,[key(1),key(2)]);
  assert.match(queue.states(),new RegExp(key(3)+' queued -1'));
  assert.match(queue.states(),new RegExp(key(2)+' preparing 41'));
  done(2);
  assert.deepEqual(await second,[key(2)]);
  assert.deepEqual(calls,[key(1),key(2),key(3)]);
  done(1);
  assert.deepEqual(await first,await duplicate);
  assert.deepEqual(await start(1),[key(1)]);
  done(4);
  done(3);
  assert.deepEqual(await Promise.all([third,fourth]),[[key(3)],[key(4)]]);
  assert.equal(calls.length,4);
});

test('ten batches stay available, admission warned once and no eleventh reservation',async()=>{
  const {queue,press,start,key,claims,tick} = fixture();
  for(let n=1;n<=11;n++) press(n);
  assert.equal(claims.size,10);
  const events=queue.presses();
  assert.equal(events.at(-1).full,true);
  assert.equal(events.at(-1).sequence,11);
  assert.deepEqual(queue.presses(),[]);
  await assert.rejects(start(11),{reason:'busy'});
  queue.cancel(key(1));
  press(12);
  assert.equal(queue.presses()[0].full,false);
  tick(11_000);
  assert.match(queue.states(),/expired/);
  tick(3100);
  assert.equal(queue.states(),'');
});

test('aborting a reader leaves its duplicate active, cancellation releases exactly one slot',async()=>{
  const {queue,start,key,calls,done}=fixture();
  const reader=new AbortController();
  const one=start(1,reader), same=start(1), two=start(2), three=start(3);
  reader.abort();
  queue.cancel(key(2));
  await assert.rejects(two,{reason:'cancelled'});
  await flush();
  assert.equal(calls.at(-1),key(3));
  done(1);done(3);
  await assert.rejects(one,{reason:'cancelled'});
  assert.deepEqual(await same,[key(1)]);
  await three;
});

test('retry is explicit and trust loss expires ready, active and waiting tasks',async()=>{
  const {queue,start,key,calls,done,fail,revoke}=fixture();
  const a=start(1);
  fail(1);
  await assert.rejects(a,/interrupted/);
  assert.match(queue.states(),/failed/);
  const retry=start(1);
  done(1);
  await retry;
  assert.deepEqual(calls,[key(1),key(1)]);
  const active=[start(2),start(3),start(4)];
  revoke();
  await Promise.all(active.map(job=>assert.rejects(job)));
  await assert.rejects(start(1));
  await flush();
  assert.equal(queue.states().match(/expired/g)?.length,4);
  assert.doesNotMatch(queue.states(),/ready|preparing|queued/);
  assert.equal(calls.length,4);
});
