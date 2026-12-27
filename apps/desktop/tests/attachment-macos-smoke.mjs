// SPDX-License-Identifier: MPL-2.0
// No live application, input injection, system clipboard contents or user settings.
import assert from 'node:assert/strict';
import {execFileSync,spawn} from 'node:child_process';
import {once} from 'node:events';
import {randomUUID} from 'node:crypto';
import {mkdtempSync,mkdirSync,readFileSync,writeFileSync} from 'node:fs';
import {createServer} from 'node:http';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

assert.equal(process.platform,'darwin');
const root=mkdtempSync(join(tmpdir(),'mouseroam-review-attachment-mac-'));
const exe=join(root,'check');
execFileSync('xcrun',['swiftc','-warnings-as-errors','-framework','AppKit','-framework','ApplicationServices',
  '../../prototypes/dual-device-native/macos/EdgeGeometry.swift','../../prototypes/dual-device-native/macos/FinderPaste.swift',
  ...['NativeTranslations','NativeLocalization','Status','FileDrop','EdgeDrag','FileClipboard','AttachmentPaste']
    .map(name=>'native/macos/'+name+'.swift'),'tests/attachment-macos.swift','-o',exe],
  {cwd:new URL('../',import.meta.url),stdio:'inherit'});
const cache=join(root,'mouseroam-attachments-'+'a'.repeat(24));
mkdirSync(cache,{mode:0o700});
const task=mkdtempSync(join(cache,'job-'));
const files=['普通文档 #1.txt','file two.pdf'].map(name=>join(task,name));
for(const file of files)writeFileSync(file,'synthetic');
const original=join(root,'original.txt');
writeFileSync(original,'local');
const held=join(root,'hold-response'), count=join(root,'request-count');
writeFileSync(held,'0');
writeFileSync(count,'0');
let menu=0, requests=0, localCopies=0;
const id='a'.repeat(32);
const slowId='d'.repeat(32);
let currentId=id;
const server=createServer(async(req,res)=>{
  assert.ok(req.headers['x-crossscreen-session']);
  assert.equal(req.headers['x-crossscreen-native'],'1');
  const generation=req.headers['x-mr-generation'];
  if(generation)assert.equal(generation,'test-space');
  res.setHeader('X-MR-Generation','test-space');
  if(req.url==='/native-paste-check'){
    assert.equal(generation,'test-space');
    assert.equal(req.method,'POST');
    let content='';
    for await(const chunk of req)content+=chunk;
    const check=JSON.parse(content);
    assert.deepEqual(Object.keys(check),['reason']);
    assert.ok(['ready','failed','changed'].includes(check.reason));
    return res.writeHead(202).end();
  }
  if(req.url==='/native-finder-paste')return res.end(JSON.stringify({id:currentId,enabled:true,blocked:false}));
  if(req.url==='/native-file-clipboard')return res.end(JSON.stringify({enabled:true,file:{id,name:'two files',count:2}}));
  if(req.url==='/native-text-clipboard'||req.url==='/native-image-clipboard')return res.end('0');
  if(req.url==='/copy-file-clipboard'){
    assert.equal(req.method,'POST');
    let input='';
    for await(const chunk of req)input+=chunk;
    const body=JSON.parse(input);
    if(body.paths===null)writeFileSync(join(root,'remote-skipped'),'1');
    else {
      assert.deepEqual(body,{paths:[original]});
      localCopies++;
      writeFileSync(join(root,'local-shared'),'1');
    }
    return res.writeHead(202).end('{}');
  }
  assert.equal(req.url,'/paste-attachment-clipboard');
  assert.equal(req.method,'POST');
  let text='';
  for await(const chunk of req)text+=chunk;
  const body=JSON.parse(text);
  assert.deepEqual(Object.keys(body),['id']);
  if(generation)menu++;
  requests++;
  writeFileSync(count,String(requests));
  const deadline=Date.now()+5000;
  while(readFileSync(held,'utf8')==='1' && Date.now()<deadline)
    await new Promise(resolve=>setTimeout(resolve,10));
  if(body.id===slowId)currentId=slowId;
  setTimeout(()=>{
    if(body.id==='f'.repeat(32))return res.writeHead(403).end();
    res.writeHead(200,{'Content-Type':'application/octet-stream'}).end(files.join('\0'));
  },body.id===slowId ? 10250 : 125);
});
server.listen(0,'127.0.0.1');
await once(server,'listening');
try{
  const proc=spawn(exe,[String(server.address().port),...files],{stdio:'inherit',timeout:60000,
    env:{...process.env,HOME:root,TMPDIR:root,CROSSSCREEN_APP_SESSION:randomUUID(),CROSSSCREEN_SETTINGS_FILE:join(root,'settings.json')}});
  const [code]=await once(proc,'exit');
  assert.equal(code,0);
  assert.equal(menu,3);
  assert.equal(requests,16);
  assert.equal(localCopies,1);
}finally{server.close();}
