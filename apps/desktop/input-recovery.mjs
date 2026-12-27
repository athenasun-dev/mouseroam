// SPDX-License-Identifier: MPL-2.0
import { randomBytes } from 'node:crypto';

const ticket = () => randomBytes(16).toString('hex');
const valid = id => typeof id === 'string' && /^[a-f0-9]{32}$/.test(id);
const outcomes = new Set(['clear','held','unavailable']);
const fail = reason => { throw Object.assign(new Error('Input recovery unavailable'), {reason}); };

// One local operation per adapter. Peer requests can only reconcile input,
// never restart a process. Keep wire IDs separate from local adapter IDs.
export function createInputRecovery({native, connected, partner, send, publish, resetPreview,
                                     timeout = 3000, now = Date.now}) {
  let current, lastIncoming = -Infinity;
  const seen = new Set();
  function update(op, running) {
    publish({action:op.action, running, local:op.local, peer:op.peer, at:now()});
  }
  function finish(op) {
    if (op !== current) return;
    clearTimeout(op.timer);
    current = undefined;
    if (op.local === 'pending') op.local = 'timeout';
    if (op.peer === 'pending') op.peer = 'timeout';
    update(op, false);
    if (op.reply && op.local !== 'timeout') {
      send(op.partner, {command:'input-recovered', id:op.reply, state:op.local});
    }
  }
  function start(action, source, reply) {
    if (!connected()) fail('offline');
    if (current) fail('busy');
    const op = {action, id:ticket(), partner:source, reply, local:'pending',
      peer:!reply && source ? 'pending' : undefined};
    current = op;
    op.timer = setTimeout(() => finish(op), action === 'restart' ? timeout+2000 : timeout);
    op.timer.unref();
    update(op, true);
    native('input-control ' + action + ' ' + op.id);
    resetPreview();
    if (op.peer) send(source, {command:'input-recover', id:op.id});
  }
  return {
    request(action) {
      if (!['recover','restart'].includes(action)) fail('invalid-setting');
      start(action, partner());
      return {accepted:true};
    },
    result(id, state) {
      const op=current;
      if (!op || op.id!==id || !outcomes.has(state) || op.local!=='pending') return;
      op.local=state;
      if (op.peer!=='pending') finish(op);
      else update(op,true);
    },
    receive(source, frame) {
      if (!source || !valid(frame?.id)) return;
      if (frame.command==='input-recovered') {
        const op=current;
        if (!op || op.id!==frame.id || op.partner!==source || op.peer!=='pending' || !outcomes.has(frame.state)) return;
        op.peer=frame.state;
        if (op.local!=='pending') finish(op);
        return;
      }
      if (frame.command!=='input-recover' || current || !connected() || seen.has(frame.id)
          || now()-lastIncoming<1500) return;
      lastIncoming=now();
      seen.add(frame.id);
      if (seen.size>32) seen.delete(seen.values().next().value);
      start('recover',source,frame.id);
    },
    disconnected() {
      if (!current) return;
      current.reply=undefined;
      if (current.peer==='pending') current.peer='timeout';
      if (current.local!=='pending') finish(current);
    },
    stop() {
      if (!current) return;
      current.reply=undefined;
      finish(current);
    }
  };
}
