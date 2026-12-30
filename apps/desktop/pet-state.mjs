// SPDX-License-Identifier: MPL-2.0
import { Worker } from 'node:worker_threads';

const petSkins = new Set(['black', 'orangeWhite', 'shorthair', 'siamese', 'oddWhite', 'tuxedo', 'ragdoll', 'bengal', 'lihua']);
export const isPetSkin = value => petSkins.has(value);

export function transferAppearance(transfer, changesAt, now) {
  if (transfer?.direction !== 'incoming') return null;
  const { state, bytes, total, recovering, reason, awaitingShell } = transfer;
  const ratio = Number.isFinite(total) && total > 0 && Number.isFinite(bytes)
    ? Math.max(0,Math.min(1,bytes/total)) : 0;
  if (recovering) return { mode:'paused',ratio };
  if (state === 'completed' || state === 'failed' || state === 'interrupted') {
    if (now-changesAt > 1800 || reason === 'cancelled') return null;
    return { mode:state === 'completed' ? 'done' : 'failed',ratio };
  }
  if (state === 'placing' || awaitingShell || (state === 'receiving' && ratio >= 1)) return { mode:'saving',ratio:1 };
  if (state === 'receiving' && total > 0) return { mode:'transfer',ratio };
  if (['preparing','waiting','receiving'].includes(state)) return { mode:'preparing',ratio:0 };
  return null;
}

// Both adapters can report independent activity every 300 ms. Allow a missed
// sample and scheduling jitter without replaying the 560 ms handoff animation.
const localActivityMs = 900;
const firstSampleMs = 320;

// "local" in the input session also means that a visiting mouse just left.
// This latch is visual only. It must never affect the input session or its owner.
export function createPetFocus(claim = () => {}, refresh) {
  let mode, seat, visitor, takeover = false, lastOperator;
  let pendingClaim = false, peerReturnUntil = -Infinity;
  let localUntil = -Infinity, expiry;
  function clearActivity() {
    clearTimeout(expiry);
    expiry = undefined;
    localUntil = -Infinity;
  }
  function reset() {
    clearActivity();
    seat = visitor = lastOperator = undefined;
    pendingClaim = false;
    peerReturnUntil = -Infinity;
    takeover = false;
  }
  function local(now) {
    if (mode === 'dual') localUntil = now + localActivityMs;
    if (lastOperator === 'local' && !pendingClaim) return false;
    lastOperator = 'local';
    pendingClaim = mode === 'dual' && claim() === false;
    return true;
  }
  return {
    update(snapshot, nativeFocus, now = performance.now()) {
      const {connection, group, controller, focus, paused, peerPaused} = snapshot;
      const free = group ? group.free : controller?.free;
      const nextMode = free && connection === 'online' && !paused && !peerPaused
        ? group ? 'group' : 'dual' : undefined;
      if (mode !== nextMode) reset();
      mode = nextMode;
      if (!mode) {
        if (group) return group.focus === group.self ? 'local' : 'peer';
        if (connection === 'online' && !free && nativeFocus !== 'receiving' && controller?.owner === 'peer') return 'peer';
        return focus;
      }
      const next = group
        ? group.focus !== group.self ? 'out' : group.source && group.source !== group.self ? 'visit' : 'idle'
        : nativeFocus === 'remote' ? 'out' : nativeFocus === 'receiving' ? 'visit' : 'idle';
      if (seat !== next) {
        clearActivity();
        pendingClaim = false;
        if (next === 'idle' && seat === 'visit') {
          const lost = group && !group.direct?.includes(visitor);
          lastOperator = lost ? undefined : 'peer';
          if (takeover) local(now);
        } else if (next === 'idle' && seat === 'out') {
          lastOperator = now <= peerReturnUntil ? 'peer' : 'local';
        } else lastOperator = undefined;
        peerReturnUntil = -Infinity;
        visitor = next === 'visit' ? group?.source : undefined;
        takeover = false;
        seat = next;
      }
      if (group?.direct?.length === 1 && next === 'idle') lastOperator = undefined;
      // A local event can precede the initial screen/desk handshake.
      if (pendingClaim && !snapshot.switching) pendingClaim = claim() === false;
      if (seat === 'out') return 'peer';
      if (seat !== 'idle' || lastOperator !== 'peer') return 'local';
      if (now >= localUntil) return 'peer';
      // Preserve the ordered winner, but keep rendering while this device is
      // also in use. Re-read current state on expiry even if both mice stop.
      if (refresh && !expiry) {
        expiry = setTimeout(() => {
          expiry = undefined;
          refresh();
        }, Math.ceil(localUntil - now)).unref();
      }
      return 'local';
    },
    activity(tookOver, now = performance.now()) {
      if (seat === 'visit' && tookOver) takeover = true;
      return seat === 'idle' && local(now);
    },
    peer(now = performance.now()) {
      if (mode !== 'dual') return false;
      // A takeover hint and the Rust return notification use different pipes.
      // An active crossing always wins. Only reconcile an imminent return.
      if (seat === 'out') peerReturnUntil = now + 300;
      if (seat !== 'idle' || lastOperator === 'peer') return false;
      // A first local sample may still be in the adapter's rate-limit window.
      // Repeated peer hints cannot extend this delay.
      localUntil = Math.max(localUntil, now + firstSampleMs);
      pendingClaim = false;
      lastOperator = 'peer';
      return true;
    },
    reset,
  };
}

