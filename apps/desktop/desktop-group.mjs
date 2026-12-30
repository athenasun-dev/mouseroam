// SPDX-License-Identifier: MPL-2.0
import {signGrant,verifyGrant} from './mesh-grant.mjs';
import {openCache,sealCache,offlinePlan} from './mesh-cache.mjs';
import {meshCoordinator} from './mesh-coordinator.mjs';
import {meshControl,rejection,replyLine} from './mesh-control.mjs';
import {meshLink} from './mesh-links.mjs';
import {meshRoaming} from './mesh-roaming.mjs';
import { createHash, randomBytes } from 'node:crypto';
import { hostname } from 'node:os';
import { createPairing, deviceName, makeIdentity } from './pairing.mjs';
import { createCopyOrder, createGroupSession, groupSides, groupCrossing } from './group-session.mjs';
import { groupProfileId, groupProfiles, matchGroupProfile, rememberGroupProfile } from './layout.mjs';
import { displayInfo, validScreens, screenBounds, screenPlacement } from './ui/layout-geometry.mjs';
import { createFileJobs } from './file-jobs.mjs';
import { createImageClipboard } from './clipboard-image.mjs';
import { normalizeText, maxBundleBytes } from './clipboard-rich.mjs';
import { discoveryFingerprint, isLocalIPv4 } from './discovery.mjs';

const ticket = () => randomBytes(16).toString('hex');
const deny = (reason='controller-unavailable') => { throw Object.assign(new Error('Group unavailable'),{reason}); };
const reverse = { left:'right',right:'left',up:'down',down:'up' };
const baseScreens = [[0,0,1920,1080]];
const keyOf = token => createHash('sha256').update(token).digest('hex');
const input = /^(?:move -?\d{1,4} -?\d{1,4}|button [0-2] [01]|wheel -?\d{1,4} -?\d{1,4}|key \d{1,3} [01]|history-request|screen-lock [01])$/;

