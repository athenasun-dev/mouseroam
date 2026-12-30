// SPDX-License-Identifier: MPL-2.0
// Run only in a disposable source copy. The helper uses a unique pasteboard,
// synthetic foreground apps and a loopback stub. It never installs an input tap.
import assert from 'node:assert/strict';
import {execFileSync,spawn} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {existsSync,mkdirSync,mkdtempSync,readFileSync,writeFileSync} from 'node:fs';
import {createServer} from 'node:http';
import {tmpdir} from 'node:os';
import {basename,join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {createAttachmentCache} from '../attachment-cache.mjs';
import {createFileJobs} from '../file-jobs.mjs';
import {createFileRelay} from '../file-relay.mjs';
import {openStatusServer} from '../status-server.mjs';

assert.equal(process.platform,'darwin');
if(process.argv[2]==='--integration'){
  const base=tmpdir(), pair=join(base,'pair');
  assert.match(basename(base),/^mouseroam-review-relay-mac-/);
  const tool=fileURLToPath(new URL('../../../prototypes/dual-device-native/relay/peer.mjs',import.meta.url));
  execFileSync(process.execPath,[tool,'init',pair]);
  const peers={};
  for(const role of ['host','guest']){
    const other=role==='host'?'guest':'host';
    peers[role]=createFileJobs({role,address:'127.0.0.1',clipboardEnabled:true,publish(){},
      pair:JSON.parse(readFileSync(join(pair,role+'.json'))),
      sendFrame:line=>queueMicrotask(()=>peers[other].onFrame(line))});
    peers[role].setOnline(true);
  }
  const queue=createFileRelay(createAttachmentCache(join(base,'isolated'),{base}),()=>true);
  const folder=join(base,'项目资料'), file=join(base,'副本.txt');
  mkdirSync(folder);
  writeFileSync(join(folder,'inside.txt'),'synthetic-folder');
  writeFileSync(file,'synthetic-file');
  await peers.host.copyClipboardBatch([folder,file]);
  const {id}=await peers.host.previewFile(file,true);
  peers.guest.armIncoming(id);
  peers.guest.noteDragRelease({id,release:'physical',x:-210,y:222});
  const live=await openStatusServer({platform:'mac',role:'guest',edge:'left',
    readRelay:press=>press?queue.presses():queue.states(),
    readClipboard:()=>peers.guest.clipboardState(),readDrag:()=>peers.guest.nativePreview(),
    fileCommand(route,body,signal){
      if(route==='/relay-press')return queue.press(body,peers.guest);
      assert.ok(['/relay-clipboard','/relay-drag'].includes(route));
      return queue.prepare(body.id,route.slice(7),peers.guest,signal);
    }});
  process.stdout.write(new URL(live.url).port+'\n');
  process.stdin.resume();
  await once(process.stdin,'end');
  peers.host.stop();peers.guest.stop();live.close();
  process.exit(0);
}
const root=mkdtempSync(join(tmpdir(),'mouseroam-review-relay-mac-'));
const env={...process.env,HOME:root,TMPDIR:root,CROSSSCREEN_APP_SESSION:randomUUID(),
  CROSSSCREEN_SETTINGS_FILE:join(root,'settings.json')};
const exe=join(root,'fixture');
execFileSync('xcrun',['swiftc','-warnings-as-errors','-framework','AppKit','-framework','ApplicationServices',
  '../../prototypes/dual-device-native/macos/EdgeGeometry.swift','../../prototypes/dual-device-native/macos/FinderPaste.swift',
  ...['NativeTranslations','NativeLocalization','Status','FileDrop','EdgeDrag','FileClipboard','AttachmentPaste','FileRelay']
    .map(n=>'native/macos/'+n+'.swift'),'tests/file-relay-macos.swift','-o',exe],
  {cwd:new URL('../',import.meta.url),stdio:'inherit',env});
const cache=join(root,'mouseroam-attachments-'+'a'.repeat(24));
mkdirSync(cache,{mode:0o700});
const task=mkdtempSync(join(cache,'job-'));
const folder=join(task,'folder'), file=join(task,'test.txt');
mkdirSync(folder);
writeFileSync(file,'synthetic');
const read=name=>existsSync(join(root,name))?readFileSync(join(root,name),'utf8'):undefined;
const store=(name,value='1')=>writeFileSync(join(root,name),String(value));
const entries=new Map(),states=new Map(),requests=new Map();
const server=createServer(async(req,res)=>{
  assert.equal(req.headers['x-crossscreen-native'],'1');
  assert.ok(req.headers['x-crossscreen-session']);
  const generation=read('generation')??'space-a';
  res.setHeader('X-MR-Generation',generation);
  const current=read('current')??'a'.repeat(32);
  if(req.url==='/events'){
    res.writeHead(200,{'Content-Type':'text/event-stream'});
    const pasteTasks=Array.from('abcdef12',key=>({id:key.repeat(32),fileCount:16,
      name:'项目文件'.repeat(18),bytes:6000000000,total:10000000000,bytesPerSecond:500000000}));
    const frame='data: '+JSON.stringify({connection:'online',switching:false,pasteTasks})+'\n\n';
    assert.ok(Buffer.byteLength(frame)>2048);
    res.write(frame);
    return;
  }
  if(req.url==='/native-relay-press'){
    res.end(JSON.stringify([...entries.values()]));
    entries.clear();
    return;
  }
  if(req.url==='/native-relay-state'){
    if(read('expire'))states.set(read('expire'),'expired -1');
    return res.end([...states].map(([id,state])=>id+' '+state).join('\n'));
  }
  if(req.url==='/native-file-clipboard')return res.end('{"enabled":true,"file":null}');
  if(['/native-text-clipboard','/native-image-clipboard'].includes(req.url))return res.end('0');
  if(req.url==='/native-drag'){
    const state=read('release')??'remote';
    const evidence=state==='absent'?{}:{release:state,releaseX:-210,releaseY:222};
    return res.end(JSON.stringify({id:'d'.repeat(32),handoff:true,name:'synthetic',size:9,...evidence}));
  }
  if(req.url==='/native-finder-paste')return res.end(JSON.stringify({enabled:true,id:current,blocked:false,folder:current.startsWith('a'),failure:read('failed-copy')||undefined}));
  assert.equal(req.method,'POST');
  let input='';
  for await(const chunk of req)input+=chunk;
  const body=JSON.parse(input), {id}=body;
  if(req.url==='/native-paste-check'){
    assert.equal(req.headers['x-mr-generation'],'space-a');
    assert.deepEqual(Object.keys(body),['reason']);
    const key='notice-'+body.reason;
    store(key,Number(read(key)??0)+1);
    return res.writeHead(202).end();
  }
  if(req.url==='/copy-file-clipboard'){
    if(body.paths===null)return res.writeHead(422).end();
    if(body.failure){
      assert.deepEqual(body,{paths:[],failure:'limit'});
      return res.writeHead(413).end();
    }
    if(body.paths.length===1)return res.writeHead(422).end();
    assert.equal(body.paths.length,64);
    store('sent-64');
    return res.writeHead(202).end();
  }
  if(req.url==='/cancel-paste'||req.url==='/paste-file-clipboard'){
    assert.equal(req.headers['x-mr-generation'],'space-a');
    if(req.url==='/paste-file-clipboard'){
      if(id==='b'.repeat(32))return res.writeHead(507).end();
      assert.equal(id,'a'.repeat(32));
      return res.writeHead(204).end();
    }
    assert.deepEqual(Object.keys(body),['id']);
    assert.match(id,/^[a-f0-9]{32}$/);
    const key='paste-cancel-'+id;
    store(key,Number(read(key)??0)+1);
    if(id.startsWith('c'))await new Promise(resolve=>setTimeout(resolve,100));
    return res.writeHead(id.startsWith('a')?204:id.startsWith('b')?409:202).end();
  }
  if(req.url==='/native-drag-diagnostic'){
    assert.equal(req.headers['x-mr-generation'],'space-a');
    assert.deepEqual(Object.keys(body),['reason']);
    assert.ok(['rejected','accepted'].includes(body.reason));
    store('event-'+body.reason);
    return res.writeHead(202).end();
  }
  assert.match(id,/^[a-f0-9]{32}$/);
  if(req.url==='/relay-press'){
    assert.equal(req.headers['x-mr-generation'],'space-a');
    assert.deepEqual(Object.keys(body).sort(),['id','sequence']);
    assert.equal(id,current);
    assert.ok(Number.isSafeInteger(body.sequence));
    const folder=id.startsWith('a');
    entries.set(id,{...body,name:'synthetic',folder,count:folder?2:1});
    return res.writeHead(202).end();
  }
  assert.equal(req.headers['x-mr-generation'],'space-a');
  assert.deepEqual(Object.keys(body),['id']);
  if(req.url==='/cancel-drag'||req.url==='/cancel-relay'){
    store((req.url==='/cancel-drag'?'discard-':'cancel-')+id);
    states.delete(id);
    return res.writeHead(202).end();
  }
  assert.equal(req.url,id.startsWith('d')?'/relay-drag':'/relay-clipboard');
  requests.set(id,1+(requests.get(id)??0));
  store('requests-'+id,requests.get(id));
  if(/^\d/.test(id)){states.set(id,'queued -1');return;}
  states.set(id,'preparing 42');
  if(id.startsWith('e')&&requests.get(id)===1){
    states.set(id,'failed -1');
    return res.writeHead(409).end();
  }
  if(/^[ac]/.test(id)){
    const until=Date.now()+5000;
    while(!read(id.startsWith('a')?'finish':'finish-c')&&Date.now()<until)
      await new Promise(resolve=>setTimeout(resolve,20));
  }
  states.set(id,'ready 100');
  res.writeHead(200,{'Content-Type':'application/octet-stream'}).end(id.startsWith('a')?folder+'\0'+file:file);
});
server.listen(0,'127.0.0.1');
await once(server,'listening');
try{
  const proc=spawn(exe,[String(server.address().port),process.execPath,fileURLToPath(import.meta.url)],
    {env,timeout:35000,stdio:'inherit'});
  const [code]=await once(proc,'exit');
  assert.equal(code,0);
  assert.equal(requests.get('a'.repeat(32)),1);
  assert.equal(requests.get('d'.repeat(32)),1);
}finally{server.closeAllConnections();server.close();}
