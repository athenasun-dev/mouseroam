// SPDX-License-Identifier: MPL-2.0
import assert from 'node:assert/strict';
import http from 'node:http';
import { test } from 'node:test';
import { openStatusServer } from '../status-server.mjs';
import { createDiagnostics } from '../diagnostics.mjs';

async function subscribe(hub, native = false) {
  const response = await fetch(hub.url+'events',{headers:native ? {'X-CrossScreen-Native':'1'} : {}});
  assert.ok(response.ok);
  const input = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = '';
  async function next() {
    while (!buffer.includes('\n\n')) {
      const chunk = await input.read();
      assert.equal(chunk.done, false);
      buffer += chunk.value;
    }
    const end = buffer.indexOf('\n\n');
    const event = JSON.parse(buffer.slice(6, end));
    buffer = buffer.slice(end + 2);
    return event;
  }
  return { next, cancel: () => input.cancel() };
}

test('permission changes refresh the local view without requiring focus or transfer activity',async () => {
  const diagnostics=createDiagnostics({role:'guest',address:'127.0.0.1'});
  const hub=await openStatusServer({platform:'mac',role:'guest',diagnostics,trust:{initial:{phase:'trusted'}}});
  const ui=await subscribe(hub);
  try {
    await ui.next();
    hub.publishAdapter('input-monitoring');
    hub.publishAdapter('stopped');
    hub.publishAdapter('not-an-authority');
    hub.publishAdapter('accessibility');
    hub.publishAdapter('ready');
    for (const expected of ['input-monitoring','accessibility','ready']) {
      const view=await ui.next();
      assert.equal(view.trial.input,expected);
      assert.equal(view.trust.phase,'trusted');
    }
  } finally {await ui.cancel();hub.close();}
});

test('pairing scope follows saved master and directional switches without exposing private settings',async t=>{
  const types=['text','image','file'];
  const saved={receiveDirectory:'/private-fixture',clipboardFileRefs:{entries:['private-fixture']}};
  for(const kind of types) for(const suffix of ['','Send','Receive','History']) {
    saved[kind+'Clipboard'+suffix]=suffix!=='History';
  }
  const preferences={
    read:()=>({...saved}),
    async set(key,value){saved[key]=value;return this.read();}
  };
  const hub=await openStatusServer({platform:'mac',role:'host',edge:'left',preferences,
    textClipboard:{}, imageClipboard:{}, fileCommand:(_route,{enabled})=>preferences.set('fileClipboard',enabled).then(()=>({enabled}))});
  t.after(()=>hub.close());
  const ui=await subscribe(hub),native=await subscribe(hub,true);
  t.after(async()=>{await ui.cancel();await native.cancel();});
  const expect=async(send,receive)=>{
    const snapshot=await ui.next();
    assert.deepEqual(snapshot.clipboardScope,{send,receive});
    assert.doesNotMatch(JSON.stringify(snapshot),/private-fixture|clipboardFileRefs|receiveDirectory/);
  };
  const set=async(key,value)=>{
    const response=await fetch(hub.url+'settings',{method:'POST',headers:{'Content-Type':'application/json',
      'X-CrossScreen-Settings':'1'},body:JSON.stringify({key,value})});
    assert.equal(response.status,202);
  };
  assert.equal((await native.next()).clipboardScope,undefined);
  await expect(types,types);
  await set('textClipboardReceive',false);
  await expect(types,['image','file']);
  await set('imageClipboardSend',false);
  await expect(['text','file'],['image','file']);
  await set('fileClipboard',false);
  await expect(['text'],['image']);
  for(const kind of ['text','image']){
    const response=await fetch(hub.url+'native-'+kind+'-clipboard-setting',{method:'POST',
      headers:{'X-CrossScreen-Native':'1','Content-Type':'text/plain; charset=utf-8'},body:'0'});
    assert.equal(response.status,202);
    await expect([],kind==='text'?['image']:[]);
  }
  const file=await fetch(hub.url+'file-clipboard-setting',{method:'POST',
    headers:{'X-CrossScreen-Native':'1','Content-Type':'application/json'},body:JSON.stringify({enabled:true})});
  assert.equal(file.status,202);
  await expect(['file'],['file']);
  await set('fileClipboardHistory',true);
  const state=await (await fetch(hub.url+'snapshot')).json();
  assert.deepEqual(state.clipboardScope,{send:['file'],receive:['file']});
});

