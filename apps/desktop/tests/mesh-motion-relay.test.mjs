// SPDX-License-Identifier: MPL-2.0
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { Socket as Datagram } from 'node:dgram';
import { once } from 'node:events';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { createServer } from 'node:net';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import tls from 'node:tls';
import { fileURLToPath } from 'node:url';

const self = fileURLToPath(import.meta.url);
const address = '127.0.0.1';
const actions = {
  left: ['offer left 5000'],
  right: ['offer right 5000'],
  accept: ['accepted'],
  locked: ['accepted-locked'],
  forward: ['move 13 -5'],
  backward: ['move -7 4'],
  // A single adapter write intentionally races the UDP movement and the
  // reliable control boundary. Dragging and held keys must stay reliable.
  clickDragKey: ['move 11 8', 'button 0 1', 'move -2 6', 'button 0 0',
    'key 4 1', 'move 3 -5', 'key 4 0', 'wheel 0 -1'],
  leave: ['leave'],
  return: ['return'],
};

function adapter() {
  // Only this synthetic adapter interprets a local IPC command as a step.
  // No real keyboard, mouse or clipboard is involved.
  createInterface({input:process.stdin}).on('line', line => {
    const step = /^history-paste (\d+)$/.exec(line);
    if (step) process.stdout.write(Object.values(actions)[Number(step[1])].join('\n')+'\n');
    else console.error('fixture '+line);
  });
  console.log('ready');
}

async function relay() {
  // The two real peers read ephemeral identities delivered by private IPC.
  // Neither a private key nor a pairing record is written to disk or argv.
  const [{pair, block}] = await once(process, 'message');
  const read = fs.readFileSync;
  fs.readFileSync = (path, ...args) => path === 'fixture-pair' ? JSON.stringify(pair) : read(path, ...args);
  syncBuiltinESMExports();

  // Observe only our synthetic input lines, never TLS handshake or auth data.
  function watch(socket) {
    const write = socket.write;
    socket.write = function (data, ...args) {
      if (data === 'accepted\n' || data === 'accepted-locked\n') {
        process.send({type:'fixture:accept', line:data.trim()});
      }
      if (typeof data === 'string' && /^(?:move|button|key|wheel) -?\d+ -?\d+\n$/.test(data)) {
        process.send({type:'fixture:tcp', line:data.trim()});
      }
      return write.call(this, data, ...args);
    };
  }
  const {connect, createServer} = tls;
  tls.createServer = (...args) => createServer(...args).prependOnceListener('secureConnection', watch);
  tls.connect = (...args) => {
    const socket = connect(...args);
    return socket.prependOnceListener('secureConnect', () => watch(socket));
  };
  let dropping = block, holding = false;
  const delayed = [];
  process.on('message', event => {
    if (event.type === 'fixture:drop') dropping = true;
    if (event.type === 'fixture:restore') dropping = false;
    if (event.type === 'fixture:hold') holding = true;
    if (event.type === 'fixture:release') {
      holding = false;
      for (const deliver of delayed.splice(0)) deliver();
    }
  });
  const send = Datagram.prototype.send;
  Datagram.prototype.send = function (...args) {
    process.send({type:'fixture:udp', dropping, holding});
    if (!dropping && !holding) return send.apply(this, args);
    const callback = typeof args.at(-1) === 'function' ? args.pop() : null;
    if (holding && delayed.length < 8) {
      args[0] = Buffer.from(args[0]);
      delayed.push(() => send.call(this, ...args, error => process.send({type:'fixture:sent', ok:!error})));
    }
    if (callback) setImmediate(callback, null, args[0].length);
  };
  await import('../../../prototypes/dual-device-native/relay/peer.mjs');
}

