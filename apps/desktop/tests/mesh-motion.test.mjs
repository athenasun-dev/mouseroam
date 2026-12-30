// SPDX-License-Identifier: MPL-2.0
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createHash } from 'node:crypto';
import { openMotion } from '../mesh-motion.mjs';

// Deterministic artificial clock and two independent queues. No real socket,
// account, pairing, input device or system clock is used.
function pair(t, session = 'one') {
  let clock = 1;
  const tcp = [], udp = [], peers = [];
  for (const i of [0, 1]) {
    const socket = new EventEmitter();
    const addr = {port:33000+i, address:'127.0.0.1'};
    const p = {socket, addr, delivered:[], reports:[], active:true};
    socket.address = () => addr;
    socket.bind = (_, cb) => cb();
    socket.close = () => { p.closed = true; };
    socket.send = (data, port, address, done) => {
      assert.equal(port, 33001-i);
      assert.equal(address, addr.address);
      udp.push({data, i, addr});
      done(null);
    };
    p.lane = openMotion({
      tls:{localAddress:addr.address, remoteAddress:addr.address,
        exportKeyingMaterial:(_, label) => createHash('sha256').update(session+label).digest()},
      host:i === 0, control:line => tcp.push([i,line]), deliver:v => p.delivered.push(v),
      report:v => p.reports.push(v), allowed:() => p.active, now:() => clock, socketFactory:() => socket
    });
    p.write = line => { if (!p.lane.outgoing(line)) tcp.push([i,line]); };
    peers.push(p);
    t.after(() => p.lane.close());
  }
  function flush() {
    while (tcp.length) {
      const [i, line] = tcp.shift();
      const dst = peers[1-i];
      if (!dst.lane.handle(line)) {
        dst.lane.incoming(line);
        dst.delivered.push(line);
      }
    }
  }
  function inject({i, data, addr}) { peers[1-i].socket.emit('message',data,addr); }
  function all() { while (udp.length) inject(udp.shift()); }
  const [a,b] = peers;
  flush();
  all();
  function step(n) { clock += n; t.mock.timers.tick(n); }
  for (let i=0; i<3; i++) { step(150); all(); }
  for (const p of peers) assert.equal(p.reports.at(-1).transport,'udp');
  function handoff(drag = false) {
    a.write('offer right 4000' + (drag ? ' ' + '1'.repeat(32) : ''));
    flush();
    b.write('accepted');
    flush();
    b.delivered.length = 0;
  }
  handoff();
  return {a,b,tcp,udp,step,flush,inject,all,handoff};
}
const simulated = (name, run) => test(name, t => {
  t.mock.timers.enable({apis:['setInterval']});
  run(pair(t),t);
});

simulated('a later authenticated delta recovers gaps without waiting for a delayed TCP check', p => {
  const {a,b,flush,udp,inject} = p;
  a.write('move 1 2');
  flush();
  a.write('move 10 9');
  a.write('move -4 -7');
  inject(udp[2]);
  inject(udp[0]);
  inject(udp[2]);
  assert.deepEqual(b.delivered, ['move 7 4']);
  // Lose the last packet then race the click and a subsequent new segment.
  a.write('move 5 -2');
  a.write('button 0 1');
  a.write('move -2 5');
  a.write('button 0 0');
  a.write('move 4 7');
  flush();
  inject(udp[3]);
  inject(udp[4]);
  assert.deepEqual(b.delivered, ['move 7 4','move 5 -2','button 0 1','move -2 5','button 0 0','move 4 7']);
});

simulated('a packet overtaking begin cannot bypass prior ordered inputs', ({a,b,flush,all}) => {
  a.write('wheel 0 1');
  a.write('move 6 -3');
  all();
  assert.deepEqual(b.delivered, []);
  flush();
  assert.deepEqual(b.delivered, ['wheel 0 1','move 6 -3']);
});

