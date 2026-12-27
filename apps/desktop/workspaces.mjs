// SPDX-License-Identifier: MPL-2.0
import { createHmac, createHash, randomUUID, randomBytes, timingSafeEqual } from 'node:crypto';
import { mkdir, readFile, writeFile, rename, lstat } from 'node:fs/promises';
import { dirname } from 'node:path';
import { createSocket } from 'node:dgram';
import { decodePair } from './pair-store.mjs';
import { discoveryFingerprint, isLocalIPv4 } from './discovery.mjs';
import { openPreferences } from './preferences.mjs';
import { openCache, offlinePlan } from './mesh-cache.mjs';

const validId = id => typeof id === 'string' && /^(default|[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12})$/.test(id);
const validName = name => typeof name === 'string' && name === name.trim() && name.length > 0 &&
  name.length <= 32 && !/[\x00-\x1f\x7f]/.test(name);
export function workspacePath(base,id) {
  if (!validId(id)) throw Error('Invalid workspace');
  return id === 'default' ? base : base+'.space-'+id;
}

export function validateIndex(value) {
  const items=value?.items;
  if (value?.version!==1 || typeof value.locked!=='boolean' || !Array.isArray(items) ||
      !items.length || items.length>16 || items[0]?.id!=='default' ||
      items.some(item=>!validId(item?.id)||!validName(item.name)) ||
      new Set(items.map(x=>x.id)).size!==items.length || new Set(items.map(x=>x.name)).size!==items.length ||
      !items.some(x=>x.id===value.active)) throw Error('Invalid workspace index');
  return {version:1,active:value.active,locked:value.locked,items:items.map(({id,name})=>({id,name}))};
}
export async function loadIndex(base) {
  try { return validateIndex(JSON.parse(await readFile(base+'.workspaces.json','utf8'))); }
  catch(error) {
    if(error.code!=='ENOENT') throw error;
    return {version:1,active:'default',locked:false,items:[{id:'default',name:'默认空间'}]};
  }
}
export async function saveIndex(base,value) {
  const file=base+'.workspaces.json',temp=file+'.'+randomUUID()+'.tmp';
  const data=JSON.stringify(validateIndex(value));
  await mkdir(dirname(base),{recursive:true,mode:0o700});
  await writeFile(temp,data,{mode:0o600,flag:'wx'});
  await rename(temp,file);
}
export function editIndex(index,{action,name,id}) {
  const next=structuredClone(index);
  if(action==='create') {
    next.active=randomUUID();
    next.items.push({id:next.active,name:name?.trim()});
    next.locked=true;
  } else if(action==='rename') next.items.find(x=>x.id===index.active).name=name?.trim();
  else if(action==='select') { next.active=id; next.locked=true; }
  else if(action==='auto'||action==='lock') next.locked=action==='lock';
  else throw Error('Unknown action');
  return validateIndex(next);
}
export function uniqueMatch(index,matches) {
  const hits=index.items.filter(item=>matches.has(item.id));
  return !index.locked && hits.length===1 ? hits[0].id : null;
}

// Derive a purpose-specific key. Neither workspace names nor stable identifiers go on the LAN.
const keys=new Map();
// The hub stores only each member's token digest. Bind this proof to that hub's
// certificate as well. A membership proof never substitutes for login over TLS.
const memberKey=(fp,verifier)=>createHash('sha256').update('MouseRoam member presence v1\0')
  .update(fp).update(verifier).digest();

