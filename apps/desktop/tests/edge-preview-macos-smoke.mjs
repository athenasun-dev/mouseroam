// SPDX-License-Identifier: MPL-2.0
import {createServer} from 'node:http';
import {execFileSync,spawn} from 'node:child_process';
import {mkdtempSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {once} from 'node:events';
import assert from 'node:assert/strict';

const exe=join(mkdtempSync(join(tmpdir(),'mr-preview-')),'check');
execFileSync('xcrun',['swiftc','../../prototypes/dual-device-native/macos/EdgeGeometry.swift',
  ...['NativeTranslations','NativeLocalization','Status','FileDrop','EdgeDrag','AttachmentPaste'].map(name=>'native/macos/'+name+'.swift'),
  'tests/edge-preview-macos.swift','-o',exe],{cwd:new URL('../',import.meta.url),stdio:'inherit'});
const seen=[];
const server=createServer(async(req,res)=>{
  let body='';
  for await (const chunk of req) body+=chunk;
  const {paths,id}=JSON.parse(body);
  if(req.url==='/leave-drag-edge'){
    seen.push('leave '+id);
    return res.writeHead(202).end('{}');
  }
  assert.equal(req.url,'/preview-edge-drag');
  assert.equal(paths.length,1);
  const name=paths[0].slice('/synthetic/'.length);
  seen.push(name);
  if(name==='first.txt' && seen.length<3 || name==='cancel.txt') return res.writeHead(409).end('{}');
  setTimeout(()=>res.writeHead(202).end(JSON.stringify({id:name})),name==='second.txt'?140:0);
});
server.listen(0,'127.0.0.1');
await once(server,'listening');
try {
  const proc=spawn(exe,[String(server.address().port)],{stdio:'inherit',timeout:10000});
  assert.equal((await once(proc,'exit'))[0],0);
  assert.deepEqual(seen,['first.txt','first.txt','first.txt','leave first.txt','second.txt','leave second.txt','cancel.txt']);
  console.log('PASS: fresh drag only, bounded busy retry, deduplication, late reply and cancellation');
} finally { server.close(); }
