// SPDX-License-Identifier: MPL-2.0
import { createHash, randomBytes } from 'node:crypto';

const ticketPattern = /^[a-f0-9]{32}$/;
const opposites = { left: 'right', right: 'left', up: 'down', down: 'up' };
export const isOffset = (offset) => Number.isInteger(offset) && Math.abs(offset) <= 32_768;
export const isEdge = (edge) => typeof edge === 'string' && Object.hasOwn(opposites, edge);
const opposite = (edge) => opposites[edge];
const ticket = () => randomBytes(16).toString('hex');
const failure = (reason) => Object.assign(new Error('Layout update failed'), { reason });

export function layoutProfileId(devices) {
  // Identity and screen geometry only. IP changes must not lose a saved layout.
  const sorted = devices.map(({ id, screens, info }) => info ? [id,screens,info] : [id,screens]).sort(([a],[b]) => a.localeCompare(b));
  return createHash('sha256').update(JSON.stringify(sorted)).digest('hex');
}

// Only authenticated, online group members participate. A temporary geometry
// announced before the native display report must never select a saved layout.
export function groupProfileId(devices, geometryOnly = false) {
  if (devices.length < 2 || devices.length > 8 || devices.some(d => d.displayPending)) return;
  return layoutProfileId(devices.map(({ id, displayId, screens, info }) => ({
    id: !geometryOnly && displayId ? id + '/' + displayId : id, screens, info,
  })));
}

// Layouts are optional metadata inside an already pair-bound registry. A bad
// entry must not invalidate the membership or revocation data in that registry.
export function groupProfiles(registry) {
  const trusted = new Set(['hub', 'first', ...registry.members.map(m => m.id)]);
  const old = registry.positions;
  const saved = registry.layouts === undefined && registry.placed && old
    ? [{id: groupProfileId(old, true), legacy: true, positions: old}]
    : registry.layouts;
  if (!Array.isArray(saved)) return [];
  const profiles = [];
  for (const profile of saved.slice(0, 32)) {
    const positions = profile?.positions;
    if (typeof profile?.id !== 'string' || !/^[a-f0-9]{64}$/.test(profile.id) ||
        !Array.isArray(positions) || positions.length < 2 || positions.length > 8 ||
        !positions.every(p => trusted.has(p?.id) && Array.isArray(p.origin) && p.origin.length === 2 &&
          p.origin.every(n => Number.isSafeInteger(n) && Math.abs(n) < 1_000_000)) ||
        new Set(positions.map(p => p.id)).size !== positions.length ||
        !positions.some(p => p.id === 'hub')) continue;
    profiles.push({id:profile.id, ...(profile.legacy === true && {legacy:true}),
      positions:positions.map(({id,origin}) => ({id,origin}))});
  }
  return profiles;
}

export function rememberGroupProfile(profiles, devices, placement) {
  const id = groupProfileId(devices);
  if (!id || !devices.some(d => d.id === placement?.id)) return profiles;
  const positions = devices.map(d => ({id:d.id,origin:d.id === placement.id ? placement.origin : d.origin}));
  return [{id,positions}, ...profiles.filter(p => p.id !== id).slice(0, 31)];
}

export function matchGroupProfile(profiles, devices) {
  const id = groupProfileId(devices);
  if (!id) return;
  const profile = profiles.find(p => p.id === id) ??
    profiles.find(p => p.legacy && p.id === groupProfileId(devices, true));
  if (profile && profile.positions.length === devices.length &&
      devices.every(d => profile.positions.some(p => p.id === d.id))) return profile.positions;
}

export function createLayout({ role, initialEdge, savedHostEdge, savedOffset = 0, store, native, send, publish }) {
  let effective = initialEdge;
  let desired = savedHostEdge ?? initialEdge;
  let effectiveOffset = 0;
  let desiredOffset = savedOffset;
  let online = false;
  let transaction;
  let writing = false;
  let timer;

  function show(phase, reason = null) {
    publish({ phase, reason, edge: effective, offset: effectiveOffset });
  }

  function clear() {
    clearTimeout(timer);
    transaction = undefined;
  }

  function wait(operation, phase = 'syncing') {
    clear();
    transaction = operation;
    timer = setTimeout(() => {
      clear();
      show('failed', 'layout-timeout');
    }, 5000).unref();
    show(phase);
  }

  function start(edge, offset = 0, id = ticket()) {
    native('layout-block');
    wait({ id, edge, offset, stage: 'peer' });
    send('layout-state', id, { edge, offset });
  }

  async function change(edge, offset, id) {
    if (writing || transaction) throw failure('busy');
    writing = true;
    try {
      await store(edge, offset);
      desired = edge;
      desiredOffset = offset;
    } finally {
      writing = false;
    }
    if (online) start(edge, offset, id);
  }

  return {
    restore(profile) {
      if (role !== 'host' || !online || !profile || !isEdge(profile.edge) || !isOffset(profile.offset)) return false;
      if (transaction || writing) return false;
      desired = profile.edge;
      desiredOffset = profile.offset;
      if (effective !== desired || effectiveOffset !== desiredOffset) start(desired, desiredOffset);
      return true;
    },
    async request(edge, offset = 0) {
      if (!isEdge(edge) || !isOffset(offset)) throw failure('invalid-setting');
      if (!online) throw failure('offline');
      if (writing || transaction) throw failure('busy');
      const id = ticket();
      if (role === 'host') await change(edge, offset, id);
      else {
        wait({ id, stage: 'request' }, 'requesting');
        send('layout-request', id, { edge: opposite(edge), offset: -offset });
      }
      return { id };
    },
    setOnline(connected) {
      if (online === connected) return;
      online = connected;
      clear();
      show('waiting');
      if (connected && role === 'host' && !writing) start(desired, desiredOffset);
    },
    receive(frame) {
      const { command, id, edge, offset = 0 } = frame;
      if (!online || typeof id !== 'string' || !ticketPattern.test(id)) return;
      if (role === 'host') {
        if (command === 'layout-request' && isEdge(edge) && isOffset(offset)) {
          void change(edge, offset, id).catch((error) => {
            if (online) send('layout-refused', id, { reason: error.reason ?? 'settings-unavailable' });
          });
        } else if (command === 'layout-ack' && transaction?.id === id && transaction.stage === 'peer') {
          transaction.stage = 'native';
          native(`layout-edge ${transaction.edge} ${id}`);
        }
      } else if (command === 'layout-state' && isEdge(edge) && isOffset(offset)) {
        const localEdge = opposite(edge);
        wait({ id, edge: localEdge, offset: -offset, stage: 'native' });
        native('layout-block');
        native(`layout-edge ${localEdge} ${id}`);
      } else if (command === 'layout-confirm' && transaction?.id === id && transaction.stage === 'confirmation') {
        clear();
        show('ready');
      } else if (command === 'layout-refused' && transaction?.id === id && transaction.stage === 'request') {
        clear();
        show('failed', frame.reason === 'busy' ? 'busy' : 'settings-unavailable');
      }
    },
    applied(edge, id) {
      if (!online || transaction?.id !== id || transaction.stage !== 'native' || transaction.edge !== edge) return;
      effective = edge;
      effectiveOffset = transaction.offset;
      if (role === 'guest') {
        wait({ id, edge, stage: 'confirmation' });
        send('layout-ack', id, {});
        return;
      }
      clear();
      send('layout-confirm', id, {});
      show('ready');
    },
  };
}