// Two ordinary members are both guests of the hub. Use their authenticated
// direct-link direction for the challenge, so neither can answer its own query.
// Equality includes the lease to invalidate open listeners on renewal.
class MemberProof extends Uint8Array {
  constructor(link,self,issued,expires){
    super(createHmac('sha256',Buffer.from(link.token,'hex')).update('MouseRoam signed member presence v1').digest());
    this.direction=link.listener===self?'host':'guest';
    this.issued=issued;
    this.expires=expires;
  }
  equals(other){
    return other instanceof MemberProof && this.direction===other.direction &&
      this.issued===other.issued && this.expires===other.expires && timingSafeEqual(this,other);
  }
}
function proofRole(key,role){
  if(!(key instanceof MemberProof))return role;
  const now=Date.now();
  return role==='guest' && key.issued<=now && now<key.expires ? key.direction : undefined;
}
function signedProofs(pair,sealed) {
  try{
    const record=openCache(pair,sealed);
    const plan=offlinePlan(pair,record);
    if(!plan)return [];
    return plan.links.map(link=>new MemberProof(link,record.roster.self,plan.issued,plan.expires));
  }catch{return [];}
}
export async function presenceKeys(path,role) {
  if(!['host','guest'].includes(role))return [];
  const file=path+'.pair-'+role+'.json';
  const stat=await lstat(file,{bigint:true});
  if(!stat.isFile())return [];
  const tag=[stat.ino,stat.size,stat.mtimeNs,stat.ctimeNs].join('/');
  let entry=keys.get(file),pair;
  if(entry?.tag!==tag){
    keys.delete(file);
    pair=await decodePair(await readFile(file,'utf8'), {quiet:true});
    const fp=discoveryFingerprint(pair.cert);
    if(!fp || pair.pending || typeof pair.token!=='string' || !/^[a-f0-9]{64}$/.test(pair.token) ||
        (pair.groupMember!==undefined && (role!=='guest' || pair.groupMember!==true)))return [];
    const binding=createHash('sha256').update(pair.token).digest('hex');
    const key=pair.groupMember ? memberKey(fp,binding) :
      createHash('sha256').update('MouseRoam presence v1\0').update(pair.token).digest();
    entry={tag,fp,binding,key,trust:pair.groupMember ? binding : fp};
    keys.set(file,entry);
  }
  const prefs=await openPreferences({path,defaults:{}});
  if(await prefs.trust(entry.trust)!=='trusted'){keys.delete(file);return [];}
  const result=[entry.key];
  const {groupRegistry:registry,meshCache}=prefs.read();
  if(role==='host' && registry?.binding===entry.binding){
    for(const {verifier} of registry.members){
      if(await prefs.trust(verifier)==='trusted')result.push(memberKey(entry.fp,verifier));
    }
  }
  if(role==='guest' && meshCache){
    const digest=createHash('sha256').update(meshCache).digest('hex');
    if(entry.cacheDigest!==digest){
      // Cache only the purpose-specific proofs, never the private identity or
      // direct-link credentials. Rotation of either file invalidates the cache.
      pair??=await decodePair(await readFile(file,'utf8'), {quiet:true});
      if(discoveryFingerprint(pair.cert)!==entry.fp ||
        createHash('sha256').update(pair.token).digest('hex')!==entry.binding)return [];
      entry.proofs=signedProofs(pair,meshCache);
      entry.cacheDigest=digest;
    }
    result.push(...entry.proofs.filter(key=>proofRole(key,role)));
  }
  return result;
}
export async function presenceKey(path,role) {
  return (await presenceKeys(path,role))[0];
}
const proof=(key,kind,role,nonce)=>createHmac('sha256',key).update([kind,role,nonce].join('/')).digest('hex');
const equal=(a,b)=>timingSafeEqual(Buffer.from(a),Buffer.from(b));
const group='239.255.39.12';
const port=39512;
export function presenceListener(address,keys,role,loopback=false,stillTrusted=()=>true) {
  const allowed=Array.isArray(keys)?keys:[keys];
  const socket=createSocket({type:'udp4',reuseAddr:true});
  let closed=false;
  const close=()=>{closed=true;try{socket.close();}catch{}};
  socket.on('error',close);
  socket.on('message',async(bytes,from)=>{
    if(bytes.length>130 || !isLocalIPv4(from.address,loopback))return;
    const match=/^MR2 (guest|host) ([a-f0-9]{32}) ([a-f0-9]{64})$/.exec(bytes.toString());
    if(!match)return;
    const expectedRole=match[1]==='guest'?'host':'guest';
    const key=allowed.find(k=>proofRole(k,role)===expectedRole && equal(match[3],proof(k,'query',match[1],match[2])));
    if(!key)return;
    try{
      if(await stillTrusted(key) && !closed && proofRole(key,role)===expectedRole)
        socket.send(proof(key,'reply',match[1],match[2]),from.port,from.address,()=>{});
    }catch{/* Fail closed when trust cannot be rechecked. */}
  });
  socket.bind(loopback?0:port,loopback?address:'0.0.0.0',()=>{
    if(!loopback)try{socket.addMembership(group,address);}catch{close();}
  });
  return {socket,close,get closed(){return closed;}};
}
export async function probePresence(address,entries,localPort) {
  const socket=createSocket('udp4'),matches=new Set(), expected=new Map();
  try {
    await new Promise(resolve=>{
      const timeout=setTimeout(resolve,800);
      socket.on('error',()=>{clearTimeout(timeout);resolve();});
      socket.on('message',(bytes,from)=>{
        if(bytes.length!==64 || !isLocalIPv4(from.address,!!localPort))return;
        const entry=expected.get(bytes.toString());
        if(entry && proofRole(entry.key,entry.role)) matches.add(entry);
      });
      socket.bind(0,address,()=>{
        if(!localPort)try{socket.setMulticastInterface(address);socket.setMulticastTTL(1);}catch{return;}
        for(const entry of entries){
          const key=entry.key,role=proofRole(key,entry.role);
          if(!role)continue;
          const nonce=randomBytes(16).toString('hex');
          expected.set(proof(key,'reply',role,nonce),entry);
          socket.send(['MR2',role,nonce,proof(key,'query',role,nonce)].join(' '),
            localPort||port,localPort?address:group,()=>{});
        }
      });
    });
    return new Set([...matches].filter(e=>proofRole(e.key,e.role)).map(e=>e.id));
  }finally{try{socket.close();}catch{}}
}