test('locator reports are local, independent of focus, and work while the peer is offline', async () => {
  const hub = await openStatusServer({ platform:'windows', role:'host', edge:'left' });
  const state = async () => (await fetch(hub.url+'snapshot')).json();
  try {
    assert.equal((await state()).cursorLocator,undefined);
    hub.observe('[native-locator] startup asset');
    assert.equal((await state()).cursorLocator.result,'asset');
    hub.observe('[desktop-session] {"event":"focus","state":"receiving"}');
    assert.equal((await state()).cursorLocator.source,'startup');
    for (const source of ['remote','return','local']) {
      if (source === 'local') hub.observe('[desktop-session] {"event":"focus","state":"offline"}');
      const before = await state();
      for (const result of ['shown','completed','interrupted','recovered','disabled','drag','cancelled','asset','window','layer','draw','position','timeout','init']) {
        const start = Date.now();
        hub.observe('[native-locator] '+source+' '+result);
        const next = await state();
        const at = next.cursorLocator.at;
        assert.ok(at >= start && at <= Date.now());
        assert.deepEqual(next,{...before,cursorLocator:{source,result,at}});
      }
    }
    const last = await state();
    assert.equal(last.connection,'disconnected');
    for (const invalid of ['remote shown 400 300', 'local shown\nprivate', 'local unknown', 'unknown shown',
                           'startup layer','remote layer extra','startup shown','startup completed','startup interrupted','startup recovered','startup drag',
                           'remote completed extra','return interrupted 25','local recovered 1','local draw /private/file','return  shown']) {
      hub.observe('[native-locator] '+invalid);
    }
    assert.deepEqual(await state(),last);
  } finally { hub.close(); }
});

test('the local UI receives locator starts and final outcomes in order, with no native pet notification', {timeout:5000}, async () => {
  const hub = await openStatusServer({ platform:'mac', role:'guest', edge:'right' });
  const ui = await subscribe(hub);
  const pet = await subscribe(hub,true);
  try {
    assert.equal((await ui.next()).cursorLocator,undefined);
    assert.equal((await pet.next()).connection,'starting');
    const reports = ['return shown','return interrupted','remote shown','remote draw',
                     'local shown','local recovered','return shown','return completed'];
    for (const report of reports) hub.observe('[native-locator] '+report);
    for (const report of reports) {
      const {source,result} = (await ui.next()).cursorLocator;
      assert.equal(source+' '+result,report);
    }
    const reopened = await subscribe(hub);
    try {
      const last = (await reopened.next()).cursorLocator;
      assert.equal(last.result,'completed');
      assert.equal(last.source,'return');
    } finally { await reopened.cancel(); }
    // A real focus event must be the next native update, with no duplicate
    // native frames queued for the eight diagnostics above.
    hub.observe('[desktop-session] {"event":"focus","state":"local"}');
    const native = await pet.next();
    assert.equal(native.connection,'online');
    assert.equal(native.cursorLocator,undefined);
    assert.equal(native.attachmentNotice,undefined);
  } finally {
    await Promise.all([ui.cancel(),pet.cancel()]);
    hub.close();
  }
});

test('paste checks accept fixed local outcomes only, redact all context and expire on disconnect', async () => {
  const hub = await openStatusServer({ platform:'windows', role:'guest', edge:'right' });
  const read = async () => (await (await fetch(hub.url+'snapshot')).json()).pasteCheck;
  const send = async (data, headers={}) => (await fetch(hub.url+'native-paste-check',{
    method:'POST', headers:{'Content-Type':'application/json','X-CrossScreen-Native':'1',...headers},
    body:JSON.stringify(data)
  })).status;
  try {
    assert.equal(await send({reason:'preparing'}),409);
    hub.observe('[desktop-session] {"event":"focus","state":"local"}');
    for (const reason of ['preparing','ready','failed','excluded','changed']) {
      assert.equal(await send({reason}),202);
      const check=await read();
      assert.ok(check.at>0 && check.at<=Date.now());
      if (reason === 'ready') assert.ok(check.elapsedMs >= 0 && check.elapsedMs <= 310000);
      assert.deepEqual(check,{reason,at:check.at,...(reason === 'ready' && {elapsedMs:check.elapsedMs})});
    }
    for (const reason of ['ready','failed']) for (const hint of ['pet','pointer','missed']) {
      assert.equal(await send({reason,hint}),202);
      const check=await read();
      assert.deepEqual(check,{reason,hint,at:check.at});
    }
    for (const reason of ['replayed','noeditor','nothread','mismatch','held','postfailed','unverified','interrupted']) {
      assert.equal(await send({reason}),400);
    }
    const last=await read();
    assert.equal(await send({reason:'replayed',hint:'pet'}),400);
    assert.equal(await send({reason:'ready',hint:'unknown'}),400);
    assert.equal(await send({reason:'ready',hint:'pointer',title:'private'}),400);
    assert.equal(await send({reason:'unknown'}),400);
    assert.equal(await send({reason:'ready',path:'private'}),400);
    assert.equal(await send({reason:'ready'},{Origin:hub.url.slice(0,-1)}),403);
    assert.equal(await send({reason:'ready'},{'X-CrossScreen-Native':'0'}),403);
    hub.publishAttachment('ready private');
    assert.deepEqual(await read(),last);
    hub.observe('[desktop-session] {"event":"focus","state":"offline"}');
    assert.equal(await read(),undefined);
    hub.publishAttachment('ready',30);
    assert.equal(await read(),undefined);
  } finally { hub.close(); }
});