// Only the original listening node accepts network membership. The keyboard owner
// can move without distributing the listener's private key to any other device.
export function desktopGroup({role,permissions,platform,refreshShortcuts,applyInputPolicy,address,port,pair,preferences,ipc,activate,status,localDisplays,filters,
  initialEdge,history,reportConnection,onRoster,onText,onImage,onTransfer,initialOwner,canStart,removeLocal,onRecovery}) {
  const hub = role === 'host';
  let registry = preferences.read().groupRegistry;
  if (!hub || registry?.binding !== keyOf(pair.token)) registry = {binding:keyOf(pair.token), members:[]};
  const records = new Map(registry.members.map(m=>[m.id,m]));
  let cache=hub?undefined:openCache(pair,preferences.read().meshCache);
  let authorizedUntil, recoveryTimer, roaming, bootstrapConnected=false;
  let signedRoster=!!cache?.epoch, mergeTimer, merging=false;
  const withdrawn=new Set(registry.withdrawn??[]);
  let lastIssued=0;
  let fixed=registry.fixed===true;
  let owner = registry.owner ?? initialOwner;
  let focus = owner, selected = 'first', previous, pendingOwner, switching, ready = false;
  let active = false, stopped = false, self = hub ? 'hub' : undefined;
  let layoutRevision=0, layoutKey, layoutTimer;
  let profiles=hub ? groupProfiles(registry) : [];
  let revision = 0, timer, waitTimer, saving = false, guestState, identity, localIP = address;
  let target, incomingFile, incomingImage, incomingText, textTarget, requested;
  const copies = createCopyOrder();
  function clearText() {
    incomingText=textTarget=undefined;
    onText(null);
  }
  // Select only fully validated content. Do not cancel other peers' in-flight
  // offers here: a newer image or file manifest may still be loading.
  function selectCopy(peer,id,stamp) {
    if (!copies.accept(peer,id,stamp)) return false;
    cancelRestore();
    incomingFile=incomingImage=undefined;
    clearText();
    return true;
  }
  // The relay can split a same-desk broadcast into individual sends. The
  // routing target alone is not proof of explicit cross-desk selection.
  function inScope(peer, directed) {
    if (!guestState || guestState.paused || peer===self) return false;
    const member=guestState.devices.find(d=>d.id===peer && d.online);
    return !!member && (directed===self ||
      (directed===undefined && (member.desk??'')===(preferences.read().deskName??'')));
  }
  let capacity=preferences.read().clipboardHistoryCapacity;
  const onlineIds=()=>[...peers.keys()].filter(online);
  let offer, enabled = true, peerReady = false;
  const peers = new Map();
  const routes = new Map();
  const links = new Map();
  const authorized=()=>!stopped && (!isolated || (Date.now()>=(cache?.issued??0) && Date.now()<authorizedUntil));
  const permits=(id,kind)=>authorized() && !merging && permissions(id)[kind] && links.get(id)?.remoteAccess?.[kind]!==false;
  const canSendCopy=(link,kind)=>!guestState?.paused && filters(kind).send &&
    permits(link.id,kind==='file'?'files':'text') && link.remoteReceive?.[kind]!==false;
  function updateLinkAccess(link,announce=false) {
    const id=link.id;
    link.jobs.refreshClipboardAccess();
    if(announce)link.channel?.send({type:'access',value:permissions(id),
      receive:Object.fromEntries(['text','image','file'].map(k=>[k,filters(k).receive]))});
    if(!canSendCopy(link,'image'))link.image.revokeOutgoing();
    if(!permits(id,'control') && control.state()?.peer===id)control.cancel();
    if(!permits(id,'files')){
      link.jobs.resetDragPreview();
      link.jobs.clearIncomingClipboard();
      if(incomingFile===id)incomingFile=undefined;
    }
    if(!permits(id,'text')){
      if(incomingText===id)clearText();
      link.image.clearIncoming();link.image.revokeOutgoing();
      if(incomingImage===id)incomingImage=undefined;
    }
  }
  const remoteFiles=new Map(), localFiles=new Map(), selections=new Map();
  function cancelRestore() {
    for (const request of selections.values()) request.finish();
  }
  function refreshSharedDesk() {
    if (incomingText && !inScope(incomingText,textTarget)) clearText();
    for (const [id,link] of links) {
      if (inScope(id)) continue;
      link.jobs.leaveSharedDesk();
      link.image.leaveSharedDesk();
    }
    for (const request of selections.values()) {
      if (!inScope(request.link.id,request.directed)) request.finish();
    }
  }
  function rememberFile(map,id,value) {
    map.set(id,value);
    while (map.size>30) map.delete(map.keys().next().value);
  }
  function resetFiles() {
    localFiles.clear(); remoteFiles.clear();
    cancelRestore();
  }
  // Wait for the coordinator's broadcast and the local settings write.
  let pendingClear;
  function applyClear(epoch, broadcast) {
    const saved = history.observeGroupEpoch(epoch, broadcast);
    if (!saved) return;
    resetFiles();
    clearText();
    if (broadcast) pendingClear?.finish(saved);
  }
  async function requestClear() {
    if (pendingClear || saving) deny('busy');
    const confirmed = new Promise(resolve => {
      const timer = setTimeout(() => pendingClear?.finish(undefined), 5000).unref();
      pendingClear = { finish(result) {
        clearTimeout(timer);
        pendingClear = undefined;
        resolve(result);
      }};
    });
    post({type:'clear'});
    const saved = await confirmed;
    if (saved === undefined) deny('offline');
    if (!saved) deny('settings-unavailable');
    return {};
  }
  function restore(id) {
    const entry=remoteFiles.get(id);
    const link=links.get(entry?.peer);
    if (!link || !inScope(link.id,entry.directed) || selections.has(id)) return;
    cancelRestore();
    return new Promise(resolve=>{
      const finish=value=>{clearTimeout(timer);selections.delete(id);resolve(value);};
      const timer=setTimeout(()=>finish(),15000).unref();
      selections.set(id,{link,finish,directed:entry.directed});
      link.control({command:'history-fetch',id});
    });
  }
  const established = new Set();
  const online = id => peers.get(id)?.online;
  const allowFixed=(a,b)=>!peers.get(a)?.blocked?.has(b) && !peers.get(b)?.blocked?.has(a);
  const send = (id,data) => {
    if (stopped) return;
    if (hub && id === 'hub') client(data);
    else ipc({type:'group:send',id,data});
  };
  const post = data => hub ? dispatch('hub',data) : send('hub',data);
  const native = line => ipc({type:'group:native',line});
  let isolated=false, expiry, jumpTarget, election, heartbeat;
  function coordinate(){
    if(!guestState || stopped)return;
    if(!election){
      election=meshCoordinator({self,send:(id,msg)=>links.get(id)?.channel?.send(msg),changed:refresh});
      heartbeat=setInterval(election.pulse,500).unref();
    }
    const seat=control.state();
    election.update([self,...[...links.values()].filter(l=>l.ready).map(l=>l.id)],
      seat?.confirmed && !seat.out ? seat.peer:self);
    refresh();
  }
  const free=()=>guestState?.free===true;
  const control=meshControl({
    send:(id,msg)=>links.get(id)?.channel?.send(msg),
    native(line,placement){
      if(line.startsWith('offer '))return land(line,placement);
      native(line);
    },changed:coordinate,
    across(peer,line,placement){
      const to=neighbour(peer,line,placement?.point)?.id;
      if(to===self || (links.get(to)?.ready && permits(to,'control')))jumpLocal(to);
    }
  });
  function refresh(){
    if(!guestState || stopped)return;
    const seat=control.state();
    const reachable=[self,...[...links.values()].filter(l=>l.ready).map(l=>l.id)];
    // Only show addresses observed on authenticated channels. Keep the signed
    // snapshot unchanged so discovery cannot change the next offline grant.
    const devices=isolated ? guestState.devices.map(d=>({
      ...d,online:reachable.includes(d.id),
      ip:d.id===self ? [...links.values()].find(l=>l.ready)?.endpoint?.local : links.get(d.id)?.endpoint?.peer,
    })):guestState.devices;
    const view={...guestState,devices,authorizedUntil,administrator:'hub',...election?.state(),isolated,edge:localEdge,target};
    if(free()){
      view.focus=seat?.confirmed && seat.out?seat.peer:self;
      view.source=seat?.confirmed && !seat.out?seat.peer:self;
      view.direct=reachable;
    }
    reportConnection?.(devices.some(d=>d.id!==self && d.online));
    refreshShortcuts?.();
    status.publishGroup(view);
  }
  function jumpLocal(to){
    if(to!==self && (!links.get(to)?.ready || !permits(to,'control')))deny('offline');
    control.cancel();
    jumpTarget=undefined;
    if(to!==self){
      jumpTarget={to,until:Date.now()+800};
      native('group-jump');
    }
  }
  function neighbour(from,line,point){
    const [,edge,value]=line.split(' ');
    return groupCrossing(guestState.devices,from,edge,Number(value),point);
  }
  function land(line,placement){
    const edge=reverse[line.split(' ')[1]];
    if(!edge)return;
    let spans;
    if(placement){
      const local=guestState.devices.find(d=>d.id===self);
      const rect=local?.screens.find(r=>JSON.stringify(r)===JSON.stringify(placement.rect));
      if(!rect || !Number.isInteger(placement.fraction) || placement.fraction<0 || placement.fraction>10000)return;
      const axis=['left','right'].includes(edge)?1:0;
      const lo=rect[axis],hi=lo+rect[axis+2];
      spans=['layout-spans',edge,lo,hi,...rect,lo,hi].join(' ');
      const parts=line.split(' ');
      parts[2]=placement.fraction;
      line=parts.join(' ');
    }
    localEdge=undefined;
    setEdge(edge);
    if(spans)native(spans);
    const source=free()?control.state()?.peer:guestState?.owner;
    applyInputPolicy?.(guestState?.devices.find(d=>d.id===source)?.platform??null);
    native(line);
  }
  function localInput(line,point){
    if(typeof line!=='string'||merging||!authorized())return;
    if(/^group-jump [0-8]$/.test(line)){
      const to=guestState.devices.filter(d=>d.online)[Number(line.at(-1))-1]?.id ?? previous;
      if(to===self || (links.get(to)?.ready && permits(to,'control')))jumpLocal(to);
      return;
    }
    let to,placement;
    if(line.startsWith('group-next ') && point)placement={point};
    if(line.startsWith('offer ')){
      if(jumpTarget?.until>Date.now())to=jumpTarget.to;
      else {
        placement=neighbour(self,line,point);
        to=placement?.id;
      }
      jumpTarget=undefined;
      if(!links.get(to)?.ready || !permits(to,'control'))to=undefined;
      if(to)previous=to;
    }
    if(rejection(line).line==='return' || line==='leave')links.get(control.state()?.peer)?.jobs.resetDragPreview();
    control.local(line,to,placement);
  }
  const members = () => ipc({type:'group:members',members:[...records.values()],withdrawn:[...withdrawn]});
  const full = () => records.size >= 62 || [...peers.values()].filter(p=>p.online).length>=8;
  const busy = () => [...peers.values()].some(p=>p.online && p.busy);
  const present=()=>[...peers.values()].filter(p=>p.online);
  const save = async (next=owner,placement) => {
    const members=[...records.values()];
    const changed=!!registry.fixed!==fixed || registry.owner!==next ||
      JSON.stringify(members)!==JSON.stringify(registry.members);
    const retained=id=>id==='hub' || id==='first' || records.has(id);
    const layouts=rememberGroupProfile(profiles,present(),placement)
      .filter(profile=>profile.positions.every(p=>retained(p.id)));
    const positions=[...peers.values()].filter(p=>retained(p.id)).map(({id,origin,screens,form,info})=>
      ({id,origin:placement?.id===id ? placement.origin : origin,screens,form,info}));
    const value = {binding:registry.binding,owner:next,fixed,members,withdrawn:[...withdrawn],
      epoch:(registry.epoch??1)+Number(changed),
      placed:!!placement || !!registry.placed,order:positions.map(p=>p.id),positions,layouts};
    await preferences.set('groupRegistry',value);
    registry = value;
    profiles=layouts;
  };
  function define(id,name) {
    const saved = registry.positions?.find(item=>item.id===id);
    const screens = saved?.screens ?? baseScreens;
    const left = Math.max(0,...[...peers.values()].map(p=>p.origin[0]+screenBounds(p.screens).right));
    peers.set(id,{id,name,online:false,screens,form:saved?.form,info:displayInfo(screens,saved?.info),origin:saved?.origin ?? [left,0]});
  }
  if (hub) {
    define('hub',deviceName(hostname()) || '主机');
    define('first',pair.peerName || '设备 2');
    for (const {id,name} of records.values()) define(id,name);
    members();
  }
  const coordinator = createGroupSession({host:'hub',deliver(id,msg) {
    if(msg.type==='copy' && msg.target===undefined &&
        peers.get(msg.source)?.desk!==peers.get(id)?.desk)return;
    if (msg.type === 'copy' || msg.type === 'clear') send(id,msg);
  }});
  function publish() {
    if (!active || stopped) return;
    const list = [...peers.values()].map(({id,name,online,ip,screens,origin,form,info,desk,platform,grants})=>({id,name,online,ip,screens,origin,form,info,desk,platform,grants}));
    const enabled=!fixed && list.every(d=>!d.online || peers.get(d.id).mesh);
    let grant;
    try{
      const members=[...peers.values()].filter(p=>p.online && p.id!=='hub' && p.mesh)
        .map(({id,cert,ip})=>({id,cert,ip}));
      lastIssued=Math.max(Date.now(),lastIssued);
      grant=signGrant(pair,{epoch:registry.epoch??1,issued:lastIssued,free:enabled,members});
    }catch{ /* Older pair types retain online-only access. */ }
    for (const p of peers.values()) if (p.online) send(p.id,{type:'roster',self:p.id,owner,focus,selected,
      revision,layoutRevision,capacity,historyEpoch:coordinator.state().epoch,devices:list,waiting:pendingOwner,free:enabled,paused:fixed && !online(owner),
      ...(p.id!=='hub' && p.grants && {grant,grantProtocol:1})});
  }
  function reset() {
    clearTimeout(timer);
    switching = undefined;
    revision++;
    for (const p of peers.values()) if (p.online) send(p.id,{type:'reset'});
    focus = owner;
  }
  function nextTarget() {
    if (selected === owner || !online(selected)) selected = [...peers.keys()].find(id=>id!==owner && online(id));
  }
  function linkDevices(id) {
    const node = peers.get(id);
    for (const [other,p] of peers) {
      if (other===id || !p.online) continue;
      const key = [id,other].sort().join('/');
      if (established.has(key)) continue;
      established.add(key);
      const token = randomBytes(32).toString('hex');
      const listener = id<other ? id : other;
      const host = peers.get(listener);
      for (const [a,b] of [[id,other],[other,id]]) {
        send(a,{type:'link',mesh:node.mesh && p.mesh,peer:b,listener,cert:host.cert,address:host.ip,token});
      }
    }
  }
  function refreshLayout(membershipChanged) {
    const devices=present();
    const key=groupProfileId(devices);
    if(!membershipChanged && key===layoutKey)return;
    layoutKey=key;
    const expected=++layoutRevision;
    clearTimeout(layoutTimer);
    const positions=matchGroupProfile(profiles,devices);
    if(!positions)return;
    function restore(){
      if(!active || stopped || layoutRevision!==expected)return;
      for(const {id,origin} of positions)peers.get(id).origin=origin;
    }
    // A short outage or a partial reconnect should not move the remaining
    // screens. Persist profiles only on explicit, revision-checked edits.
    if(membershipChanged && devices.length<peers.size){
      layoutTimer=setTimeout(()=>{
        if(!active || stopped || layoutRevision!==expected)return;
        restore();
        layoutRevision++;
        publish();
      },1000).unref();
    }else restore();
  }
  function hello(id,message) {
    const peer = peers.get(id);
    if (!peer || !peer.ip || !validScreens(message.screens) || typeof message.cert!=='string' || message.cert.length>4096) return;
    const was = peer.online, pendingDisplay=peer.displayPending;
    peer.blocked=new Set(Array.isArray(message.blocked)?message.blocked.filter(id=>peers.has(id)):[]);
    if(fixed && !allowFixed(owner,switching?.to??focus))reset();
    peer.grants=message.grants===1;
    peer.platform=['mac','windows'].includes(message.platform)?message.platform:undefined;
    peer.desk=typeof message.desk==='string' && message.desk.length<=32 ? message.desk:'';
    if (['tower','laptop','book','mini'].includes(message.form)) peer.form=message.form;
    peer.displayPending=message.displayPending===true;
    peer.displayId=typeof message.displayId==='string' && /^[a-f0-9]{32}$/.test(message.displayId)
      ? message.displayId : undefined;
    Object.assign(peer,{mesh:message.mesh===2,online:true,info:displayInfo(message.screens,message.info),cert:message.cert,screens:message.screens,filters:message.filters});
    if (id===owner && Number.isInteger(message.capacity) && message.capacity>=1 && message.capacity<=30) capacity=message.capacity;
    if (!registry.placed && (!was || pendingDisplay)) {
      const [root,first,...rest]=peers.values();
      root.origin=[0,0];
      first.origin=screenPlacement(root.screens,first.screens,initialEdge()??'right',preferences.read().hostPlacement?.offset??0,true);
      let last=first.origin[0]>0 ? first : root;
      for (const p of rest) {
        const delta=screenPlacement(last.screens,p.screens,'right',0,true);
        p.origin=delta.map((v,i)=>v+last.origin[i]);
        last=p;
      }
    }
    refreshLayout(!was);
    coordinator.attach(id,peer.screens,peer.origin,message.filters);
    nextTarget();
    if (!was) linkDevices(id);
    publish();
  }
  function lost(id,removed=false) {
    const p = peers.get(id);
    if (!p) return;
    const was=p.online;
    p.online=false;
    delete p.ip;
    delete p.busy;
    for (const key of established) if (key.split('/').includes(id)) established.delete(key);
    coordinator.detach(id,removed);
    if (removed) peers.delete(id);
    if(was || removed)refreshLayout(true);
    if (id===pendingOwner) pendingOwner=undefined;
    if (id===focus || id===owner || id===switching?.to) reset();
    nextTarget();
    publish();
    advance();
  }
  async function advance() {
    if (!pendingOwner || saving || !online(owner) || !online(pendingOwner) || busy()) return;
    saving=true;
    const to = pendingOwner;
    const wasFixed=fixed;
    try {
      fixed=true;
      await save(to);
      reset();
      owner=focus=to;
      previous=undefined;
      nextTarget();
    } catch { fixed=wasFixed;send(owner,{type:'error',reason:'无法保存主控设置。'}); }
    finally { pendingOwner=undefined; saving=false; publish(); }
  }
  function jump(to) {
    if (!online(owner) || !online(to) || !allowFixed(owner,to) || to===focus || saving) return;
    previous=focus;
    reset();
    if (to!==owner) selected=to;
    publish();
    requested=to!==owner ? {to,until:Date.now()+800} : undefined;
    if (requested) send(owner,{type:'jump'});
  }
  function routeInput(id,line,point,display) {
    if (typeof line!=='string' || !online(owner) || !online(id) || saving) return;
    if (id===owner && /^group-jump [0-8]$/.test(line)) {
      const slot=Number(line.at(-1));
      jump(slot ? onlineIds()[slot-1] : previous);
      return;
    }
    if (id===focus && id!==owner && line.startsWith('group-next ')) {
      const [,edge,value] = line.split(' ');
      const to=groupCrossing([...peers.values()],id,edge,Number(value),point)?.id;
      if (to && online(to)) jump(to);
      return;
    }
    if (id===owner && /^offer (left|right|up|down) \d{1,5}( [a-f0-9]{32})?$/.test(line) && focus===owner && !switching) {
      const [,edge,fraction,drag] = line.split(' ');
      const direct=requested?.until>Date.now();
      const placement=direct ? undefined : groupCrossing([...peers.values()],id,edge,Number(fraction),point);
      const to=direct ? requested.to : placement?.id;
      requested=undefined;
      if (!online(to) || !allowFixed(owner,to) || (drag && to!==selected)) { send(owner,{type:'native',line:'return'}); return; }
      selected=to;
      switching={to:selected,from:direct ? previous : focus};
      send(selected,{type:'offer',edge,line,placement});
      timer=setTimeout(()=>{ reset(); publish(); },480).unref();
      return;
    }
    if (id===switching?.to && line==='return') {
      clearTimeout(timer);
      switching=undefined;
      focus=owner;
      send(owner,{type:'native',...rejection(replyLine({line,display}))});
      publish();
      return;
    }
    if (id===switching?.to && line==='accepted') {
      clearTimeout(timer);
      previous=switching.from;
      switching=undefined;
      focus=id;
      send(owner,{type:'native',line});
      publish();
      return;
    }
    if ((id===owner && line==='leave') || (id===focus && id!==owner && (line==='return'||/^return-drag \d{1,5} [a-f0-9]{32}$/.test(line)))) {
      const other=id===owner ? (switching?.to ?? focus) : owner;
      if (other!==id) send(other,{type:'native',line});
      previous=focus; focus=owner; switching=undefined; clearTimeout(timer); publish();
      return;
    }
    if (id===owner && focus!==owner && input.test(line)) send(focus,{type:'native',line});
  }
  function dispatch(id,msg) {
    if (!active || !peers.has(id) || !msg) return;
    if (msg.type==='hello' && msg.filters && typeof msg.filters==='object') return hello(id,msg);
    if (!online(id)) return;
    if (msg.type==='busy') { peers.get(id).busy=!!msg.value; advance(); return; }
    if(msg.type==='port' && online(msg.to) && id<msg.to && Number.isInteger(msg.port)){
      send(msg.to,{type:'port',from:id,port:msg.port});return;
    }
    if (fixed && !online(owner)) return;
    if (msg.type==='input' && !free() && msg.revision===revision) return routeInput(id,msg.line,msg.point,msg.display);
    if (msg.type==='frame' && online(msg.to) && msg.to!==id && typeof msg.line==='string' && msg.line.length<=512 && msg.line.startsWith('file ')) {
      send(msg.to,{type:'frame',from:id,line:msg.line}); return;
    }
    if (msg.type==='text' && typeof msg.data==='string' && msg.data.length<90000) {
      coordinator.copy(id,{id:msg.id,kind:'text',body:Buffer.from(msg.data,'base64'),
        target:msg.target,directed:msg.directed,stamp:msg.stamp}); return;
    }
    if (msg.type==='place') {
      const device=peers.get(msg.to);
      if(!device || (!free() && id!==owner) || !Array.isArray(msg.origin) || msg.origin.length!==2
         || !msg.origin.every(v=>Number.isSafeInteger(v) && Math.abs(v)<200000))return;
      if(saving || pendingOwner || present().some(p=>p.displayPending) || (msg.layoutRevision!==layoutRevision &&
         !(msg.layoutRevision===undefined && id===owner))) {
        send(id,{type:'error',reason:'布局已更新，请按最新位置重试。'});
        return;
      }
      const expected=layoutRevision;
      clearTimeout(layoutTimer);
      saving=true;
      void save(owner,{id:msg.to,origin:msg.origin}).then(()=>{
        if(stopped)return;
        if(layoutRevision!==expected)return send(id,{type:'error',reason:'布局已更新，请按最新位置重试。'});
        device.origin=msg.origin;
        layoutRevision++;
        publish();
      }).catch(()=>send(id,{type:'error',reason:'布局未保存。'}))
        .finally(()=>{saving=false;advance();});
      return;
    }
    if (id!==owner || saving) return;
    if (free() && ['jump','offer','native'].includes(msg.type))return;
    if (msg.type==='jump') jump(msg.to);
    if (msg.type==='clear') coordinator.clear('hub');
    if (msg.type==='handoff' && msg.to!==owner && online(msg.to) && !pendingOwner) {
      pendingOwner=msg.to; publish(); advance();
    }

  }

  function sendHello() {
    if (!identity || stopped) return;
    const {localForm:form,localInfo:info,local,displayId}=localDisplays();
    post({type:'hello',mesh:2,grants:1,blocked:permissions.blockedControl(),platform,desk:preferences.read().deskName??'',form,info,capacity:preferences.read().clipboardHistoryCapacity,cert:identity.cert,screens:local ?? baseScreens,
      displayPending:!local,displayId,
      filters:Object.fromEntries(['text','image','file'].map(k=>[k,filters(k)]))});
  }
  function addLink(msg) {
    const id=msg.peer;
    if (!identity || !isLocalIPv4(msg.address,true)) return;
    if(links.has(id))disposeLink(id);
    const listener = self===msg.listener;
    const options={role:listener?'host':'guest',address:msg.address,
      newerCopy:(key,stamp,to)=>inScope(id,to) && copies.newer(id,key,stamp),
      acceptCopy:(key,stamp,to)=>links.get(id)===link && inScope(id,to) && selectCopy(id,key,stamp),
      pair:{cert:msg.cert,token:msg.token,...(listener && {key:identity.key})}};
    const sendFrame=line=>authorized() && links.get(id)===link && (link.ready ? link.channel.send({type:'frame',line}) : !isolated && post({type:'frame',to:id,line}));
    const local=preferences.read();
    const link={id,cached:!!msg.port,address:msg.address,port:msg.port,control:packet=>sendFrame('file '+JSON.stringify(packet))};
    link.jobs=createFileJobs({...options,allowFiles:()=>permits(id,'files'),receiveDirectory:local.receiveDirectory,sendFrame,
      allowHistorical:ref=>ref===undefined ? [...selections.values()].some(s=>s.link===link) : selections.get(ref)?.link===link,
      clipboardEnabled:local.fileClipboard,allowClipboardSend:()=>canSendCopy(link,'file'),
      allowClipboardReceive:()=>permits(id,'files') && filters('file').receive,
      nativeControl(line) { if (id===partner()) native(line); },
      onCopyFailure() { incomingFile=id; },
      onClipboard(direction,item,directed) {
        if (direction==='peer') {
          incomingFile=id;
          rememberFile(remoteFiles,item.id,{peer:id,directed});
          history.remember('file','peer',item);
        } else {
          let entries=localFiles.get(id);
          if (!entries) localFiles.set(id,entries=new Map());
          rememberFile(entries,item.id,{...item,directed});
        }
      },
      publish(transfer,directory) {
        routes.set(transfer.id,id);
        if (routes.size>100) routes.delete(routes.keys().next().value);
        onTransfer({...transfer,peerName:guestState?.devices.find(p=>p.id===id)?.name},directory);
        queueMicrotask(()=>post({type:'busy',value:[...links.values()].some(l=>l.jobs.transferring())}));
      }});
    link.image=createImageClipboard({...options,enabled:local.imageClipboard,send:sendFrame,
      allowSend:()=>canSendCopy(link,'image'),
      allowReceive:()=>!guestState?.paused && permits(id,'text') && filters('image').receive,
      onReceive(item) { incomingImage=id; incomingFile=undefined; onImage(item); }});
    links.set(id,link);
    if(msg.mesh){
      link.open=meshLink({listener,address:msg.address,port:msg.port,identity,pair:options.pair,
        announce:port=>{
          if(links.get(id)!==link)return;
          link.boundPort=port;
          if(!msg.port)post({type:'port',to:id,port});
        },
        changed(ready,endpoint){
          if(links.get(id)!==link)return;
          if(ready && (!authorized() || merging)){disposeLink(id);return;}
          link.ready=ready;
          link.endpoint=endpoint;
          if(ready && !merging)updateLinkAccess(link,true);
          if(!ready){
            control.lost(id);
            if(isolated && !link.cached){disposeLink(id);return;}
          }
          coordinate();
        },
        receive(packet){
          if(links.get(id)!==link || !link.ready || !authorized())return;
          if(packet.type==='access' && packet.value && typeof packet.value==='object') {
            link.remoteAccess=packet.value;
            link.remoteReceive=packet.receive;
            refreshShortcuts?.();
            updateLinkAccess(link);
            return;
          }
          if(packet.type==='coord')election?.receive(id,packet);
          if(packet.type==='input-recovery' && (packet.frame?.command==='input-recovered' || partner()===id))
            onRecovery?.(link,packet.frame);
          if(packet.type==='seat' && free()) {
            if(permits(id,'control'))control.receive(id,packet);
            else if(packet.seq===1 && typeof packet.line==='string' && packet.line.startsWith('offer '))
              link.channel?.send({type:'seat',ticket:packet.ticket,seq:1,line:'return'});
          }
          if(packet.type==='frame' && typeof packet.line==='string' && packet.line.length<=512)
            client({type:'frame',from:id,line:packet.line});
          if(packet.type==='copy' && (isolated || free()) && packet.kind==='text' && typeof packet.data==='string'
              && /^[a-f0-9]{32}$/.test(packet.id))client({...packet,source:id});
        }}).then(channel=>{
          if(links.get(id)!==link)channel.close();
          else {
            link.channel=channel;
            if(msg.port && !listener)void channel.dial(msg.port);
          }
          return channel;
        }).catch(()=>{
          if(links.get(id)===link)disposeLink(id);
          if(!stopped)status.publishGroupError('设备直连失败。');
        });
    }
    link.jobs.setOnline(!guestState?.paused);
    link.image.setOnline(!guestState?.paused);
  }
  function partner() { return control.state()?.peer ?? ( guestState?.owner===self ? guestState.selected : guestState?.owner); }
  function disposeLink(id) {
    const link=links.get(id);
    links.delete(id);
    control.lost(id);
    link?.channel?.close();
    coordinate();
    link?.jobs.stop();
    link?.image.setOnline(false);
    if (incomingFile===id) incomingFile=undefined;
    if (incomingImage===id) incomingImage=undefined;
    if (incomingText===id) clearText();
  }
  let localEdge;
  function setEdge(edge) {
    if (!Object.hasOwn(reverse,edge) || edge===localEdge) return;
    native('layout-edge '+edge+' '+ticket());
    localEdge=edge;
  }
  // Only retain already accepted transfers across a same-epoch rejoin.
  // Keep the old channels out of input routing. A new epoch always takes precedence.
  function reconcile(msg) {
    clearTimeout(mergeTimer);
    if(!isolated || !bootstrapConnected || stopped){merging=false;return;}
    if(msg.epoch===cache?.epoch && msg.id===self && authorizedUntil>Date.now()
        && [...links.values()].some(l=>l.jobs.transferring())){
      merging=true;
      control.cancel();
      mergeTimer=setTimeout(()=>reconcile(msg),80).unref();
      return;
    }
    merging=false;
    control.cancel();
    clearTimeout(expiry);
    roaming?.close();roaming=undefined;
    for(const id of links.keys())disposeLink(id);
    isolated=false;
    guestState=undefined;
    self=msg.id;
    void enter();
  }
  function client(msg) {
    if (!msg || stopped) return;
    if (msg.type==='activate' && !hub) {
      clearTimeout(recoveryTimer);
      observeActivation(msg);
      if(isolated){reconcile(msg);return;}
      self=msg.id;
      enter();
      return;
    }
    if (msg.type==='removed' && !hub) { stop(); void removeLocal(); return; }
    if (!active) return;
    if(msg.type==='port'){void links.get(msg.from)?.open?.then(ch=>ch?.dial(msg.port));return;}
    if (msg.type==='link') { addLink(msg); return; }
    if (msg.type==='frame') {
      const link=links.get(msg.from);
      if (!link || !msg.line.startsWith('file ')) return;
      let data;
      try { data=JSON.parse(msg.line.slice(5)); } catch { return; }
      if (typeof data?.command!=='string') return;
      if (data.command==='history-fetch') {
        const source=localFiles.get(link.id)?.get(data.id);
        if (source && (source.directed===link.id || inScope(link.id)) && canSendCopy(link,'file'))
          void link.jobs.copyClipboardBatch(source.paths,true,{ref:data.id,directed:source.directed})
          .then(value=>link.control({command:'history-result',id:data.id,selected:value.id}),
                ()=>link.control({command:'history-result',id:data.id}));
        else link.control({command:'history-result',id:data.id});
        return;
      }
      if (data.command==='history-result') {
        const request=selections.get(data.id);
        if (request?.link===link) {
          const ok=data.selected && link.jobs.clipboardState().file?.id===data.selected;
          if (ok) incomingFile=link.id;
          else history.availability(data.id,false);
          request.finish(ok ? data.selected : undefined);
        }
        return;
      }
      if (data.command.startsWith('clipboard-image-')) link.image.onFrame(data);
      else {
        if (data.command.startsWith('drag-') && msg.from!==partner() && !link.jobs.transferring()) return;
        link.jobs.onFrame(msg.line);
      }
      return;
    }
    if (msg.type==='roster') {
      const {grant,historyEpoch,...roster}=msg;
      msg=roster;
      if(!hub){
        signedRoster ||= roster.grantProtocol===1;
        rememberGrant(grant,roster);
      }
      const old=guestState;
      if(isolated || old?.free!==msg.free)control.cancel();
      guestState=msg;
      isolated=false;clearTimeout(expiry);
      refreshSharedDesk();
      roaming?.close();roaming=undefined;
      onRoster(msg);
      // Reconcile a missed clear on reconnect, including after a temporary partition.
      applyClear(historyEpoch, false);
      if (old?.capacity!==msg.capacity) history.setCapacity(msg.capacity);
      for (const [id,{peer}] of remoteFiles) {
        const connected=msg.devices.some(p=>p.id===peer && p.online);
        if (connected!==!!old?.devices.some(p=>p.id===peer && p.online)) history.availability(id,connected);
      }
      const sides=(!msg.free && self!==msg.owner) || msg.paused ? [] : groupSides(msg.devices,self);
      native('group-sides '+(sides.join(',')||'none'));
      const local=msg.devices.find(p=>p.id===self);
      const other=msg.devices.find(p=>p.id===partner());
      for (const id of links.keys()) if (!msg.devices.some(p=>p.id===id && p.online)) disposeLink(id);
      if (msg.paused && !old?.paused) {
        clearText();
        for (const link of links.values()) { link.jobs.setOnline(false); link.image.setOnline(false); }
      }
      if (!msg.paused && old?.paused) for (const link of links.values()) {
        link.jobs.setOnline(true); link.image.setOnline(true);
      }
      if (old?.free!==msg.free || old?.owner!==msg.owner || old?.paused!==msg.paused) {
        native('primary-control '+(msg.paused?'none':msg.free || msg.owner===self?'local':'peer'));
      }
      if (!control.state() && other && local && (msg.focus===msg.owner || !localEdge)) {
        const dx=other.origin[0]-local.origin[0],dy=other.origin[1]-local.origin[1];
        const edge=Math.abs(dx)>=Math.abs(dy)?(dx<0?'left':'right'):(dy<0?'up':'down');
        setEdge(edge);
      }
      coordinate();
      return;
    }
    if (msg.type==='reset') { if(free())return; native('input-control return'); return; }
    if(free() && ['jump','offer','native'].includes(msg.type))return;
    if (msg.type==='jump') { native('group-jump'); return; }
    if (msg.type==='offer' && /^offer (left|right|up|down) \d{1,5}( [a-f0-9]{32})?$/.test(msg.line)) {
      if(!permits(guestState.owner,'control')){post({type:'input',line:'return',revision:guestState.revision});return;}
      land(msg.line,msg.placement);
    }
    if(msg.type==='native' && input.test(msg.line) && !permits(guestState.owner===self?guestState.focus:guestState.owner,'control'))return;
    if (msg.type==='native' && (input.test(msg.line) || /^(?:return|leave|accepted|return-drag \d{1,5} [a-f0-9]{32})$/.test(msg.line))) native(replyLine(msg));
    if (msg.type==='copy' && msg.kind==='text' && inScope(msg.source,msg.directed) &&
        (msg.target===undefined || msg.target===self) && permits(msg.source,'text') && filters('text').receive) {
      if (typeof msg.data!=='string' || msg.data.length>Math.ceil(maxBundleBytes/3)*4) return;
      const bytes=Buffer.from(msg.data,'base64');
      if (bytes.toString('base64')!==msg.data) return;
      const body=normalizeText(bytes);
      if (!body || !selectCopy(msg.source,msg.id,msg.stamp)) return;
      incomingText=msg.source;
      textTarget=msg.directed;
      onText({id:msg.id,body},'peer');
    }
    if (msg.type==='clear') applyClear(msg.epoch, true);
    if (msg.type==='error') status.publishGroupError(msg.reason);
  }
  async function enter() {
    if (stopped) return;
    if (!active) {
      active=true;
      activate();
      if (hub) ipc({type:'group:start'});
      native('offline'); native('online'); native('group-mode 1');
      applyInputPolicy?.(null);
      localEdge=undefined;
    }
    if (!identity) identity=cache?.identity??await makeIdentity();
    if (!stopped) sendHello();
  }
  function begin() {
    if (stopped || !hub || active) return;
    if (!canStart()) { clearTimeout(waitTimer); waitTimer=setTimeout(begin,500).unref(); return; }
    peers.get('hub').ip=address;
    void enter().then(()=>{
      for (const p of peers.values()) if (p.ip && p.id!=='hub' && (p.id!=='first'||peerReady)) send(p.id,{type:'activate',epoch:registry.epoch??1,id:p.id});
    }).catch(()=>status.publishGroupError('无法创建组内加密身份。'));
  }
  function persistGrantCache() {
    try {
      const entry=sealCache(pair,cache);
      void preferences.set('meshCache',entry).catch(()=>status.publishGroupError('离线授权不可用。'));
    }catch{status.publishGroupError('离线授权不可用。');}
  }
  function observeActivation({id,epoch}) {
    // This message comes from the authenticated bootstrap. Retire the old
    // lease now: a disconnect can prevent the next signed roster from arriving.
    const version=Number.isSafeInteger(epoch) && epoch>0 ? epoch : 0;
    const known=cache?.epoch??0;
    if(version)signedRoster=true;
    if(version && version===known && id===cache?.roster?.self)return;
    if(!cache?.grant && version<=known)return;
    authorizedUntil=undefined;
    cache={identity:cache?.identity,epoch:Math.max(known,version),issued:cache?.issued??0};
    if(cache.identity)persistGrantCache();
  }
  function rememberGrant(grant,roster) {
    if(!identity || roster.self!==self)return;
    const body=verifyGrant(pair,grant,{minEpoch:cache?.epoch??0,minIssued:cache?.issued??0});
    const accepted=body && body.members.some(m=>m.id===self && m.cert===identity.cert);
    authorizedUntil=accepted && body.free ? body.expires : undefined;
    // Never fall back to an older grant if the administrator denies offline use.
    cache={identity,epoch:body?.epoch??cache?.epoch??0,issued:body?.issued??cache?.issued??0,
      ...(accepted && body.free && roster.free && {grant,roster})};
    persistGrantCache();
  }
  function isolate(cold=false) {
    const plan=offlinePlan(pair,cache);
    if(cold && !plan)return false;
    const live=[...links.values()].some(l=>l.ready && l.id!=='hub');
    if(!plan && (!live || signedRoster))return false;
    if(cold){
      identity=cache.identity;
      self=cache.roster.self;
      guestState=cache.roster;
      active=true;
      activate();
      ipc({type:'group:start',cached:true});
      native('offline');native('online');native('group-mode 1');
      native('primary-control local');
      onRoster(guestState);
      native('group-sides '+(groupSides(guestState.devices,self).join(',')||'none'));
      setEdge(initialEdge()??'right');
    }
    isolated=true;
    authorizedUntil=plan?.expires??Date.now()+300000;
    const permitted=new Set(plan?.links.map(l=>l.peer));
    for(const [id,l] of links)if(id==='hub'||!l.ready || (plan&&!permitted.has(id)))disposeLink(id);
    roaming?.close();
    if(plan){
      const snapshot=cache;
      const binding=pair.groupMember?keyOf(pair.token):discoveryFingerprint(pair.cert);
      roaming=meshRoaming({
        self,plan,active:()=>!stopped && isolated && cache===snapshot,mayConnect:()=>!merging,
        trust:async()=>await preferences.trust(binding)==='trusted',
        current:id=>links.get(id),connect:addLink,disconnect:disposeLink,
        expire(){
          offline();native('offline');active=false;
          status.publishGroupError('离线授权不可用。');
        }
      });
    }
    coordinate();
    clearTimeout(expiry);
    expiry=setTimeout(()=>{
      offline();native('offline');active=false;
      status.publishGroupError('管理员离线，授权已到期。');
    },Math.max(1,authorizedUntil-Date.now())).unref();
    return true;
  }
  if(!hub && cache?.grant)recoveryTimer=setTimeout(()=>{
    if(!stopped && !bootstrapConnected && !active && canStart())isolate(true);
  },2300).unref();
  const renewal=hub?setInterval(publish,60*60*1000).unref():undefined;
  function offline() {
    pendingClear?.finish(undefined);
    isolated=false;
    authorizedUntil=undefined;
    roaming?.close();roaming=undefined;
    clearTimeout(expiry);control.cancel();
    for (const id of links.keys()) disposeLink(id);
    guestState=undefined;clearInterval(heartbeat);election=undefined;
    localEdge=undefined;
    reportConnection?.(false);
    status.publishGroup(null);
  }
  function stop() {
    if(stopped)return;
    stopped=true;
    clearTimeout(mergeTimer);clearInterval(renewal);clearTimeout(recoveryTimer);
    clearTimeout(timer);clearTimeout(waitTimer);clearTimeout(layoutTimer);
    offer?.close();
    if (active || guestState || links.size || roaming) offline();
    active=false;
  }
  function targets() {
    if (guestState?.paused) return [];
    const desk=preferences.read().deskName??'';
    const result=target ? [links.get(target)].filter(Boolean) : [...links.values()].filter(link=>{
      const member=guestState?.devices.find(d=>d.id===link.id);
      return member && (member.desk??'')===desk;
    });
    if (target) { target=undefined; refresh(); }
    return result;
  }
  const images={
    copy(body) {
      const stamp=copies.next(), id=ticket(), directed=target;
      const ok=targets().map(l=>l.image.copy(body,undefined,{stamp,directed})).some(Boolean);
      if (ok && selectCopy(self,id,stamp)) history.remember('image','local',{id,body:Buffer.from(body)});
      return ok;
    },
    read() { return links.get(incomingImage)?.image.read() ?? {enabled:preferences.read().imageClipboard}; },
    acknowledge(id) { links.get(incomingImage)?.image.acknowledge(id); },
    setting(v) { for (const l of links.values()) l.image.setting(v); },
    clearIncoming() { for (const l of links.values()) l.image.clearIncoming(); incomingImage=undefined; },
    revokeOutgoing() { for (const l of links.values()) l.image.revokeOutgoing(); },
  };
  async function request(payload) {
    const {action,to}=payload ?? {};
    if(action==='jump' && to!==self && !permits(to,'control'))deny('offline');
    if (action==='invite' && hub && (active || canStart())) {
      if (full()) deny('full');
      if (!offer) offer=createPairing({address,port,role:'host',hostIdentity:pair,
        active:()=>stopped || full(),
        publish() {},async commit(next) {
          const id=ticket();
          records.set(id,{id,verifier:keyOf(next.token),name:next.peerName});
          define(id,next.peerName);
          try { await save(); } catch(error) { records.delete(id); peers.delete(id); throw error; }
          members();
          status.publishGroupCodeUsed();
        }});
      return offer.request({action:'refresh'});
    }
    if (!active || !guestState) deny('offline');
    if (action==='target') {
      if (to && (!links.has(to) || to===self)) deny('offline');
      target=to || undefined;
      refresh();
      return {};
    }
    if(isolated && !['jump','target'].includes(action))deny('offline');
    if(action==='jump' && free()){jumpLocal(to);return {};}
    if(['free','fixed'].includes(action) && hub && !saving && !pendingOwner && !busy()){
      const before=fixed;
      fixed=action==='fixed';
      try {await save();}catch(error){fixed=before;throw error;}
      reset();publish();return {};
    }
    if(action==='place'){
      if(!guestState.free && guestState.owner!==self)deny();
      if(!guestState.devices.some(d=>d.id===to) || !Array.isArray(payload.origin) || payload.origin.length!==2
          || !payload.origin.every(v=>Number.isSafeInteger(v) && Math.abs(v)<200000))deny('invalid-setting');
      if(payload.layoutRevision!==undefined && payload.layoutRevision!==guestState.layoutRevision)deny('busy');
      post({type:action,to,origin:payload.origin,layoutRevision:guestState.layoutRevision});
      return {};
    }
    if (guestState.owner!==self && !(hub && action==='remove')) deny();
    if (action==='remove' && hub && records.has(to) && to!==owner) {
      const old=records.get(to);
      if(saving || pendingOwner)deny('busy');
      saving=true;
      records.delete(to);
      withdrawn.add(old.verifier);
      try { await save(); } catch(error) { withdrawn.delete(old.verifier);records.set(to,old);throw error; }
      finally {saving=false;}
      members();
      lost(to,true);
      return {};
    }
    if (action==='clear') return requestClear();
    if (['jump','handoff'].includes(action)) {
      if (!guestState.devices.some(d=>d.id===to && d.online)) deny('offline');
      post({type:action,to,origin:payload.origin});
      return {};
    }
    deny();
  }
  return {
    transferring:()=>[...links.values()].some(link=>link.jobs.transferring()),
    canJump:id=>!stopped && !merging && guestState && !guestState.paused &&
      (free() ? links.get(id)?.ready : guestState.owner===self) && id!==self && permits(id,'control') &&
      (isolated || guestState.devices.some(d=>d.id===id && d.online)),
    isolated:()=>isolated,hasMember:id=>id!==self && guestState?.devices.some(d=>d.id===id),
    request,stop,images,restore,cancelRestore,active:()=>active,settings() {
      if (!filters('text').receive && incomingText) clearText();
      for (const l of links.values()) {
        updateLinkAccess(l,true);
        if (!filters('file').receive) { l.jobs.clearIncomingClipboard(); incomingFile=undefined; }
        if (!filters('image').receive) { l.image.clearIncoming(); incomingImage=undefined; }
        if (!filters('image').send) l.image.revokeOutgoing();
        l.jobs.setClipboard(preferences.read().fileClipboard);
        l.jobs.setReceiveDirectory(preferences.read().receiveDirectory);
        l.image.setting(preferences.read().imageClipboard);
      }
      sendHello();
    },
    handle(event) {
      if (stopped) return false;
      if(event.type==='group:withdrawn' && !hub && pair.groupMember) {
        stop();
        void removeLocal();
        return true;
      }
      if (event.type==='group:packet') {
        if (hub) dispatch(event.id,event.data); else client(event.data);
        return true;
      }
      if (event.type==='group:input') {
        if(!guestState)return true;
        if(free())localInput(event.line,event.point);
        else if (guestState) post({type:'input',...rejection(event.line),point:event.point,revision:guestState.revision});
        return true;
      }
      if (event.type==='group:capable' && hub) {
        peerReady=true;
        if (active) send('first',{type:'activate',epoch:registry.epoch??1,id:'first'});
        else if (records.size) begin();
        return true;
      }
      if (event.type==='group:online' && hub) {
        const p=peers.get(event.id);
        if (p) {
          p.ip=event.peer;
          if (active) send(event.id,{type:'activate',epoch:registry.epoch??1,id:event.id});
          else begin();
        }
        return true;
      }
      if (event.type==='group:offline') { if (hub) lost(event.id); return true; }
      if (event.type==='file:online') {
        bootstrapConnected=true;
        // The relay emits this only after the paired TLS handshake succeeds.
        if(pair.pending)pair={...pair,pending:false};
        if (hub) peers.get('first').ip=event.peer;
        else if (active && !isolated) { active=false; }
      }
      if (event.type==='file:offline') {
        bootstrapConnected=false;
        clearTimeout(mergeTimer);merging=false;
        peerReady=false;
        if (active && hub) { lost('first'); return true; }
        if(active && free() && (isolated || isolate()))return true;
        if (active) {offline();native('offline');}
      }
      return active && (event.type==='file:online'||event.type==='file:frame'||event.type==='clipboard:frame');
    },
    copyText(bytes) {
      if (!filters('text').send || !guestState || guestState.paused) return false;
      const body=normalizeText(bytes);
      if (!body) return false;
      const id=ticket(), to=target;
      const recipients=targets().filter(l=>canSendCopy(l,'text'));
      if (!recipients.length) return false;
      const stamp=copies.next(), data=body.toString('base64');
      if(isolated || (free() && guestState.devices.every(d=>!d.online || d.grants))) {
        if(!recipients.map(l=>l.channel?.send({type:'copy',kind:'text',id,data,stamp,directed:to})).some(Boolean))return false;
      } else if (recipients.length!==links.size && !to) {
        for(const l of recipients)post({type:'text',target:l.id,id:ticket(),data,stamp});
      } else post({type:'text',target:to,directed:to,id,data,stamp});
      if (!selectCopy(self,id,stamp)) return false;
      onText({id,body},'local');
      return true;
    },
    async copyFiles(paths, failure) {
      if (!paths) {
        await Promise.allSettled([...links.values()].map(l=>l.jobs.copyClipboard(null)));
        return {};
      }
      if (!filters('file').send) deny('receive-disabled');
      const stamp=copies.next(), directed=target;
      const list=targets().filter(l=>canSendCopy(l,'file'));
      const result=await Promise.allSettled(list.map(l=>l.jobs.copyClipboardBatch(paths,false,{stamp,directed},failure)));
      const index=result.findIndex(r=>r.status==='fulfilled');
      if (index<0) {
        const reasons=result.map(entry=>entry.reason?.reason);
        deny(reasons.includes('limit') ? 'limit' : reasons.includes('source') ? 'source' : 'offline');
      }
      const value=result[index].value;
      const item=localFiles.get(list[index].id)?.get(value.id);
      if (item && selectCopy(self,item.id,stamp)) history.remember('file','local',item);
      return value;
    },
    files() { return links.get(incomingFile)?.jobs.clipboardState() ?? {enabled:preferences.read().fileClipboard,file:null}; },
    jobs(route,id) {
      const peer = ['/paste-file-clipboard','/paste-attachment-clipboard','/relay-press','/relay-clipboard'].includes(route) ? incomingFile : routes.get(id) ?? partner();
      return links.get(peer)?.jobs;
    },
    recoveryPartner() {
      const link=links.get(partner());
      return link?.ready ? link : null;
    },
    sendRecovery(link,frame) {
      if (links.get(link.id)===link && link.ready) link.channel.send({type:'input-recovery',frame});
    },
    geometry() { refreshSharedDesk(); sendHello(); },
  };
}