async function connect(t, {block = false, legacy = false} = {}) {
  const {makeIdentity} = await import('../pairing.mjs');
  const pair = await makeIdentity();
  const reservation = createServer().listen(0, address);
  await once(reservation, 'listening');
  const port = String(reservation.address().port);
  await new Promise(resolve => reservation.close(resolve));

  function start(role, identity) {
    const managed = !(legacy && role === 'guest');
    const child = fork(self, [role, 'fixture-pair', address, port, process.execPath, self, 'adapter'], {
      execArgv: [], stdio:['ignore','ignore','pipe','ipc'],
      env:{...process.env, CROSSSCREEN_MANAGED_CONTROL:managed ? '1' : '0', MOUSEROAM_PAIR_PIPE:'0'},
    });
    const closed = once(child,'exit');
    t.after(async () => {
      if (child.connected) child.send({type:'trust:disconnect', notify:false}, () => {});
      const stop = setTimeout(() => child.kill('SIGKILL'), 2500).unref();
      const [code, signal] = await closed;
      clearTimeout(stop);
      assert.equal(code, 0, role+' stopped with '+(signal ?? code));
    });
    const lines = [], tcp = [], events = [], expected = ['online'];
    createInterface({input:child.stderr}).on('line', line => {
      if (line.startsWith('fixture ')) lines.push(line.slice(8));
    });
    child.on('message', event => {
      if (event.type === 'fixture:tcp') tcp.push(event.line);
      else events.push(event);
    });
    child.send({pair:identity, block});
    async function wait(check, description) {
      const end = performance.now()+6000;
      while (!check()) {
        assert.ok(child.exitCode === null && performance.now() < end,
          role+' missing '+description+' ('+events.map(e => e.result ?? e.transport ?? e.type).join(', ')+')');
        await delay(5, undefined, {signal:t.signal});
      }
    }
    return {
      child, events, tcp, lines, expected, wait,
      link:(transport, ...reasons) => wait(() => events.some(e => e.type === 'pointer:link' &&
        e.transport === transport && (!reasons.length || reasons.includes(e.reason))), transport+' '+reasons.join('/')),
      async send(action, target) {
        const index = Object.keys(actions).indexOf(action);
        assert.ok(index >= 0);
        target.expected.push(...(action === 'locked' ? actions.accept : actions[action]));
        child.send({type:'input:local', line:'history-paste '+index});
        await target.wait(() => target.lines.length >= target.expected.length, action);
        assert.deepEqual(target.lines, target.expected);
      },
    };
  }
  const host = start('host', pair);
  await host.wait(() => host.events.some(e => e.check === 'transport' && e.result === 'listening'), 'listener');
  const guest = start('guest', {cert:pair.cert, token:pair.token});
  for (const peer of [host,guest]) {
    await peer.wait(() => peer.events.some(e => e.type === 'file:online') && peer.lines.includes('online'), 'online');
    assert.ok(peer.events.some(e => e.check === 'pairing' && e.result === 'verified'));
  }
  return {host, guest};
}