test('Mac does not show a preparing bubble on a fast request and clears it on cancellation',{timeout:5000},async () => {
  const hub=await openStatusServer({platform:'mac',role:'host',edge:'left'});
  hub.observe('[desktop-session] {"event":"focus","state":"local"}');
  const stream=await fetch(hub.url+'events',{headers:{'X-CrossScreen-Native':'1'}});
  const reader=stream.body.pipeThrough(new TextDecoderStream()).getReader();
  try {
    await reader.read();
    for (const [reason,revision] of [['preparing',31],['ready',32],['preparing',33],['failed',33],['excluded'],['changed']]) {
      hub.publishAttachment(reason,revision);
      let buffer='';
      while (!buffer.includes('"attachmentNotice"')) {
        const result = await reader.read();
        assert.ok(!result.done);
        buffer+=result.value;
      }
      const notices = [...buffer.matchAll(/"attachmentNotice":"([a-z]+)"/g)].map(m=>m[1]);
      assert.deepEqual(notices, [['ready','failed'].includes(reason) ? reason : 'clear']);
      assert.doesNotMatch(buffer,/pasteCheck|unverified/);
      assert.equal((await (await fetch(hub.url+'snapshot')).json()).pasteCheck.reason,reason);
    }
  } finally { await reader.cancel(); hub.close(); }
});

test('a Mac receiver reconnects only to a current, unacknowledged clipboard revision',{timeout:5000},async t => {
  const hub = await openStatusServer({platform:'mac',role:'guest',edge:'left'});
  const headers = {'X-CrossScreen-Native':'1'};
  const first = async (native = true) => {
    const stream = await fetch(hub.url+'events',{headers:native ? headers : {}});
    const reader = stream.body.pipeThrough(new TextDecoderStream()).getReader();
    try {
      let data = '';
      while (!data.includes('\n\n')) data += (await reader.read()).value;
      return JSON.parse(data.slice(6,data.indexOf('\n\n')));
    } finally { await reader.cancel(); }
  };
  const ack = async data => (await fetch(hub.url+'native-paste-check',{method:'POST',
    headers:{...headers,'Content-Type':'application/json'},body:JSON.stringify(data)})).status;
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  try {
    hub.observe('[desktop-session] {"event":"focus","state":"local"}');
    hub.publishAttachment('preparing',320);
    assert.equal((await first()).attachmentNotice,undefined);
    t.mock.timers.tick(103);
    hub.publishAttachment('ready',321);
    const notice = await first();
    const at = notice.attachmentNoticeAt;
    assert.equal(at,Date.now());
    assert.equal(notice.attachmentNotice,'ready');
    assert.equal(notice.attachmentRevision,321);
    assert.equal(notice.pasteCheck,undefined);
    const publicView = await first(false);
    assert.doesNotMatch(JSON.stringify(publicView),/attachmentNotice|attachmentRevision/);
    assert.deepEqual(publicView.pasteCheck,{reason:'ready',elapsedMs:103,at});
    assert.equal(await ack({hint:'pet',at:at-1}),409);
    assert.equal(await ack({hint:'pointer',at,title:'private'}),400);
    assert.equal(await ack({hint:'pointer',at}),202);
    assert.equal(await ack({hint:'pointer',at}),409);
    assert.equal((await first()).attachmentNotice,undefined);
    assert.deepEqual((await first(false)).pasteCheck,{...publicView.pasteCheck,hint:'pointer'});
    t.mock.timers.tick(4100);
    assert.equal(await ack({hint:'pet',at}),202);
    assert.equal(await ack({hint:'missed',at}),409);
    assert.deepEqual((await first(false)).pasteCheck,{...publicView.pasteCheck,hint:'pet'});
    assert.equal((await first()).attachmentNotice,undefined);
    t.mock.timers.tick(900);
    assert.equal(await ack({hint:'pointer',at}),409,'moving to the pet must not restart the timer');
    hub.publishAttachment('ready',322);
    hub.publishAttachment('dismiss');
    assert.equal((await first()).attachmentNotice,undefined);
    assert.equal((await first(false)).pasteCheck.reason,'ready');
    hub.publishAttachment('ready');
    assert.equal((await first()).attachmentNotice,undefined);
    hub.publishAttachment('preparing',323);
    t.mock.timers.tick(999);
    assert.equal((await first()).attachmentNotice,undefined);
    t.mock.timers.tick(1);
    assert.equal((await first()).attachmentNotice,'preparing');
    assert.equal(await ack({at:Date.now()-1000,hint:'pointer'}),409);
    hub.publishAttachment('failed',323);
    assert.equal((await first()).attachmentNotice,'failed');
    assert.equal(await ack({at:Date.now(),hint:'pet'}),409);
    t.mock.timers.tick(5000);
    assert.equal((await first()).attachmentNotice,undefined);
    hub.publishAttachment('ready',324);
    hub.publishAttachment('changed');
    assert.equal((await first()).attachmentNotice,undefined);
  } finally { hub.close(); }
});

