// SPDX-License-Identifier: MPL-2.0
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomBytes, randomInt, createHash } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makeIdentity, createPairing } from '../pairing.mjs';
import { listenGroup, joinGroup, memberId } from '../group-transport.mjs';
import { createGroupSession } from '../group-session.mjs';
import { listenResumableFile, connectResumableFile } from '../file-channel.mjs';

const address = '127.0.0.1';
const id = () => randomBytes(16).toString('hex');
const screen = [[0,0,1920,1080]];
async function until(check) {
  for(let i=0;i<200;i++) {
    const value = check();
    if (value) return value;
    await delay(10);
  }
  assert.fail('Timeout waiting for group event');
}

// A port assigned by listen(0) says nothing about port + 1. Other tests and
// even our own guest connections can use the adjacent ephemeral source port
// while the enrollment server is closed between two invitations.
async function listenWithPairingPort(options) {
  for (let i=0; i<16; ++i) {
    const port=2*randomInt(6500,9500);
    const neighbor=createServer().listen(port+1,address);
    try {
      await once(neighbor,'listening');
      return await listenGroup({...options,port});
    } catch (error) {
      if (error.code!=='EADDRINUSE') throw error;
    } finally {
      if (neighbor.listening) await new Promise(resolve=>neighbor.close(resolve));
    }
  }
  assert.fail('No free pair of loopback test ports');
}

test('pairing details wait for the live listener and never succeed on a blocked port', async () => {
  const identity=await makeIdentity();
  const network=await listenWithPairingPort({address,identity,lookup:()=>null,receive(){}});
  const phases=[];
  let duringBind;
  const host=createPairing({address,port:network.port,role:'host',hostIdentity:identity,
    publish:state=>phases.push(state.phase),commit(){},generateCode(){
      // A group host already has its identity. This tick runs after listen()
      // starts, before 'listening', without relying on a wall-clock delay.
      queueMicrotask(()=>{
        duringBind=host.request({action:'details'}).then(()=> 'ready',error=>error.reason);
      });
      return String(randomInt(1_000_000)).padStart(6,'0');
    }});
  const blocker=createServer().listen(network.port+1,address);
  try {
    await once(blocker,'listening');
    await host.enable();
    assert.equal(await duringBind,'unreachable');
    assert.deepEqual(phases,['starting','failed']);
    await new Promise(resolve=>blocker.close(resolve));
    await host.enable();
    assert.equal(await duringBind,'ready');
    assert.deepEqual(phases,['starting','failed','starting','listening']);
    host.close();
    await assert.rejects(host.request({action:'details'}),{reason:'busy'});
  } finally {
    if (blocker.listening) blocker.close();
    host.close();
    await network.close();
  }
});

test('2/4/8 authenticated connections, isolated credentials, capacity, rejoin and revocation', async () => {
  const identity = await makeIdentity();
  const records = new Map();
  const guests = [];
  const links = [];
  const host = id();
  const sessions = new Map();
  const received = [];
  const group = createGroupSession({host,deliver(to,msg) {
    if (to === host) received.push(msg);
    else network.send(to,msg);
  }});
  group.attach(host,screen,[0,0]);
  const network = await listenWithPairingPort({address,identity,lookup: key => records.get(key),
    connected(key) { group.attach(key,screen,[1920 * (guests.findIndex(g => memberId(g) === key)+1),0]); },
    disconnected: key => group.detach(key),
    receive(key,msg) { if (msg.type === 'accept') group.accept(key,msg.ticket); }});
  let clock = 0;
  const enrollment = createPairing({address,role:'host',port:network.port,hostIdentity:identity,
    nowMs: () => clock, publish() {}, commit(pair) { records.set(memberId(pair),pair); }});
  async function connect(pair) {
    const inbox = [];
    const link = await joinGroup({ address,port:network.port,pair,receive: msg => {
      inbox.push(msg);
      if (msg.type === 'prepare') link.send({type:'accept', ticket:msg.ticket});
    }});
    sessions.set(memberId(pair), inbox);
    links.push(link);
  }
  try {
    for (let i=0;i<8;i++) {
      const client = createPairing({address,role:'guest',port:network.port,publish(){},prepare(){},
        commit(pair) { guests.push(pair); }});
      try {
        await enrollment.enable();
        const details = await enrollment.request({action:'details'});
        if (!i) {
          clock += 300001;
          await assert.rejects(client.request({action:'join',...details}),{reason:'invalid-code'});
          const next = await enrollment.request({action:'refresh'});
          assert.notEqual(next.code,details.code);
          await assert.rejects(client.request({action:'join',...details}),{reason:'invalid-code'});
          await client.request({action:'join',...next});
        } else await client.request({action:'join',...details});
        if (i===7) { await assert.rejects(connect(guests[i]), /full/); break; }
        await connect(guests[i]);
        assert.equal(network.members().length,i+1);
        const key = memberId(guests[i]);
        assert.ok(group.jump(host,key));
        await until(() => group.state().focus === key);
        const message = id();
        group.input(host,group.state().generation,message);
        await until(() => sessions.get(key).some(msg => msg.payload === message));
        assert.equal([...sessions.values()].flat().filter(msg => msg.payload === message).length,1);
      } finally { client.close(); }
    }
    await assert.rejects(connect(guests[0]), /duplicate/);
    const lost = memberId(guests[6]);
    network.disconnect(lost);
    await until(() => group.state().focus === host);
    await connect(guests[6]);
    assert.equal(group.state().focus,host);
    records.delete(lost);
    network.disconnect(lost);
    await until(() => network.members().length === 6);
    await assert.rejects(connect(guests[6]),/not authorized/);
    await connect(guests[7]);
    assert.equal(network.members().length,7);
  } finally {
    enrollment.close();
    for (const link of links) link.close();
    await network.close();
  }
});