if (process.argv[2] === 'adapter') adapter();
else if (['host','guest'].includes(process.argv[2])) await relay();
else {
  test('two TLS relays negotiate UDP, preserve click and key order, switch direction and disconnect', async t => {
    const {host, guest} = await connect(t);
    await Promise.all([host.link('udp','ready'), guest.link('udp','ready')]);
    for (const [source, target, edge, move] of [[host,guest,'right','forward'],[guest,host,'left','backward']]) {
      await source.send(edge, target);
      await target.send('accept', source);
      const before = source.events.filter(e => e.type === 'fixture:udp').length;
      await source.send(move, target);
      assert.ok(source.events.filter(e => e.type === 'fixture:udp').length > before);
      assert.deepEqual(source.tcp, []);
      await source.send('clickDragKey', target);
      assert.deepEqual(source.tcp, actions.clickDragKey.slice(1));
      if (source === host) await source.send('leave', target);
      else await target.send('return', source);
    }
    guest.child.send({type:'trust:disconnect', notify:false});
    await host.wait(() => host.events.some(e => e.type === 'file:offline') && host.lines.includes('offline'), 'offline');
    assert.deepEqual(host.lines, [...host.expected, 'offline']);
  });

  test('the next handoff ignores old UDP movement already settled at the click boundary', async t => {
    const {host, guest} = await connect(t);
    await Promise.all([host.link('udp'), guest.link('udp')]);
    await host.send('right', guest);
    await guest.send('accept', host);
    host.child.send({type:'fixture:hold'});
    await host.send('clickDragKey', guest);
    assert.ok(host.events.some(e => e.type === 'fixture:udp' && e.holding));
    assert.deepEqual(host.tcp, actions.clickDragKey.slice(1));
    await host.send('leave', guest);
    await host.send('right', guest);
    await guest.send('accept', host);
    host.child.send({type:'fixture:release'});
    await host.wait(() => host.events.some(e => e.type === 'fixture:sent' && e.ok), 'late datagram');
    await host.send('backward', guest);
    await host.send('leave', guest);
    assert.deepEqual(host.tcp, actions.clickDragKey.slice(1));
  });

  test('locked adapter acceptance stays local and forces reliable movement throughout that handoff', async t => {
    const {host, guest} = await connect(t);
    await Promise.all([host.link('udp'), guest.link('udp')]);
    await guest.send('left', host);
    await host.send('locked', guest);
    assert.deepEqual(host.events.filter(e => e.type === 'fixture:accept').map(e => e.line), ['accepted']);
    await guest.send('forward', host);
    await guest.send('clickDragKey', host);
    await guest.send('backward', host);
    await guest.send('leave', host);
    assert.deepEqual(guest.tcp, [...actions.forward, ...actions.clickDragKey, ...actions.backward]);
  });

  test('one-way UDP loss preserves the tail, falls back to TCP and recovers without another handoff', async t => {
    const {host, guest} = await connect(t);
    await Promise.all([host.link('udp'), guest.link('udp')]);
    await host.send('right', guest);
    await guest.send('accept', host);
    await host.send('forward', guest);
    host.child.send({type:'fixture:drop'});
    await host.send('backward', guest);
    assert.ok(host.events.some(e => e.type === 'fixture:udp' && e.dropping));
    await host.link('tcp', 'timeout', 'degraded', 'blocked');
    const fallback = host.events.findLast(e => e.type === 'pointer:link').lastFallback;
    assert.ok(fallback.at > 0 && ['timeout','no-reply','no-probe','blocked'].includes(fallback.reason));
    await host.send('clickDragKey', guest);
    assert.deepEqual(host.tcp.slice(-actions.clickDragKey.length), actions.clickDragKey);
    const reliable = [...host.tcp];
    host.child.send({type:'fixture:restore'});
    await host.wait(() => host.events.findLast(e => e.type === 'pointer:link')?.transport === 'udp', 'UDP recovery');
    assert.deepEqual(host.events.findLast(e => e.type === 'pointer:link').lastFallback,fallback);
    await host.send('forward', guest);
    await host.send('leave', guest);
    assert.deepEqual(host.tcp, reliable);
  });

  for (const scenario of ['blocked','legacy']) {
    test('two TLS relays preserve both directions over TCP with '+scenario+' UDP negotiation', async t => {
      const {host, guest} = await connect(t, {block:scenario === 'blocked', legacy:scenario === 'legacy'});
      if (scenario === 'blocked') await host.link('tcp', 'timeout', 'blocked');
      else await host.link('tcp', 'legacy');
      assert.equal(host.events.some(e => e.type === 'fixture:udp'), scenario === 'blocked');
      for (const [source, target, edge] of [[host,guest,'left'],[guest,host,'right']]) {
        await source.send(edge, target);
        await target.send('accept', source);
        await source.send('forward', target);
        await source.send('clickDragKey', target);
        await source.send('leave', target);
        assert.deepEqual(source.tcp, [...actions.forward, ...actions.clickDragKey]);
        assert.ok(!source.events.some(e => e.type === 'pointer:link' && e.transport === 'udp'));
      }
    });
  }
}