test('slow staging shows once after one second and cannot outlive a new copy or disconnect',{timeout:8500},async () => {
  const hub=await openStatusServer({platform:'mac',role:'guest',edge:'left'});
  const focus=state=>hub.observe('[desktop-session] '+JSON.stringify({event:'focus',state}));
  focus('local');
  const response=await fetch(hub.url+'events',{headers:{'X-CrossScreen-Native':'1'}});
  const reader=response.body.pipeThrough(new TextDecoderStream()).getReader();
  let raw='';
  const collect=(async()=>{
    for (;;) {
      const {done,value}=await reader.read();
      if(done)break;
      raw+=value;
    }
  })();
  const notices=()=>raw.split('\n\n').filter(Boolean).map(event=>JSON.parse(event.slice(6)))
    .filter(item=>item.attachmentNotice && item.attachmentNotice!=='clear');
  try {
    hub.publishAttachment('preparing',50);
    await new Promise(resolve=>setTimeout(resolve,1150));
    assert.deepEqual(notices().map(item=>[item.attachmentNotice,item.attachmentRevision]),[['preparing',50]]);
    hub.publishAttachment('ready',51);
    hub.publishAttachment('preparing',52);
    hub.publishAttachment('changed');
    hub.publishAttachment('preparing',53);
    focus('offline');
    focus('local');
    await new Promise(resolve=>setTimeout(resolve,1200));
    assert.deepEqual(notices().map(item=>[item.attachmentNotice,item.attachmentRevision]),[['preparing',50],['ready',51]]);
  } finally { await reader.cancel();await collect;hub.close(); }
});

test('missing native acknowledgement is inconclusive and cannot revive an expired bubble',{timeout:10000},async () => {
  const hub = await openStatusServer({platform:'mac',role:'guest',edge:'left'});
  try {
    hub.observe('[desktop-session] {"event":"focus","state":"local"}');
    hub.publishAttachment('ready',45);
    await new Promise(resolve => setTimeout(resolve,5150));
    const {pasteCheck} = await (await fetch(hub.url+'snapshot')).json();
    assert.deepEqual(pasteCheck,{reason:'ready',at:pasteCheck.at,hint:'unconfirmed'});
    const response = await fetch(hub.url+'native-paste-check',{method:'POST',
      headers:{'X-CrossScreen-Native':'1','Content-Type':'application/json'},
      body:JSON.stringify({hint:'pointer',at:pasteCheck.at})});
    assert.equal(response.status,409);
  } finally { hub.close(); }
});

