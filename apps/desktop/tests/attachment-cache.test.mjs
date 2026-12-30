// SPDX-License-Identifier: MPL-2.0
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {mkdtemp,writeFile,readFile,realpath,readdir,lstat,rename,symlink,utimes} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {join,dirname} from 'node:path';
import {tmpdir} from 'node:os';
import {createAttachmentCache,sealAttachment} from '../attachment-cache.mjs';
import {createIncomingStage} from '../file-receipt.mjs';

const day=24*60*60*1000;
const desc={name:'文档.txt',size:4};
const valid=()=>true;
const exists=p=>lstat(p).then(()=>true,e=>{if(e.code==='ENOENT')return false;throw e;});
async function fixture() {
  const base=await realpath(await mkdtemp(join(tmpdir(),'mouseroam-review-cache-')));
  let clock=Date.now();
  const open=(name='default')=>createAttachmentCache(join(base,name),{base,now:()=>clock});
  return {base,open,tick:()=>clock+=day+1};
}
async function commit(target,name=desc.name) {
  const path=join(target.pinned.path,name);
  await writeFile(path,'data',{flag:'wx'});
  target.stored({path,bytes:4},await lstat(path,{bigint:true}));
  return path;
}

test('a delayed last-write time requires identical bytes and the same staged file',async()=>{
  const {base}=await fixture();
  const offer={...desc,sha256:createHash('sha256').update('data').digest('hex')};
  const later=Math.ceil(Date.now()/1000)+60;
  for(const change of ['time','content','identity']){
    const stage=await createIncomingStage(base);
    try {
      await stage.file.writeFile('data');
      await stage.file.sync();
      const file={
        stat:options=>stage.file.stat(options),
        async close(){
          await stage.file.close();
          if(change==='identity')await rename(stage.temporary,join(base,'saved'));
          if(change!=='time')await writeFile(stage.temporary,change==='content'?'evil':'data');
          await utimes(stage.temporary,later,later);
        }
      };
      const sealed=sealAttachment({...stage,file},offer);
      if(change==='time')assert.equal((await sealed).mtimeNs,BigInt(later)*1000000000n);
      else await assert.rejects(sealed,{reason:'destination'});
    } finally { await stage.cleanup(); }
  }
});

test('reuse belongs to one live selection and stops at replacement, expiry or revocation',async()=>{
  const {open,tick}=await fixture();
  const cache=open();
  const selection={id:'same'};
  let received=0;
  const get=(key,current=valid)=>cache.prepare([desc],t=>{received++;return commit(t);},current,key);
  const [first]=await get(selection);
  assert.deepEqual(await get(selection),[first]);
  assert.equal(received,1);
  await assert.rejects(get(selection,()=>false),{reason:'cancelled'});
  const [other]=await get({id:'same'});
  assert.notEqual(other,first);
  await rename(first,first+'.saved');
  await writeFile(first,'edit');
  const [replacement]=await get(selection);
  assert.notEqual(first,replacement);
  tick();
  const [later]=await get(selection);
  assert.notEqual(later,replacement);
  assert.equal(await exists(replacement),false);
  assert.equal(await readFile(first,'utf8'),'edit');
  assert.equal(received,4);
});

test('attachment lifetime survives a restart and spaces cannot sweep each other',async()=>{
  const {open,tick}=await fixture();
  const [a]=await open().prepare([desc],t=>commit(t),valid);
  const [b]=await open('home').prepare([desc],t=>commit(t),valid);
  assert.notEqual(dirname(dirname(a)),dirname(dirname(b)));
  await open().prune();
  assert.equal(await readFile(a,'utf8'),'data');
  tick();
  await open().prune();
  assert.equal(await exists(a),false);
  assert.equal(await exists(dirname(a)),false);
  assert.equal(await readFile(b,'utf8'),'data');
});

test('no path on missing receipts or failed batches, even while file handles drain',async()=>{
  const {open}=await fixture();
  const cache=open();
  let partial;
  await assert.rejects(cache.prepare([desc,desc],async t=>{partial=await commit(t);},valid));
  assert.equal(await exists(partial),false);
  const late=Promise.withResolvers();
  await assert.rejects(cache.prepare([desc],async t=>{
    const drained=t.started();
    commit(t).then(p=>{partial=p;late.resolve();},late.reject).finally(drained);
    throw Error('abort');
  },valid),/abort/);
  await late.promise;
  assert.equal(await exists(partial),false);
  let active=true;
  await assert.rejects(cache.prepare([desc],async t=>{partial=await commit(t);active=false;},()=>active));
  assert.equal(await exists(partial),false);
});

test('cache never removes replaced files, foreign entries or a link target',async()=>{
  const {base,open,tick}=await fixture();
  const [path]=await open().prepare([desc],t=>commit(t),valid);
  const extra=join(dirname(path),'other.txt');
  await writeFile(extra,'keep');
  const source=join(base,'source.txt');
  await rename(path,source);
  await symlink(source,path);
  tick();
  await open().prune();
  assert.equal(await readFile(source,'utf8'),'data');
  assert.equal(await readFile(extra,'utf8'),'keep');
  assert.ok((await lstat(path)).isSymbolicLink());
});

test('a deferred folder cannot bypass the attachment limit or be reported as a full disk',async()=>{
  const {open}=await fixture();
  const cache=open(), folder={name:'folder',folder:true,size:0};
  for (const [files,size] of [[[folder],2**30+1],[[folder,desc],2**30],[[folder,{...desc,size:2**30}],6]]) {
    await assert.rejects(cache.prepare(files,async target=>{
      target.reserve({...folder,size},size+(files[1]?.size??0));
    },valid,{}, {relay:true}),{reason:'limit'});
  }
});

test('reject folders, over-budget requests, too many files, duplicate jobs and mismatched sizes',async()=>{
  const {base,open}=await fixture();
  const cache=open();
  let deliveries=0;
  const receive=()=>{deliveries++;};
  for(const list of [[],[{...desc,folder:true}],[{...desc,size:1024**3},desc],Array(17).fill(desc)]){
    await assert.rejects(cache.prepare(list,receive,valid));
  }
  assert.equal(deliveries,0);
  assert.deepEqual(await readdir(base),[]);
  await cache.prepare([desc],async t=>{
    await assert.rejects(cache.prepare([desc],receive,valid),{reason:'busy'});
    await commit(t);
  },valid);
  await assert.rejects(cache.prepare([{...desc,size:1024**3}],receive,valid),{reason:'full'});
  await assert.rejects(cache.prepare([desc],async t=>t.stored({path:join(t.pinned.path,'x'),bytes:3},
    {isFile:()=>true,size:3n}),valid),{reason:'destination'});
  assert.equal(deliveries,0);
});
