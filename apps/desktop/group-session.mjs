// SPDX-License-Identifier: MPL-2.0
import { randomBytes } from 'node:crypto';
import { normalizeText, maxBundleBytes } from './clipboard-rich.mjs';
import { validScreens } from './ui/layout-geometry.mjs';

const nonce = () => randomBytes(16).toString('hex');
const kinds = ['text','image','file'];
const validId = id => typeof id === 'string' && /^[0-9a-f]{32}$/.test(id);
const ticks = 256;
const upperBound = now => (now + 300_000) * ticks;
const validStamp = (stamp,now) => Number.isSafeInteger(stamp) && stamp > 0 && stamp <= upperBound(now);

// Direct peers have no common arrival queue. Advance past every observed copy,
// including a copy followed immediately by a local edit. Break concurrent ties
// using the authenticated member ID, never a sender name supplied by a packet.
export function createCopyOrder(now = Date.now) {
  let clock = 0, latest = 0, source = '';
  const seen = new Set();
  function next() {
    const wall=now();
    // After a large clock correction, do not issue a stamp we would reject.
    if (clock >= upperBound(wall)) clock = latest = 0;
    clock = Math.max(clock + 1, wall * ticks);
    return clock;
  }
  function newer(peer, id, stamp) {
    if (!peer || !validId(id) || seen.has(id)) return false;
    // Older builds have no timestamp. Keep their original arrival semantics.
    if (stamp === undefined) return true;
    if (!validStamp(stamp,now()) || stamp < latest || (stamp === latest && peer <= source)) return false;
    // A validated manifest can precede its contents by seconds. The next
    // local copy follows this offer even when the sender's clock is ahead.
    // Only accept() may change the selected clipboard or consume its ID.
    clock = Math.max(clock, stamp);
    return true;
  }
  function accept(peer, id, stamp) {
    if (!newer(peer, id, stamp)) return false;
    latest = stamp ?? next();
    clock = Math.max(clock, latest);
    source = peer;
    seen.add(id);
    if (seen.size > 512) seen.delete(seen.values().next().value);
    return true;
  }
  return {next, newer, accept};
}

// Input adapters supply device-local monitor coordinates. Only a shared segment is traversable.
export function acrossEdge(layout, from, monitor, edge, along) {
  const source = layout.get(from);
  if (!source || !Number.isInteger(monitor) || !source.screens[monitor] || !Number.isInteger(along)
      || !['left','right','up','down'].includes(edge)) return;
  const axis = edge === 'left' || edge === 'right' ? 0 : 1;
  const span = 1 - axis;
  const leading = edge === 'left' || edge === 'up';
  const display = source.screens[monitor];
  if (along < display[span] || along >= display[span] + display[span + 2]) return;
  const boundary = source.origin[axis] + display[axis] + (leading ? 0 : display[axis + 2]);
  const position = source.origin[span] + along;
  for (const [id, target] of layout) {
    if (id === from || !target.online) continue;
    for (const [index, rect] of target.screens.entries()) {
      if (boundary !== target.origin[axis] + rect[axis] + (leading ? rect[axis + 2] : 0)) continue;
      const local = position - target.origin[span];
      if (local < rect[span] || local >= rect[span] + rect[span+2]) continue;
      const point = [0,0];
      point[span] = local;
      point[axis] = rect[axis] + (leading ? rect[axis+2] - 1 : 0);
      return { id, monitor: index, point };
    }
  }
}