test('Windows bubble movement preserves elapsed time and cannot replace a newer paste',async t=>{
  const hub=await openStatusServer({platform:'windows',role:'guest',edge:'right'});
  t.after(()=>hub.close());
  let now=200;
  t.mock.method(performance,'now',()=>now);
  hub.observe('[desktop-session] {"event":"focus","state":"local"}');
  const read=async()=> (await (await fetch(hub.url+'snapshot')).json()).pasteCheck;
  const post=async data=>(await fetch(hub.url+'native-paste-check',{method:'POST',
    headers:{'Content-Type':'application/json','X-CrossScreen-Native':'1'},body:JSON.stringify(data)})).status;
  const report=(revision,hint,reason='ready')=>post({reason,hint,revision});
  assert.equal(await post({reason:'preparing'}),202);
  assert.equal(await report(32,'pointer'),202);
  const first=await read();
  assert.ok(first.elapsedMs>=0);
  assert.equal(await report(32,'pet'),202);
  assert.deepEqual(await read(),{...first,hint:'pet'});
  assert.equal(await report(32,'pointer','failed'),409);
  assert.equal(await report(32,'pointer'),202);
  assert.deepEqual(await read(),first);
  now+=5001;
  assert.equal(await report(32,'pet'),409);
  assert.equal(await report(33,'pet','failed'),202);
  assert.equal(await report(32,'pointer'),409);
  assert.equal(await post({reason:'preparing'}),202);
  assert.equal(await report(33,'pointer','failed'),409);
  assert.equal(await report(33.5,'pet'),400);
  assert.equal(await report(34,'unknown'),400);
  assert.equal((await read()).reason,'preparing');
});

test('handoff diagnostics retain only known reason codes', async () => {
  const hub = await openStatusServer({ platform: 'mac', role: 'guest', edge: 'right' });
  const read = async () => (await fetch(new URL('/snapshot', hub.url))).json();
  try {
    hub.observe('[handoff-check] local-state-repaired');
    const first = await read();
    const check = first.handoffRecovery;
    assert.equal(first.handoffCheck,undefined);
    assert.equal(check.reason, 'local-state-repaired');
    assert.ok(check.at > 0);
    hub.observe('[handoff-check] local-input-held extra data');
    assert.deepEqual(await read(), first);
    for (const reason of ['edge-key-held','edge-button-held','edge-policy','edge-hook-idle',
                          'input-denied','pointer-placement','source-reclaimed','input-unavailable','elevated-input']) {
      hub.observe('[handoff-check] ' + reason);
      const failure = (await read()).handoffCheck;
      assert.equal(failure.reason, reason);
      for (const recovery of ['local-state-repaired','local-button-repaired','input-resumed']) {
        hub.observe('[handoff-check] ' + recovery);
        const snapshot = await read();
        assert.deepEqual(snapshot.handoffCheck,failure);
        assert.equal(snapshot.handoffRecovery.reason,recovery);
        assert.ok(snapshot.handoffRecovery.at >= failure.at);
      }
    }
    assert.equal((await read()).inputHeld,true);
    hub.observe('[input-state] clear');
    assert.equal((await read()).inputHeld,false);
  } finally { hub.close(); }
});

test('Windows input bubble receipts are scoped to a live attempt and never replace the handoff cause', async t => {
  const hub = await openStatusServer({ platform:'windows', role:'host', edge:'left' });
  let now=500;
  t.mock.method(performance,'now',()=>now);
  const read = async () => (await (await fetch(hub.url+'snapshot')).json()).handoffCheck;
  const state = async () => (await fetch(hub.url+'native-state-v7')).text();
  const post = async (data,extra={}) => (await fetch(hub.url+'native-input-hint',{
    method:'POST', headers:{'Content-Type':'application/json','X-CrossScreen-Native':'1',...extra},
    body:JSON.stringify(data)
  })).status;
  try {
    hub.observe('[desktop-session] {"event":"focus","state":"local"}');
    assert.equal(await state(),'v7 online local 0 0 0 0 0 legacy none none 0\n');
    for (const item of ['edge-key-held','edge-button-held','edge-hook-idle','input-unavailable']) {
      hub.observe('[handoff-check] '+item+' elevated');
      const entry = await read();
      assert.equal(entry.reason,item);
      assert.equal(entry.elevated,true);
      assert.equal(entry.hint,'unconfirmed');
      assert.equal(await state(),`v7 online local 0 0 0 0 0 legacy none elevated-input ${entry.at}\n`);
      assert.equal(await post({at:entry.at,hint:'pet'}),202);
      assert.equal((await read()).reason,item);
      assert.equal((await read()).hint,'pet');
      hub.observe('[handoff-check] input-resumed');
      assert.equal(await post({at:entry.at,hint:'missed'}),409);
      assert.equal(await state(),'v7 online local 0 0 0 0 0 legacy none none 0\n');
    }
    hub.observe('[handoff-check] elevated-input');
    const {at} = await read();
    assert.equal(await post({at,hint:'pet'},{Origin:'https://example.invalid'}),403);
    assert.equal(await post({at,hint:'pet'},{'X-CrossScreen-Native':'0'}),403);
    assert.equal(await post({at,hint:'pet',detail:'private'}),400);
    assert.equal(await post({at,hint:'unconfirmed'}),400);
    assert.equal(await post({at:at-1,hint:'pointer'}),409);
    for (const hint of ['busy','missed','covered','pointer','pet']) {
      assert.equal(await post({at,hint}),202);
      assert.equal(await post({at,hint}),409);
      assert.deepEqual(await read(),{reason:'elevated-input',at,hint});
    }
    now+=3500;
    assert.equal(await post({at,hint:'pointer'}),409);
    hub.observe('[handoff-check] elevated-input');
    assert.equal(await post({at,hint:'covered'}),409);
    const recent = await read();
    hub.observe('[handoff-check] peer-return');
    assert.equal(await post({at:recent.at,hint:'pet'}),409);
    assert.equal((await read()).hint,undefined);
    hub.publishAttachment('preparing',99);
    hub.observe('[handoff-check] elevated-input');
    assert.equal((await read()).hint,'busy');
    assert.match(await state(),/none none 0\n$/);
  } finally { hub.close(); }
});

