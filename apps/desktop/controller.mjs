// SPDX-License-Identifier: MPL-2.0
import { randomBytes } from 'node:crypto';

const idPattern = /^[a-f0-9]{32}$/;
const side = (value) => value === 'host' || value === 'guest';
const opposite = (value) => value === 'host' ? 'guest' : 'host';
const failure = (reason) => Object.assign(new Error('Controller update failed'), { reason });

export function createController({ role, send, publish, readOwner, readFree=()=>true, persistOwner, isBusy, pet }) {
  let connected = false;
  let supported = false, capable=false, free=false;
  let peerPet = false;
  // Order only visual changes. Equal rounds represent simultaneous actions.
  let sentPet = 0, receivedPet = 0;
  const canFollowPet = () => peerPet && free && capable && state().active && pet?.allowed();
  let owner = role === 'host' ? 'host' : null;
  let pending = null;
  let prepared = null;
  let saving = false;
  let peerBusy = false;
  let timer;

  function state() {
    const changing = Boolean(prepared || saving);
    const active = connected && !changing && owner !== null;
    return {
      owner: owner === null ? null : owner === role ? 'local' : 'peer',
      active, free:capable && free, capable,
      canHandoff: active && supported && !pending && owner === role,
      phase: changing ? 'handing-off' : pending ? 'waiting' : 'idle',
    };
  }

  function notify() { publish(state()); }

  function announce() {
    if (connected && role === 'host') send({ command: 'controller-state', free:capable && free, owner, pending: Boolean(pending) });
    notify();
  }

  function cancel() {
    clearTimeout(timer);
    pending = prepared = null;
    announce();
  }

  function advance() {
    if (role !== 'host' || !connected || !supported || !pending || prepared || saving || peerBusy || isBusy()) return;
    prepared = pending;
    notify();
    send({ command: 'controller-prepare', id: prepared.id, target: prepared.target });
    timer = setTimeout(cancel, 5000).unref();
  }

  function enqueue() {
    pending = { id: randomBytes(16).toString('hex'), target: opposite(owner) };
    announce();
    advance();
  }

  function workChanged() {
    if (!connected) return;
    send({ command: 'controller-work', busy: Boolean(isBusy()) });
    advance();
  }

  return {
    state,
    claimPet() {
      if (!canFollowPet()) return false;
      sentPet = Math.max(sentPet, receivedPet) + 1;
      send({command:'controller-pet',round:sentPet});
      return true;
    },
    isPrepared() { return Boolean(prepared || saving); },
    setOnline(online) {
      if (online === connected) return;
      connected = online;
      supported = false;
      peerPet = false;
      sentPet = receivedPet = 0;
      if(online){capable=false;free=role==='host' && readFree();}
      peerBusy = false;
      clearTimeout(timer);
      pending = prepared = null;
      if (online) {
        if (role === 'guest') owner = null;
        else if (!saving) owner = readOwner();
        send({ command: 'controller-hello', mesh:2, ...(pet && {pet:1}) });
        workChanged();
      }
      notify();
    },
    workChanged,
    async mode(value) {
      if(role!=='host'||!connected||!capable||pending||prepared||saving||isBusy()||peerBusy)throw failure('controller-unavailable');
      saving=true;notify();
      try {await persistOwner(owner,value);free=value;}
      finally {saving=false;announce();}
      return {};
    },
    request() {
      if (!connected) throw failure('offline');
      if (!state().canHandoff) throw failure('controller-unavailable');
      if (role === 'host') enqueue();
      else {
        pending = true;
        notify();
        send({ command: 'controller-request' });
      }
      return {};
    },
    async receive(message) {
      if (!connected) return;
      switch (message.command) {
        case 'controller-pet':
          if (canFollowPet() && Number.isSafeInteger(message.round) && message.round > receivedPet
              && message.round < Number.MAX_SAFE_INTEGER) {
            receivedPet = message.round;
            if (receivedPet > sentPet || (receivedPet === sentPet && role === 'guest')) pet.peer();
          }
          break;
        case 'controller-hello':
          supported = true;capable=message.mesh===2;
          peerPet = message.pet === 1;
          if (role === 'host') announce();
          else notify();
          break;
        case 'controller-work':
          if (typeof message.busy === 'boolean') {
            peerBusy = message.busy;
            advance();
          }
          break;
        case 'controller-request':
          if (role === 'host' && supported && owner === 'guest' && !pending && !prepared && !saving) enqueue();
          else if (role === 'host') announce();
          break;
        case 'controller-state':
          if (role === 'guest' && side(message.owner) && typeof message.pending === 'boolean') {
            owner = message.owner;free=message.free===true;
            pending = message.pending;
            prepared = null;
            notify();
          }
          break;
        case 'controller-prepare':
          if (role !== 'guest' || !supported || prepared || !idPattern.test(message.id)
            || owner === null || message.target !== opposite(owner)) break;
          if (isBusy()) {
            send({ command: 'controller-defer', id: message.id });
          } else {
            prepared = { id: message.id };
            notify();
            send({ command: 'controller-prepared', id: message.id });
          }
          break;
        case 'controller-defer':
          if (role === 'host' && prepared?.id === message.id && !saving) {
            clearTimeout(timer);
            prepared = null;
            peerBusy = true;
            notify();
          }
          break;
        case 'controller-prepared':
          if (role !== 'host' || prepared?.id !== message.id || saving) break;
          if (isBusy()) {
            clearTimeout(timer);
            prepared = null;
            announce();
            break;
          }
          clearTimeout(timer);
          saving = true;
          const target = prepared.target;
          try {
            await persistOwner(target,false);
            free=false;
            owner = target;
          } catch {
            // Keep the last durable owner if the new assignment cannot be saved.
          } finally {
            saving = false;
            cancel();
          }
          break;
      }
    },
  };
}