export function createPetState() {
  let current;
  let changeAt=0;
  let revision=0;
  let transferAt=0;
  let transition;
  let events=[];
  let worker;
  let retireTimer;
  let resolveFrame;
  let disabled=false;
  let stopped=false;
  let lastDemand=-Infinity;
  let busyUntil=0, lastGaze, wake;

  function activate(now) {
    busyUntil=now+650;
    wake?.();
  }

  // Wait before drawing, never after an event. A single local sprite client
  // can park one request. Do not retain an old PNG across focus changes.
  function rest(gaze,lifted,now=Date.now()) {
    const moved = gaze?.[0] !== lastGaze?.[0] || gaze?.[1] !== lastGaze?.[1];
    lastGaze=gaze;
    if (moved || lifted || now-lastDemand>600) activate(now);
    if (stopped || disabled || wake || events.length || now<busyUntil ||
        transferAppearance(current?.transfer,transferAt,now)) return;
    return new Promise(resolve=>{
      const timer=setTimeout(finish,140);
      function finish() {
        clearTimeout(timer);
        wake=undefined;
        resolve();
      }
      wake=finish;
    });
  }

  function update(next, now=Date.now()) {
    // Only an explicit off switch retires the renderer. Never cold-start on
    // focus changes, temporary occlusion or the arrival of a transfer.
    if (next.petVisible === false && current?.petVisible !== false) {
      revision++;
      events = [];
      wake?.();
      if (worker) retireTimer = setTimeout(() => {
        retireTimer = undefined;
        const retiring = worker;
        worker = undefined;
        resolveFrame?.(null);
        resolveFrame = undefined;
        void retiring?.terminate();
      }, 30_000).unref();
    } else if (next.petVisible !== false && current?.petVisible === false) {
      clearTimeout(retireTimer);
      retireTimer = undefined;
      events = [['clear']];
      activate(now);
    }
    if (next.focus !== current?.focus || next.connection !== current?.connection) {
      revision++;
      events=[['clear']];
      transition = next.connection === 'online' && current?.connection === 'online' &&
        (next.focus === 'peer' || current.focus === 'peer')
        ? (next.focus === 'peer' ? 'departure' : 'arrival') : undefined;
      changeAt=now;
      activate(now);
    }
    if (next.transfer?.id !== current?.transfer?.id || next.transfer?.state !== current?.transfer?.state) {
      revision++;
      transferAt=now;
      activate(now);
    }
    current=next;
  }

  function input(line) {
    if (current?.connection !== 'online' || current.focus !== 'local' || Date.now()-lastDemand > 600) return;
    const parts = /^(key|button|wheel) (-?\d{1,3})(?: ([01]))?$/.exec(line);
    if (!parts) return;
    const [,kind,raw,value] = parts;
    const n=Number(raw);
    if (kind==='key' && (n<4 || n>231 || value===undefined) ||
        kind==='button' && (n<0 || n>2 || value===undefined) ||
        kind==='wheel' && (Math.abs(n)!==1 || value!==undefined)) return;
    if (events.length>=48) events=[['clear']];
    events.push([kind,n,Number(value)]);
    activate(Date.now());
  }

  function render(motion,gaze,lifted=false,skin='black',now=Date.now(),onRingOnly,frownAt) {
    if (now-lastDemand > 600) events=[["clear"]];
    lastDemand=now;
    const appearance=transferAppearance(current?.transfer,transferAt,now);
    const elapsed=now-changeAt;
    const animated=motion && elapsed<560 ? transition : undefined;
    // Free-control devices own their local focus while offline.
    const local = current?.connection === 'online'
      ? current.focus === 'local'
      : current?.controller?.free || current?.group?.free ? true : current?.controller?.owner ? current.controller.owner === 'local' : current?.role === 'host';
    if (stopped || disabled || current?.petVisible === false || resolveFrame || (!appearance && !local && animated !== 'departure')) return null;
    const ringOnly = !!appearance && !local;
    if (ringOnly) {
      // Never resume an interrupted departure after the ring is cancelled.
      transition = undefined;
      onRingOnly?.();
    }
    if (!worker) {
      try {
        worker=new Worker(new URL('./native/pet-render.mjs',import.meta.url));
        const active = worker;
        worker.on('message', message => {
          if (active !== worker) return;
          const png=message.png;
          resolveFrame?.(png ? Buffer.from(png.buffer,png.byteOffset,png.byteLength) : null);
          resolveFrame=undefined;
        });
        const failed = () => {
          if (active !== worker) return;
          disabled=true;
          resolveFrame?.(null);
          resolveFrame=undefined;
        };
        worker.on('error', failed);
        worker.on('exit', failed);
        worker.unref();
      } catch { disabled=true; return null; }
    }
    const requestedRevision=revision;
    const pending=new Promise(resolve=>{
      resolveFrame=png=>resolve(revision===requestedRevision ? png : null);
    });
    const age = frownAt === undefined ? -1 : performance.now() - frownAt;
    const frown = motion && local && !lifted && !appearance && age >= 0 && age < 1150
      ? Math.min(age / 150, 1, (1150 - age) / 350) : 0;
    worker.postMessage({ view:{...appearance,ringOnly,transition:animated,elapsed,edge:current?.edge,frown},events,now,motion,gaze,lifted,skin });
    events=[];
    return pending;
  }

  return { update,input,render,rest,activity:()=>activate(Date.now()),close() {
    stopped=true;
    clearTimeout(retireTimer);
    wake?.();
    resolveFrame?.(null);
    resolveFrame=undefined;
    void worker?.terminate();
  } };
}