test('Windows input hints are temporary, rate limited, and never displace file feedback', async t => {
  const hub = await openStatusServer({ platform:'windows', role:'host', edge:'left' });
  let now=100;
  t.mock.method(performance,'now',()=>now);
  const read = async (version=6) => (await fetch(hub.url+'native-state-v'+version)).text();
  const notice = async () => (await read()).trim().split(' ').at(-1);
  const check = reason => hub.observe('[handoff-check] '+reason);
  const focus = state => hub.observe(`[desktop-session] {"event":"focus","state":"${state}"}`);
  try {
    check('elevated-input');
    focus('local');
    for (const reason of ['elevated-input extra','source-reclaimed','input-unavailable','local-state-repaired']) {
      check(reason);
      assert.equal(await notice(),'none');
    }
    check('elevated-input');
    assert.equal(await read(5),'v5 online local 0 0 0 0 0 legacy none\n');
    assert.equal(await read(),'v6 online local 0 0 0 0 0 legacy none elevated-input\n');
    now+=3000;
    check('input-denied');
    assert.equal(await notice(),'elevated-input');
    now+=500;
    assert.equal(await notice(),'none');
    check('elevated-input');
    assert.equal(await notice(),'elevated-input');
    now+=2000;
    check('elevated-input');
    now+=1600;
    assert.equal(await notice(),'elevated-input');
    now+=1900;
    assert.equal(await notice(),'none');
    now+=3000;
    check('input-denied');
    assert.equal(await notice(),'input-denied');
    check('elevated-input');
    assert.equal(await notice(),'elevated-input');
    check('input-resumed');
    assert.equal(await notice(),'none');
    check('elevated-input');
    assert.equal(await notice(),'elevated-input');
    now+=3500;
    check('pointer-placement');
    assert.equal(await notice(),'none');
    now+=12000;
    check('pointer-placement');
    assert.equal(await notice(),'pointer-placement');
    hub.publishTransfer({id:'test',state:'receiving',direction:'incoming'});
    assert.match(await read(),/ pending none\n$/);
    now+=12000;
    check('elevated-input');
    hub.publishTransfer(undefined);
    assert.equal(await notice(),'none');
    check('elevated-input');
    hub.publishAttachment('preparing',55);
    assert.equal(await notice(),'none');
    hub.publishAttachment('ready',55);
    assert.equal(await notice(),'none');
    now+=12000;
    check('input-denied');
    focus('offline');
    focus('local');
    assert.equal(await notice(),'none');
  } finally { hub.close(); }
});

