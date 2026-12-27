// SPDX-License-Identifier: MPL-2.0
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readdir } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { openStatusServer } from '../status-server.mjs';

const launcher = fileURLToPath(new URL('../desktop-host.mjs',import.meta.url));
const desktopHeaders={'Content-Type':'application/json','X-CrossScreen-Desktop':'1'};
const auth=session=>({'X-CrossScreen-Session':session});
async function setup(session) {
  const root=await mkdtemp(join(tmpdir(),'mouseroam-review-local-test-'));
  const env={...process.env,CROSSSCREEN_PROTECT_PAIR:'1',CROSSSCREEN_SETTINGS_FILE:join(root,'fixture.json'),
    CROSSSCREEN_DESKTOP_LOOPBACK:'1',CROSSSCREEN_DESKTOP_PET:'',CROSSSCREEN_DESKTOP_ADAPTER:join(root,'unused')};
  if(session===undefined)delete env.CROSSSCREEN_APP_SESSION;
  else env.CROSSSCREEN_APP_SESSION=session;
  const child=spawn(process.execPath,[launcher,'0'],{env,stdio:['pipe','pipe','pipe'],timeout:7000});
  const ended=once(child,'close');
  child.stderr.resume();
  return {child,ended,root};
}

test('a native launch without a valid session fails before publishing a port or touching settings', async()=>{
  for(const invalid of [undefined,'',randomUUID()+'}']){
    const {child,ended,root}=await setup(invalid);
    let published=false;
    child.stdout.on('data',()=>{published=true;});
    assert.equal((await ended)[0],2);
    assert.equal(published,false);
    assert.deepEqual(await readdir(root),[]);
  }
});

test('desktop setup authenticates, reads UTF-8 across packets and refuses invalid commands',async()=>{
  const session='{'+randomUUID().toUpperCase()+'}';
  const {child,ended}=await setup(session);
  try{
    const url=(await once(child.stdout,'data'))[0].toString().trim();
    assert.match(url,/^http:\/\/127\.0\.0\.1:\d+\/$/);
    const headers={...auth(session),...desktopHeaders,Origin:new URL(url).origin};
    const state=async()=>(await (await fetch(url+'desktop/status',{headers})).json()).workspace;
    for(const invalid of [{},auth(randomUUID()),{...auth(session),Origin:'https://example.test'}]){
      assert.equal((await fetch(url+'desktop/status',{headers:invalid})).status,403);
    }
    for(const body of ['{','null','[]','"host"',Buffer.from([0x22,0xff,0x22])]){
      assert.equal((await fetch(url+'desktop/start',{method:'POST',headers,body})).status,400);
    }
    assert.equal((await fetch(url+'desktop/language',{method:'POST',headers,body:' '.repeat(97)})).status,413);
    const {generation}=await state();
    const name='办公室';
    const body=Buffer.from(JSON.stringify({action:'rename',generation,name}));
    const split=body.indexOf(Buffer.from(name))+1;
    const input=http.request(url+'desktop/workspaces',{method:'POST',headers});
    const reply=once(input,'response');
    input.write(body.subarray(0,split));
    await delay(30);
    input.end(body.subarray(split));
    const [response]=await reply;
    response.resume();
    assert.equal(response.statusCode,204);
    assert.equal((await state()).items[0].name,name);
  }finally{
    child.stdin.end();
    assert.equal((await ended)[0],0);
  }
});

test('protected workers cannot silently fall back to unauthenticated development mode',async t=>{
  const before={...process.env};
  t.after(()=>{
    for(const key of ['CROSSSCREEN_APP_SESSION','CROSSSCREEN_PROTECT_PAIR','CROSSSCREEN_SPACE_DEFAULT']){
      if(before[key]===undefined)delete process.env[key];else process.env[key]=before[key];
    }
  });
  delete process.env.CROSSSCREEN_APP_SESSION;
  process.env.CROSSSCREEN_PROTECT_PAIR='1';
  await assert.rejects(openStatusServer({}),/desktop session/);
  delete process.env.CROSSSCREEN_PROTECT_PAIR;
  process.env.CROSSSCREEN_SPACE_DEFAULT='0';
  await assert.rejects(openStatusServer({}),/desktop session/);
  const session=randomUUID();
  process.env.CROSSSCREEN_APP_SESSION=session;
  let calls=0;
  const hub=await openStatusServer({role:'host',platform:'mac',controller:{
    request(){calls++;},mode(){calls++;},
  },readClipboard(){throw Error('fixture unavailable');}});
  try{
    assert.equal((await fetch(hub.url+'first-use.mjs')).status,200);
    for(const headers of [{},auth(randomUUID()),{...auth(session),Origin:'null'},
        {...auth(session),'Sec-Fetch-Site':'cross-site'}]){
      assert.equal((await fetch(hub.url+'snapshot',{headers})).status,403);
    }
    const headers={...auth(session),'X-CrossScreen-Controller':'1','Content-Type':'application/json'};
    const post=body=>fetch(hub.url+'controller',{method:'POST',headers,body});
    for(const body of ['null','[]','false','{"free":"false"}','{"unexpected":1}']){
      assert.equal((await post(body)).status,400);
    }
    assert.equal((await post(' '.repeat(32769))).status,413);
    assert.equal(calls,0);
    const native={...auth(session),'X-CrossScreen-Native':'1'};
    assert.equal((await fetch(hub.url+'native-file-clipboard',{headers:native})).status,503);
    assert.equal((await post('{}')).status,202);
    assert.equal(calls,1);
    const half=http.request(hub.url+'controller',{method:'POST',headers});
    const closed=new Promise(resolve=>half.once('close',resolve));
    half.on('error',()=>{});
    half.setTimeout(3000,()=>half.destroy());
    await new Promise(resolve=>half.write('{"free":',resolve));
    await delay(20);
    hub.close();
    await closed;
    assert.equal(calls,1);
  }finally{hub.close();}
});