simulated('reject modified, truncated, wrong endpoint, direction and session packets', (p,t) => {
  const {a,b,flush,udp,inject} = p;
  a.write('move 27 -7');
  flush();
  const packet = udp[0];
  assert.equal(packet.data.length,41);
  for (const index of [2,9,19,40]) {
    const data = Buffer.from(packet.data);
    data[index] ^= 32;
    inject({...packet,data});
  }
  inject({...packet,data:packet.data.subarray(0,39)});
  inject({...packet,addr:{...a.addr,port:1}});
  inject({...packet,addr:{...a.addr,address:'127.0.0.2'}});
  const other = pair(t,'two');
  other.a.write('move 5 5');
  other.flush();
  inject(other.udp[0]);
  assert.deepEqual(b.delivered, []);
  inject(packet);
  assert.deepEqual(b.delivered, ['move 27 -7']);
  b.write('return');
  flush();
  b.write('offer left 5000');
  flush();
  a.write('accepted');
  flush();
  b.write('move 1 2');
  flush();
  a.delivered.length = 0;
  inject({...packet,i:1,addr:b.addr});
  assert.deepEqual(a.delivered, []);
});

simulated('reset, revocation and disposal block pending and late input', ({a,b,flush,udp,inject}) => {
  a.write('move 1 1');
  flush();
  b.active = false;
  inject(udp[0]);
  b.lane.reset();
  b.active = true;
  inject(udp[0]);
  a.write('wheel 1 0');
  flush();
  assert.deepEqual(b.delivered, ['wheel 1 0']);
  b.lane.close();
  assert.ok(b.closed);
});

simulated('file handoff and held inputs use only ordered lines', ({a,b,flush,udp,handoff}) => {
  b.write('return');
  flush();
  handoff(true);
  a.write('move 6 4');
  a.write('button 0 0');
  a.write('move 4 1');
  flush();
  assert.equal(udp.length,0);
  assert.deepEqual(b.delivered,['move 6 4','button 0 0','move 4 1']);
});

simulated('automatic fallback flushes totals, recovers after two fresh replies and keeps order', p => {
  const {a,b,step,flush,all,udp} = p;
  assert.equal(a.reports.at(-1).lastFallback,undefined);
  a.write('move 2 -6');
  flush();
  step(1800);
  udp.length = 0;
  assert.equal(a.reports.at(-1).transport,'tcp');
  const failure = a.reports.at(-1).lastFallback;
  assert.equal(failure.reason,'timeout');
  assert.ok(Number.isSafeInteger(failure.at) && failure.at > 0);
  a.write('move 3 -4');
  flush();
  assert.deepEqual(b.delivered,['move 2 -6','move 3 -4']);
  for (let i=0; i<4; i++) { step(750); all(); }
  assert.equal(a.reports.at(-1).transport,'udp');
  assert.equal(a.reports.at(-1).fallbacks,1);
  assert.deepEqual(a.reports.at(-1).lastFallback,failure);
  a.write('move -8 0');
  flush();
  all();
  assert.deepEqual(b.delivered,['move 2 -6','move 3 -4','move -8 0']);
});

simulated('a missed reply, an absent peer probe and a socket failure have distinct fallback reasons', (p,t) => {
  p.step(1050);
  assert.equal(p.a.reports.at(-1).lastFallback.reason,'no-reply');
  const q = pair(t,'probe');
  for (let i=0; i<4; i++) {
    q.step(450);
    // Deliver A's own probes and their replies, but no probes sent by B.
    const sent = q.udp.splice(0);
    for (const packet of sent) if (packet.i === 0) q.inject(packet);
    q.all();
  }
  assert.equal(q.a.reports.at(-1).lastFallback.reason,'no-probe');
  const r = pair(t,'socket');
  r.a.socket.emit('error',new Error('synthetic'));
  assert.equal(r.a.reports.at(-1).lastFallback.reason,'blocked');
  assert.equal(r.a.reports.at(-1).fallbacks,1);
});

simulated('large cumulative catch-up stays in native limits and delayed checkpoints cannot roll back', p => {
  const {a,b,flush,step,udp,inject} = p;
  a.write('move 9999 5');
  flush();
  step(75);
  for (let n=1; n<7; n++) a.write('move 9999 5');
  inject(udp.at(-1));
  flush();
  assert.deepEqual(b.delivered, Array(7).fill('move 9999 5'));
});