test('subscribers receive live focus, disconnect, and reconnect without restarting', async () => {
  const hub = await openStatusServer({ platform: 'mac', role: 'host', edge: 'right' });
  const {next,cancel} = await subscribe(hub);
  const focus = (state, locked = false) => hub.observe(`[desktop-session] {"event":"focus","state":"${state}","locked":${locked}}`);
  try {
    assert.equal((await next()).connection, 'starting');
    hub.observe('[relay] private state that must not reach the web client');
    focus('offline');
    assert.equal((await next()).connection, 'waiting');
    focus('local');
    assert.equal((await next()).connection, 'online');
    focus('offering');
    const switching = await next();
    assert.equal(switching.focus, 'local');
    assert.equal(switching.switching, true);
    focus('remote');
    assert.equal((await next()).focus, 'peer');
    focus('remote', true);
    assert.equal((await next()).locked, true);
    assert.equal(await (await fetch(new URL('/native-state', hub.url))).text(), 'v2 online peer 0 0 1\n');
    assert.equal(await (await fetch(new URL('/native-state-v3', hub.url))).text(), 'v3 online peer 0 0 1 0 0\n');
    const nativeV5 = new URL('/native-state-v5', hub.url);
    assert.equal(await (await fetch(nativeV5)).text(), 'v5 online peer 0 0 1 0 0 legacy none\n');
    hub.publishTransfer({ id: 'synthetic', direction: 'incoming', state: 'completed', bytes: 20 });
    const delivered = await next();
    assert.equal(delivered.transfer.state, 'completed');
    assert.deepEqual(delivered.transferHistory, [{ id: 'synthetic', direction: 'incoming', state: 'completed' }]);
    assert.equal(await (await fetch(nativeV5)).text(), 'v5 online peer 0 0 1 0 0 legacy received\n');
    assert.equal(await (await fetch(new URL('/native-state-v4', hub.url))).text(), 'v4 online peer 0 0 1 0 0 legacy\n');
    hub.publishTransfer(undefined);
    await next();
    hub.observe('[desktop-session] {"event":"focus","state":"local","locked":false,"paused":true,"peerPaused":false}');
    assert.equal((await next()).paused, true);
    focus('offline');
    const disconnected = await next();
    assert.equal(disconnected.connection, 'disconnected');
    assert.equal(disconnected.focus, 'local');
    assert.equal(disconnected.locked, false);
    focus('local');
    assert.equal((await next()).connection, 'online');
    assert.deepEqual(await (await fetch(new URL('/snapshot', hub.url))).json(),
      { platform: 'mac', role: 'host', edge: 'right', connection: 'online', focus: 'local', switching: false, typing: false,
        locked: false, paused: false, peerPaused: false,
        transferHistory: [{ id: 'synthetic', direction: 'incoming', state: 'completed' }] });
    hub.observe('[desktop-session] {"event":"activity","state":"typing"}');
    assert.equal((await next()).typing, true);
    assert.equal(await (await fetch(new URL('/native-state-v3', hub.url))).text(), 'v3 online local 0 1 0 0 0\n');
    assert.equal((await next()).typing, false);
    hub.observe('[native-handoff] landed 0');
    const { landedAt } = (await next()).handoff;
    assert.ok(Number.isSafeInteger(landedAt));
    hub.observe('[native-handoff] first-motion 8');
    assert.deepEqual((await next()).handoff, { landedAt, firstMotionMs: 8 });
    hub.observe('[native-handoff] source-left 410');
    assert.deepEqual((await next()).handoff, { landedAt, firstMotionMs: 8, endedBy: 'source-left', endedAfterMs: 410 });
    hub.observe('[native-handoff] landed 0');
    assert.deepEqual(Object.keys((await next()).handoff), ['landedAt']);
  } finally {
    await cancel();
    hub.close();
  }
});

test('the local status endpoint rejects unlisted assets, methods and Host headers', async () => {
  const hub = await openStatusServer({ platform: 'windows', role: 'guest', edge: 'left' });
  try {
    const page = await fetch(hub.url);
    assert.match(await page.text(), /设备与焦点/);
    assert.equal(page.headers.get('cache-control'), 'no-store');
    assert.equal((await fetch(new URL('/snapshot', hub.url), { method: 'POST' })).status, 405);
    assert.equal((await fetch(new URL('/status-server.mjs', hub.url))).status, 404);
    const wrongHost = await new Promise((resolve, reject) => {
      http.get(hub.url, { headers: { Host: 'example.test' } }, (response) => {
        response.resume();
        resolve(response.statusCode);
      }).on('error', reject);
    });
    assert.equal(wrongHost, 403);
  } finally {
    hub.close();
  }
});