test('seams, double push, stale focus, clipboard scope, task and peer isolation', () => {
  const [host,b,c,d] = [id(),id(),id(),id()];
  const events = [];
  let clock = 0;
  const group = createGroupSession({host, now:()=>clock, deliver:(to,msg) => events.push({to,...msg})});
  for (const [i,key] of [host,b,c,d].entries()) group.attach(key,screen,[i*1920,i*100]);
  const edge = {edge:'right',monitor:0,along:50,generation:0,stroke:0};
  assert.equal(group.edge(host,edge),false);
  edge.along=540;
  assert.equal(group.edge(host,edge,{doublePush:true}),false);
  assert.equal(group.edge(host,edge,{doublePush:true}),false);
  assert.ok(group.edge(host,{...edge,stroke:1},{doublePush:true}));
  const first = events.at(-1);
  assert.deepEqual(first.point,[0,440]);
  assert.equal(group.accept(c,first.ticket),false);
  assert.ok(group.accept(b,first.ticket));
  assert.equal(group.input(host,0,'stale'),false);
  assert.ok(group.edge(b,{...edge,generation:1}));
  assert.ok(group.accept(c,events.at(-1).ticket));
  group.detach(d);
  assert.equal(group.state().focus,c);
  const item = {id:id(), kind:'text',body:Buffer.from('private'),target:b};
  assert.ok(group.copy(c,item));
  assert.equal(group.copy(c,item),false);
  assert.equal(group.history(host).length,0);
  assert.equal(group.history(b).length,1);
  assert.equal(group.copy(c,{...item,id:id(),sensitive:true}),false);
  assert.equal(group.copy(c,{...item,id:id(),target:d}),false);
  assert.ok(group.clear(host));
  assert.equal(group.history(b).length,0);
  const ticket = group.authorize(b,c,item.id);
  assert.equal(group.begin(host,ticket,item.id),false);
  assert.ok(group.begin(c,ticket,item.id));
  assert.equal(group.begin(c,ticket,item.id),false);
  group.detach(c,true);
  assert.equal(group.state().transfers,0);
  assert.equal(group.state().focus,host);
  assert.ok(group.jump(host,b));
  clock+=501;
  assert.equal(group.accept(b,events.at(-1).ticket),false);
  assert.equal(group.state().focus,host);
});

test('eight simulated devices transfer independent files on all 56 directed paths', async () => {
  const devices = await Promise.all(Array.from({length:8},async () => ({
    id:id(), identity:await makeIdentity(), directory:await mkdtemp(join(tmpdir(),'crossscreen-group-')),
  })));
  const group = createGroupSession({host:devices[0].id,deliver(){}});
  devices.forEach((d,index) => group.attach(d.id,screen,[index*1920,0]));
  let total = 0;
  for (const from of devices) for (const to of devices) {
    if (from===to) continue;
    const task = id();
    const ticket = group.authorize(from.id,to.id,task);
    assert.ok(group.begin(to.id,ticket,task));
    const payload = randomBytes(32768);
    const offer = {name:task+'.bin',size:payload.length,sha256:createHash('sha256').update(payload).digest('hex')};
    const options = {address,ticket,offer,signal:AbortSignal.timeout(5000),maxBytes:payload.length};
    const token = randomBytes(32).toString('hex');
    const listener = await listenResumableFile({...options,pair:{...from.identity,token},async verifySource(){},
      async read(offset,length){return payload.subarray(offset,offset+length);}});
    const stored = await connectResumableFile({...options, pair:{cert:from.identity.cert,token},
      directory:to.directory, port:listener.port});
    await listener.result;
    assert.equal(stored.bytes,payload.length);
    assert.deepEqual(await readFile(join(to.directory,offer.name)),payload);
    assert.ok(group.complete(to.id,ticket));
    total++;
  }
  assert.equal(total,56);
});