// The caller supplies authenticated identities, never a sender field from a frame.
export function createGroupSession({ host, deliver, capacity = 8, historyLimit = 10, now = Date.now }) {
  const members = new Map();
  const tasks = new Map();
  const seen = new Set();
  let history = [];
  let sequence = 0;
  let epoch = nonce();
  let focus = host;
  let previous;
  let pending;
  let generation = 0;
  let lastPush;
  const online = id => members.get(id)?.online === true;
  function attach(id, screens, origin, filters = {}) {
    if (!validScreens(screens) || !Array.isArray(origin) || origin.length !== 2
        || !origin.every(v => Number.isSafeInteger(v) && Math.abs(v) < 1_000_000)) return false;
    if (!online(id) && [...members.values()].filter(m => m.online).length >= capacity) return false;
    members.set(id, { screens: structuredClone(screens), origin: [...origin], online: true, filters });
    return true;
  }
  function commit(id) {
    clearTimeout(pending?.timer);
    pending = undefined;
    lastPush = undefined;
    if (focus !== id) {
      if (online(focus)) deliver(focus, { type:'release', generation });
      previous = focus;
      focus = id;
    }
    generation++;
    for (const [member, state] of members) if (state.online) deliver(member, { type:'focus', focus, generation });
  }
  function request(target) {
    if (pending || !online(host) || !online(target.id) || target.id === focus) return false;
    if (target.id === host) { commit(host); return true; }
    const ticket = nonce();
    pending = { id:target.id, ticket, deadline:now()+500, timer:setTimeout(() => commit(host),500).unref() };
    deliver(target.id, { type:'prepare', ticket, point:target.point, monitor:target.monitor });
    return true;
  }
  function detach(id, revoke = false) {
    if (!members.has(id)) return;
    members.get(id).online = false;
    if (id === host || focus === id || pending?.id === id) commit(host);
    for (const [ticket, job] of tasks) {
      if (id === host || id === job.source || id === job.target) {
        tasks.delete(ticket);
        for (const peer of [job.source, job.target]) if (online(peer)) deliver(peer, { type:'cancel', ticket });
      }
    }
    if (revoke) {
      members.delete(id);
      history = history.filter(item => item.source !== id && item.target !== id);
      if (previous === id) previous = undefined;
    }
  }
  function permitted(id, kind, key) {
    return online(id) && members.get(id).filters[kind]?.[key] !== false;
  }
  return {
    attach, detach,
    state: () => ({ focus, generation, epoch, sequence, transfers:tasks.size, paused:!online(host) }),
    jump(actor, id) { return actor === host && request({id: id === 'previous' ? previous : id}); },
    edge(actor, event, policy = {}) {
      if (actor !== focus || !online(actor) || event.generation !== generation || pending
          || (policy.fullscreen && event.fullscreen) || (event.app && policy.blocked?.includes(event.app))
          || (policy.modifier && !event.modifiers?.includes(policy.modifier))) return false;
      const target = acrossEdge(members, actor, event.monitor, event.edge, event.along);
      if (!target) { lastPush = undefined; return false; }
      if (policy.doublePush) {
        const key = [actor, event.monitor, event.edge, target.id].join('/');
        if (lastPush?.key !== key || now() - lastPush.at > 450) {
          lastPush = { key, at:now(), stroke:event.stroke };
          return false;
        }
        if (lastPush.stroke === event.stroke) return false;
      }
      return request(target);
    },
    accept(actor, ticket) {
      if (!pending || pending.id !== actor || pending.ticket !== ticket || !online(actor)) return false;
      if (now() >= pending.deadline) { commit(host); return false; }
      commit(actor);
      return true;
    },
    input(actor, serial, payload) {
      if (actor !== host || !online(host) || serial !== generation || !online(focus)) return false;
      deliver(focus, { type:'input', generation, payload });
      return true;
    },
    copy(source, { id, kind, body, target, sensitive, stamp, directed }) {
      if (!online(host) || !kinds.includes(kind) || !permitted(source,kind,'send') || sensitive
          || !validId(id) || seen.has(source + id) || target === source
          || (target !== undefined && !permitted(target,kind,'receive'))) return false;
      const item = { type:'copy', source, target, id, kind, epoch };
      if (directed!==undefined) {
        if (directed!==target) return false;
        item.directed=directed;
      }
      if (stamp !== undefined) {
        if (!validStamp(stamp,Date.now())) return false;
        item.stamp = stamp;
      }
      if (kind === 'text') {
        if (!Buffer.isBuffer(body) || body.length > maxBundleBytes) return false;
        const normalized = normalizeText(body);
        if (!normalized) return false;
        item.data = normalized.toString('base64');
      }
      item.sequence = ++sequence;
      seen.add(source + id);
      if (seen.size > 512) seen.delete(seen.values().next().value);
      history = [item,...history].slice(0,historyLimit);
      for (const peer of members.keys()) {
        if (peer !== source && (target === undefined || peer === target) && permitted(peer,kind,'receive')) deliver(peer, item);
      }
      return true;
    },
    history(actor) {
      return history.filter(item => permitted(actor,item.kind,'history') && permitted(actor,item.kind,'receive')
        && (item.target === undefined || item.target === actor || item.source === actor))
        .map(item => ({ ...item, available:online(host) && (item.kind === 'text' || online(item.source)) }));
    },
    clear(actor) {
      if (actor !== host || !online(host)) return false;
      epoch = nonce(); history = [];
      for (const id of members.keys()) if (online(id)) deliver(id, { type:'clear', epoch });
      return true;
    },
    authorize(source, target, id) {
      if (!online(host) || source === target || !validId(id) || !permitted(source,'file','send')
          || !permitted(target,'file','receive')) return;
      for (const [key, job] of tasks) if (!job.active && now() >= job.expires) tasks.delete(key);
      for (const peer of [source,target]) {
        if ([...tasks.values()].filter(t => t.source === peer || t.target === peer).length >= 2) return;
      }
      const ticket = nonce();
      tasks.set(ticket, { source,target,id,expires:now()+30000,active:false });
      return ticket;
    },
    begin(actor, ticket, id) {
      const job = tasks.get(ticket);
      if (!job || job.target !== actor || job.id !== id || job.active || now() >= job.expires) return false;
      job.active = true;
      return true;
    },
    complete(actor, ticket) {
      const job = tasks.get(ticket);
      if (!job?.active || job.target !== actor) return false;
      return tasks.delete(ticket);
    },
  };
}