test('simultaneous jobs keep the receiving ring, rate, and completed names independently',async()=>{
  const hub=await openStatusServer({platform:'windows',role:'host',edge:'up'});
  const read=async()=> (await fetch(new URL('/snapshot',hub.url))).json();
  try {
    const incoming={id:'a',name:'Cover.png',direction:'incoming',state:'receiving',bytes:0,total:800};
    const outgoing={id:'b',name:'Brief.pdf',direction:'outgoing',state:'sending',bytes:1,total:30};
    hub.publishTransfer(incoming);
    hub.publishTransfer(outgoing);
    await new Promise(resolve=>setTimeout(resolve,430));
    hub.publishTransfer({...incoming,bytes:300});
    const state=await read();
    assert.equal(state.activeTransfers.length,2);
    assert.equal(state.transfer.id,'a');
    assert.ok(state.transfer.bytesPerSecond>0);
    hub.publishTransfer({...outgoing,state:'completed'});
    assert.equal((await read()).activeTransfers.length,1);
    hub.publishTransfer({...incoming,name:undefined,state:'completed'});
    const done=await read();
    assert.equal(done.activeTransfers,undefined);
    assert.deepEqual(done.transferHistory.map(t=>t.name),['Cover.png','Brief.pdf']);
    for(const path of ['mo.png','hardware.png','dawn.jpg','cats.png']) {
      const response=await fetch(new URL(path,hub.url));
      assert.match(response.headers.get('content-type'),/^image\//);
      assert.ok((await response.arrayBuffer()).byteLength>2000);
    }
  } finally {hub.close();}
});

for (const platform of ['windows','mac']) test(platform+' popup requests keep their own ticket through the native history handoff',async()=>{
  const {createClipboardHistory}=await import('../clipboard-history.mjs');
  const clipboardHistory=createClipboardHistory({send(){},publish(){},savedFiles:()=>null,filters:()=>({history:true,receive:true})});
  clipboardHistory.setSession(true,'local');
  const id='f'.repeat(32);
  clipboardHistory.remember('text','peer',{id,body:Buffer.from('粘贴测试')});
  const hub=await openStatusServer({platform,role:'host',edge:'left',clipboardHistory});
  const submit=body=>fetch(new URL('/clipboard-history',hub.url),{method:'POST',
    headers:{'Content-Type':'application/json','X-CrossScreen-History':'1'},body:JSON.stringify(body)});
  const take=async()=> (await fetch(new URL('/native-clipboard-history-selection',hub.url),
    {headers:{'X-CrossScreen-Native':'1'}})).text();
  try {
    assert.equal((await submit({action:'open'})).status,202);
    assert.equal(await take(),'open\n');
    assert.equal((await submit({id,popup:534})).status,202);
    assert.equal(await take(),'text:534\n粘贴测试');
    assert.equal(await take(),'');
    assert.notEqual((await submit({id,popup:-1})).status,202);
    assert.equal(await take(),'');
    assert.equal((await submit({id})).status,202);
    assert.equal(await take(),'text\n粘贴测试');
  } finally {hub.close();}
});

test('Mac drag edge receives small initial and live events despite large histories', {timeout:5000}, async () => {
  const hub = await openStatusServer({platform:'mac', role:'host', edge:'right'});
  const stop = new AbortController();
  try {
    hub.publishClipboardHistory([{preview:'文'.repeat(3000)}]);
    hub.publishLayout({edge:'right',phase:'ready'});
    hub.observe('[desktop-session] {"event":"focus","state":"local","locked":false}');
    const response = await fetch(new URL('/events',hub.url), {
      headers:{'X-CrossScreen-Native':'1'},signal:stop.signal
    });
    const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
    async function read() {
      let wire = '';
      while (!wire.includes('\n\n')) wire += (await reader.read()).value;
      assert.ok(Buffer.byteLength(wire) <= 2048);
      const state = JSON.parse(wire.slice(6));
      assert.equal(state.clipboardHistory,undefined);
      assert.equal(state.layout.phase,'ready');
      assert.equal(state.connection,'online');
      return state;
    }
    assert.equal((await read()).focus,'local');
    hub.publishTransfer({id:'test',direction:'incoming',state:'completed',name:'file.txt'});
    const update = await read();
    assert.equal(update.transfer.state,'completed');
    assert.equal(update.transfer.name,undefined);
    assert.equal(update.transferHistory,undefined);
    hub.observe('[desktop-session] {"event":"focus","state":"remote","locked":false}');
    assert.equal((await read()).focus,'peer');
    assert.ok((await (await fetch(new URL('/snapshot',hub.url))).json()).clipboardHistory.length);
  } finally { stop.abort(); hub.close(); }
});
