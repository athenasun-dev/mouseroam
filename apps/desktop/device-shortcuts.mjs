// SPDX-License-Identifier: MPL-2.0
import {createHash} from 'node:crypto';
import {bindingError, jumpError} from './ui/history-shortcut.mjs';

export function validJumpKeys(saved) {
  return saved && typeof saved.binding==='string' && /^[a-f0-9]{64}$/.test(saved.binding)
    && Array.isArray(saved.keys) && saved.keys.length<=64 && saved.keys.every(row=>row && typeof row==='object') && saved.keys.every(({id,mask,key,...extra},i,all)=>
      typeof id==='string' && /^(?:hub|first|[a-f0-9]{32})$/.test(id) && !Object.keys(extra).length
      && !bindingError({mask,key,winV:false}) && !jumpError({mask,key},null,all.slice(0,i))
      && !all.slice(0,i).some(other=>other.id===id));
}

// The native adapter gets only local HID chords and opaque short-lived handles.
// Neither online seat numbers nor device names identify a shortcut destination.
export function deviceShortcuts({preferences,binding,member,enabled,send,jump}) {
  let handles=new Map(), last='', revision=0;
  function read(values=preferences.read()) {
    const scope=binding(), saved=values.deviceShortcuts;
    const keys=scope && saved?.binding===scope ? saved.keys.filter(row=>member(row.id)) : [];
    return {scope:scope?createHash('sha256').update('shortcut-ui:'+scope).digest('hex').slice(0,24):'',keys};
  }
  function update(force=false) {
    const {scope,keys}=read();
    const history=preferences.read().historyBinding;
    const active=keys.filter(row=>enabled(row.id) && !jumpError(row,history,[])).slice(0,8);
    const signature=JSON.stringify([scope,active]);
    if(!force && last===signature)return;
    last=signature;
    handles=new Map();
    const fields=['jump-keys',String(active.length)];
    for(const {mask,key,id} of active) {
      const handle=String(++revision);
      fields.push(String(mask*256+key),handle);
      handles.set(handle,id);
    }
    send(fields.join(' '));
  }
  let writing=false;
  async function save(value) {
    if(writing)throw failure('busy');
    const {scope,keys}=read();
    if(!scope || !value || value.scope!==scope || !member(value.id))throw failure('offline');
    const next=keys.filter(row=>row.id!==value.id);
    if(value.chord!==null) {
      const {mask,key}=value.chord??{};
      next.push({id:value.id,mask,key});
    }
    const payload={binding:binding(),keys:next};
    if(!validJumpKeys(payload))throw failure('invalid-setting');
    writing=true;
    try {return await preferences.set('deviceShortcuts',payload);}
    finally {writing=false;}
  }
  function failure(reason){return Object.assign(Error(reason),{reason});}
  function trigger(handle) {
    update();
    const id=handles.get(handle);
    if(!id || !enabled(id) || !member(id))return false;
    jump(id);
    return true;
  }
  return {read,save,update,trigger};
}