// Use the native screen containing the pointer. A desktop rectangle may include
// holes, stacked displays and negative coordinates. Never jump across a local seam.
export function groupCrossing(devices,from,edge,fraction,point) {
  const layout=new Map(devices.map(d=>[d.id,d])), source=layout.get(from);
  if(!source || !Number.isInteger(fraction) || fraction<0 || fraction>10000 ||
      !['left','right','up','down'].includes(edge))return;
  const axis=['left','right'].includes(edge)?0:1, span=1-axis;
  const low=edge==='left'||edge==='up';
  const contains=(r,p)=>[0,1].every(i=>p[i]>=r[i] && p[i]<r[i]+r[i+2]);
  if(point!==undefined && (!Array.isArray(point)||point.length!==2||!point.every(Number.isSafeInteger)))return;
  const screens=source.screens.filter(r=>point ? contains(r,point):source.screens.length===1);
  if(screens.length!==1)return;
  const rect=screens[0],monitor=source.screens.indexOf(rect);
  const along=point ? point[span] : rect[span]+Math.round((rect[span+2]-1)*fraction/10000);
  const beyond=[along,along];
  beyond[axis]=rect[axis]+(low?-1:rect[axis+2]);
  if(source.screens.some(r=>contains(r,beyond)))return;
  const matches=[];
  for(const d of devices){
    if(d.id===from || !d.online || (d.desk??'')!==(source.desk??''))continue;
    const hit=acrossEdge(new Map([[from,source],[d.id,d]]),from,monitor,edge,along);
    if(!hit || d.screens.filter(r=>contains(r,hit.point)).length!==1)continue;
    const target=d.screens[hit.monitor];
    matches.push({...hit,rect:target,fraction:Math.round((hit.point[span]-target[span])*10000/target[span+2])});
  }
  if(matches.length===1)return matches[0];
}

export function groupSides(devices,self) {
  const local=devices.find(d=>d.id===self);
  if(!local)return [];
  return ['left','right','up','down'].filter(edge=>{
    const axis=['left','right'].includes(edge)?0:1,span=1-axis,low=edge==='left'||edge==='up';
    return local.screens.some(a=>devices.some(d=>d.online && d.id!==self && (d.desk??'')===(local.desk??'') &&
      d.screens.some(b=>{
        const offset=d.origin[span]+b[span]-local.origin[span]-a[span];
        return offset<a[span+2] && offset+b[span+2]>0 &&
          local.origin[axis]+a[axis]+(low?0:a[axis+2])===d.origin[axis]+b[axis]+(low?b[axis+2]:0);
      })));
  });
}
