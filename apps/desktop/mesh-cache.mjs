// SPDX-License-Identifier: MPL-2.0
import {createHash,createCipheriv,createDecipheriv,hkdfSync,randomBytes,X509Certificate} from 'node:crypto';
import {verifyGrant,meshSecret} from './mesh-grant.mjs';

// Only the current workspace's confirmed pairing can open this envelope.
// This is separate from pairing storage and never returned by the settings API.
function validGuest(pair) {
  return pair && !pair.pending && !pair.key && typeof pair.token==='string' &&
    /^[a-f0-9]{64}$/.test(pair.token) && (pair.groupMember===undefined || typeof pair.groupMember==='boolean');
}
function key(pair) {
  // Buffer.from(hex) otherwise silently accepts an incomplete or trailing byte.
  if(!validGuest(pair))throw new Error('Invalid workspace pairing');
  return hkdfSync('sha256',Buffer.from(pair.token,'hex'),new X509Certificate(pair.cert).raw,'MouseRoam workspace offline identity 1',32);
}
export function sealCache(pair,record) {
  const iv=randomBytes(12);
  const cipher=createCipheriv('aes-256-gcm',key(pair),iv);
  const data=Buffer.concat([cipher.update(JSON.stringify(record),'utf8'),cipher.final()]);
  return Buffer.concat([iv,cipher.getAuthTag(),data]).toString('base64');
}
export function openCache(pair,entry) {
  if(!entry || typeof entry!=='string' || entry.length>180000)return;
  try {
    const bytes=Buffer.from(entry,'base64');
    if(bytes.length<=28 || bytes.toString('base64')!==entry)return;
    const decipher=createDecipheriv('aes-256-gcm',key(pair),bytes.subarray(0,12));
    decipher.setAuthTag(bytes.subarray(12,28));
    return JSON.parse(Buffer.concat([decipher.update(bytes.subarray(28)),decipher.final()]).toString());
  }catch{return;}
}

export function offlinePlan(pair,record,now=Date.now()) {
  if(!record || !validGuest(pair))return;
  const {identity,roster,grant,epoch,issued}=record;
  const body=verifyGrant(pair,grant,{minEpoch:epoch,minIssued:issued,now});
  if(!body?.free || epoch!==body.epoch || issued!==body.issued || roster?.free!==true || roster.paused ||
    !identity || !Array.isArray(roster.devices))return;
  const self=roster.self;
  if((self==='first')===!!pair.groupMember || !body.members.some(m=>m.id===self && m.cert===identity.cert) ||
    !roster.devices.some(d=>d?.id===self))return;
  const members=body.members.filter(m=>m.id!==self && roster.devices.some(d=>d?.id===m.id));
  if(!members.length)return;
  try {
    const links=members.map(member=>{
      const token=meshSecret(identity,self,member,pair.cert,body.epoch);
      const listen=self<member.id;
      const host=listen ? body.members.find(m=>m.id===self) : member;
      // A deterministic rendezvous after both sides restart without the administrator.
      const port=22000+createHash('sha256').update('mesh-port:'+token).digest().readUInt32BE(0)%24000;
      return {peer:member.id,listener:host.id,cert:host.cert,address:host.ip,token,mesh:true,port};
    });
    const expires=Math.min(body.expires,new X509Certificate(pair.cert).validToDate.getTime(),
      ...body.members.map(member=>new X509Certificate(member.cert).validToDate.getTime()));
    return {links,issued,expires};
  }catch{return;}
}
