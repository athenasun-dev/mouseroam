// SPDX-License-Identifier: MPL-2.0
// No real hooks or desktop input. Exercises the Rust session and process generations.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

const self=fileURLToPath(import.meta.url);
const id=n=>String(n).repeat(32);
if (process.argv[2]==='fixture') {
  console.error('fixture pid '+process.pid);
  let checked = false;
  console.log('ready');
  createInterface({input:process.stdin}).on('line',line=>{
    console.error('fixture '+line);
    const [cmd,,ticket]=line.split(' ');
    if (cmd==='group-jump') console.log('screen-lock 1');
    if (cmd==='recover-control') {
      if (ticket===id(6) && checked) return;
      checked = true;
      console.log('input-result '+ticket+(ticket===id(2)?' held':' clear'));
      if (ticket===id(3)) console.log('offer right 9999'); // obsolete generation
    }
    // Simulate the existing adapter's three loss-of-access paths. The
    // receiving Mac can decline or return, the sending Mac leaves.
    if (cmd==='offer') console.log(line==='offer left 4331' ? 'return' :
      line==='offer left 4334' ? 'accepted-locked' : 'accepted');
    if (line==='move 91 26') console.log('return');
    if (line==='jump-local') console.log('offer right 4333');
    if (line==='accepted') console.log('leave');
  });
} else {
  const binary=process.env.CROSSSCREEN_SESSION_BIN || fileURLToPath(new URL('../target/debug/crossscreen-session',import.meta.url));
  const child=spawn(binary,[process.execPath,self,'fixture'],{env:{...process.env,
    CROSSSCREEN_MANAGED_CONTROL:'1',CROSSSCREEN_MANAGED_LAYOUT:'1'}});
  const exited=once(child,'exit');
  let log='',wire='';
  child.stderr.on('data',data=>log+=data);
  child.stdout.on('data',data=>wire+=data);
  const send=line=>child.stdin.write(line+'\n');
  async function wait(test,message) {
    for(let i=0;i<240;i++) {
      if(test())return;
      await delay(20);
    }
    assert.fail(message);
  }
  const started=()=>[...log.matchAll(/fixture pid (\d+)/g)].map(match=>match[1]);
  const result=async(n,cmd='recover',outcome='clear')=>{
    send('input-control '+cmd+' '+id(n));
    await wait(()=>wire.includes('input-result '+id(n)+' '+outcome),'missing result '+n);
  };
  try {
    await wait(()=>wire.includes('ready'),'not ready');
    const geometry='layout-spans right 0 800 0 0 1280 800 0 800';
    send('online');
    send('primary-control free');
    send('layout-edge right '+id(8));
    send(geometry);
    send('edge-policy 1');
    send('cursor-locator 1');
    send('cursor-locator 0');
    send('history-key 4 25 0 0 0');
    send('group-jump');
    await wait(()=>log.includes('"locked":true'),'screen lock missing');
    await result(1);
    assert.match(log,/fixture recover-control 1 /);
    await result(2,'restart','held');
    assert.equal(started().length,1,'true held key must prevent replacement');
    await result(3,'restart');
    const pids=started();
    assert.equal(pids.length,2);
    assert.notEqual(pids[0],pids[1]);
    const after=log.split('fixture pid '+pids[1])[1];
    for(const line of ['layout-edge right',geometry,'edge-policy 1','cursor-locator 0','history-key 4 25 0 0 0','online','recover-control 1'])
      assert.ok(after.includes('fixture '+line),line);
    assert.ok(!after.includes('fixture cursor-locator 1'), 'stale locator value replayed');
    assert.ok(!wire.includes('cursor-locator'), 'local locator preference leaked');
    assert.ok(!wire.includes('offer right 9999'));
    send('input-control return');
    send('input-control pause');
    send('input-pause 1');
    send('cursor-locator 1 ring');
    send('cursor-locator 1 unknown');
    send('cursor-locator 0 black');
    await result(4,'restart');
    const next=log.split('fixture pid ').at(-1);
    assert.ok(next.includes('local-paused 1') && next.includes('peer-paused 1'));
    const locatorLines=text=>text.split('\n').filter(line=>line.startsWith('fixture cursor-locator '));
    assert.deepEqual(locatorLines(next),['fixture cursor-locator 1 ring']);
    assert.doesNotMatch(log,/fixture cursor-locator (?:1 unknown|0 black)/);
    send('input-control resume');
    send('input-pause 0');
    send('offer left 4567');
    await wait(()=>wire.includes('accepted'),'post-restart handoff missing');
    await result(5);
    assert.ok(wire.includes('return\n'));
    send('move 15 27');
    await result(7);
    assert.ok(!log.includes('fixture move 15 27'),'late input delivered');
    const count=line=>wire.split('\n').filter(s=>s===line).length;
    const declines=count('return'), arrivals=count('accepted'), departures=count('leave');
    send('offer left 4331');
    await wait(()=>count('return')===declines+1,'permission loss before ACK did not return focus');
    assert.equal(count('accepted'),arrivals);
    send('offer left 4332');
    await wait(()=>count('accepted')===arrivals+1,'restored target cannot accept a new offer');
    send('move 91 26');
    await wait(()=>count('return')===declines+2,'revoked target retained focus');
    send('move 92 27');
    send('key 6 1');
    send('jump-local');
    await wait(()=>wire.includes('offer right 4333\n'),'restored source cannot initiate handoff');
    send('accepted');
    await wait(()=>count('leave')===departures+1,'revoked source retained control');
    assert.doesNotMatch(log,/fixture (?:move 92 27|key 6 1)\n/);
    send('offer left 4334');
    await wait(()=>count('accepted-locked')===1,'private lock acceptance missing');
    send('move 91 26');
    await wait(()=>count('return')===declines+3,'locked control did not return');
    send('accepted-locked');
    await result(8);
    assert.ok(!log.includes('fixture accepted-locked'), 'peer must not assert private lock acceptance');
    assert.equal(started().length,3,'permission changes must not replace the adapter');
    console.log('PASS: pre-ACK loss, active target return, stale input rejection and active source leave on one connection');
    send('cursor-locator 1 oddWhite');
    await result(6,'restart');
    assert.equal(started().length,4,'unresponsive adapter was not replaced');
    assert.deepEqual(locatorLines(log.split('fixture pid ').at(-1)),['fixture cursor-locator 1 oddWhite']);
    assert.ok(!wire.includes('cursor-locator'),'local locator styles leaked');
    console.log('PASS: restart preserves lock, pauses, geometry and settings, rejects stale input and held-key replacement');
  } finally {
    child.stdin.end();
    const [code]=await exited;
    assert.equal(code,0);
  }
}
