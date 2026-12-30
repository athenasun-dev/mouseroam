// SPDX-License-Identifier: MPL-2.0
import { createSocket } from 'node:dgram';
import { createCipheriv, createDecipheriv } from 'node:crypto';
import { isIPv4 } from 'node:net';

// This envelope is ignored by the original authenticated two-device relay.
// There is exactly one instance per TLS connection, never one per handoff.
const prefix = 'group {"type":"motion-v1",';
const ping = 1, pong = 2, move = 3;
const uint = n => Number.isInteger(n) && n > 0 && n <= 0xffffffff;
const total = n => Number.isInteger(n) && Math.abs(n) <= 0x7fffffff;
const empty = epoch => ({epoch, seq:0, x:0, y:0});

export function openMotion({tls, host, control, deliver, report, allowed,
  socketFactory = () => createSocket('udp4'), now = () => performance.now()}) {
  let socket, peerPort, txKey, rxKey, negotiated = false, closed = false;
  let txId = 0, rxId = 0, nextProbe = 0, lastAck = 0, lastPing = -Infinity;
  let rtt, jitter = 0, confirmed = 0, fallbacks = 0, lastFallback;
  const probes = new Map();
  let mode = 'probing', reason = 'probing', lastReport = -Infinity;
  const started = now();
  let txEpoch = 0, rxEpoch = 0, tx, rx, pending, checkpointAt, tail;
  let offer, grant = false, sending = false, receiving = false;
  const held = new Set();
  const meta = (op, data) => control('group ' + JSON.stringify({type:'motion-v1', op, ...data}));
  function publish() {
    lastReport = now();
    report({type:'pointer:link', transport:mode, reason, fallbacks,
      ...(lastFallback && {lastFallback}),
      ...(mode === 'udp' ? {rttMs:Math.round(rtt), jitterMs:Math.round(jitter)} : {})});
  }

  // A reliable checkpoint is idempotent even when a newer datagram overtakes
  // it. Cap each segment so the native 4-digit delta grammar always holds.
  function finish() {
    clearTimeout(tail);
    tail = undefined;
    if (tx) meta('end', tx);
    tx = undefined;
  }
  function fallback(why, detail = why) {
    // Wall time is for comparing diagnostics only. All deadlines stay monotonic.
    if (mode === 'udp') {
      finish();
      fallbacks++;
      lastFallback = {at:Date.now(), reason:detail};
    }
    confirmed = 0;
    if (mode === 'tcp' && reason === why) return;
    mode = 'tcp';
    reason = why;
    publish();
  }
  function dispose() {
    const old = socket;
    socket = undefined;
    try { old?.close(); } catch { /* bind may have failed */ }
    probes.clear();
    txKey?.fill(0);
    rxKey?.fill(0);
  }
  function failed() {
    if (!socket || closed) return;
    dispose();
    fallback('blocked');
  }
  function bind() {
    if (!isIPv4(tls.localAddress) || !isIPv4(tls.remoteAddress)) return fallback('disabled');
    try {
      // TLS exporter labels separate directions, sessions and this protocol.
      const key = side => tls.exportKeyingMaterial(32, 'EXPORTER-MouseRoam-motion-v1-' + side);
      txKey = key(host ? 'host' : 'guest');
      rxKey = key(host ? 'guest' : 'host');
      socket = socketFactory();
      socket.on('error', failed);
      socket.on('message', receive);
      socket.bind({address:tls.localAddress, port:0, exclusive:true}, () => {
        if (!socket || closed) return;
        meta('port', {port:socket.address().port});
        probe();
      });
    } catch { dispose(); fallback('blocked'); }
  }

  // 8-byte packet number, authenticated encrypted type + four 32-bit
  // fields, 16-byte tag. No keyboard data or commands on this socket.
  function send(kind, epoch, seq = 0, x = 0, y = 0) {
    if (!socket || !peerPort || closed) return;
    if (txId >= Number.MAX_SAFE_INTEGER) return failed();
    try {
      const iv = Buffer.alloc(12);
      iv.writeBigUInt64BE(BigInt(++txId), 4);
      const cipher = createCipheriv('aes-256-gcm', txKey, iv);
      const plain = Buffer.allocUnsafe(17);
      plain[0] = kind;
      plain.writeUInt32BE(epoch, 1);
      plain.writeUInt32BE(seq, 5);
      plain.writeInt32BE(x, 9);
      plain.writeInt32BE(y, 13);
      const body = cipher.update(plain);
      cipher.final();
      socket.send(Buffer.concat([iv.subarray(4), body, cipher.getAuthTag()]),
        peerPort, tls.remoteAddress, error => { if (error) failed(); });
    } catch { failed(); }
  }
  function receive(packet, from) {
    if (!socket || !peerPort || !allowed() || packet.length !== 41 ||
        from.port !== peerPort || from.address !== tls.remoteAddress) return;
    const id = Number(packet.readBigUInt64BE());
    if (!Number.isSafeInteger(id) || id <= rxId) return;
    let plain;
    try {
      const iv = Buffer.alloc(12);
      packet.copy(iv, 4, 0, 8);
      const cipher = createDecipheriv('aes-256-gcm', rxKey, iv, {authTagLength:16});
      cipher.setAuthTag(packet.subarray(25));
      plain = cipher.update(packet.subarray(8, 25));
      cipher.final();
    } catch { return; }
    rxId = id;
    const kind = plain[0], epoch = plain.readUInt32BE(1);
    if (kind === ping) {
      lastPing = now();
      send(pong, epoch);
    } else if (kind === pong && probes.has(epoch)) {
      const time = now(), sample = time - probes.get(epoch);
      probes.delete(epoch);
      if (sample < 0 || sample > 750) return;
      jitter += (Math.abs(sample - (rtt ?? sample)) - jitter) / 4;
      rtt = rtt === undefined ? sample : (7 * rtt + sample) / 8;
      lastAck = time;
      if (time - lastPing < 1400 && ++confirmed >= 2 && mode !== 'udp') {
        mode = 'udp';
        reason = 'ready';
        publish();
      }
    } else if (kind === move && receiving && !held.size) {
      const data = {epoch, seq:plain.readUInt32BE(5), x:plain.readInt32BE(9), y:plain.readInt32BE(13)};
      // A datagram may arrive before its TCP begin barrier. Only one latest
      // sample is retained and it cannot grant itself control.
      if (!rx && epoch === rxEpoch + 1) pending = data;
      else apply(data);
    }
  }
  function apply(data) {
    if (!rx || !receiving || held.size || !allowed() || data.epoch !== rx.epoch ||
        !uint(data.seq) || data.seq <= rx.seq || !total(data.x) || !total(data.y)) return;
    const dx = data.x - rx.x, dy = data.y - rx.y;
    const distance = Math.max(Math.abs(dx), Math.abs(dy));
    if (distance > 9999 * Math.min(data.seq - rx.seq, 16)) return;
    rx = {epoch:data.epoch, seq:data.seq, x:data.x, y:data.y};
    const parts = Math.ceil(distance / 9999);
    for (let i = 1; i <= parts; i++) {
      const part = d => Math.round(d * i / parts) - Math.round(d * (i - 1) / parts);
      deliver('move ' + part(dx) + ' ' + part(dy));
    }
  }
  let probeId = 0;
  function probe() {
    const time = now();
    if (!socket || !peerPort || time < nextProbe || !allowed()) return;
    try { if (!socket.address().port) return; } catch { return; }
    nextProbe = time + (mode === 'tcp' ? 700 : mode === 'udp' && !tail ? 400 : 120);
    if (probes.size >= 8) probes.delete(probes.keys().next().value);
    probeId = (probeId + 1) >>> 0;
    probes.set(probeId, time);
    send(ping, probeId);
  }
  function tick() {
    if (closed) return;
    const time = now();
    if (mode === 'probing' && time - started >= 1400) fallback(negotiated ? 'blocked' : 'legacy');
    if (mode === 'udp') {
      const noReply = time - lastAck > Math.max(950, 4 * rtt + 6 * jitter);
      const noProbe = time - lastPing > 1600;
      if (noReply || noProbe)
        fallback('timeout', noReply && noProbe ? 'timeout' : noReply ? 'no-reply' : 'no-probe');
    }
    probe();
    if (time - lastReport >= 2000) publish();
  }
  const timer = setInterval(tick, 150).unref();
  meta('hello');
  publish();

  function handle(line) {
    if (!line.startsWith(prefix)) return false;
    if (closed || line.length > 240) return true;
    let message;
    try { message = JSON.parse(line.slice(6)); } catch { return true; }
    if (message.op === 'hello' && !negotiated) {
      negotiated = true;
      bind();
    } else if (message.op === 'port' && negotiated && !peerPort &&
        Number.isInteger(message.port) && message.port >= 1024 && message.port <= 65535) {
      peerPort = message.port;
      probe();
    } else if (negotiated && message.op === 'grant' && offer === 'out' && allowed()) {
      grant = true;
    } else if (negotiated && message.op === 'begin' && uint(message.epoch) && message.epoch > rxEpoch) {
      rxEpoch = message.epoch;
      rx = receiving && !held.size && allowed() ? empty(rxEpoch) : undefined;
      if (pending) apply(pending);
      pending = undefined;
    } else if (rx && message.epoch === rx.epoch && (message.op === 'check' || message.op === 'end')) {
      apply(message);
      if (message.op === 'end') rx = undefined;
    }
    return true;
  }
  function reset() {
    clearTimeout(tail);
    tail = tx = rx = pending = offer = undefined;
    grant = sending = receiving = false;
    held.clear();
  }
  function observe(line, local) {
    if (line.startsWith('offer ')) {
      reset();
      if (line.split(' ').length === 3) offer = local ? 'out' : 'in';
    } else if (line === 'accepted') {
      if (local && offer === 'in' && negotiated && allowed()) {
        receiving = true;
        meta('grant');
      } else if (!local && offer === 'out') sending = grant;
      offer = undefined;
    } else if (/^(?:key|button) /.test(line) && (local ? sending : receiving)) {
      const key = line.slice(0, -2);
      if (line.endsWith(' 1')) held.add(key);
      else held.delete(key);
    } else if (/^(?:leave|return|return-drag|accepted-locked|input-pause 1|screen-lock 1)( |$)/.test(line)) {
      reset();
    }
  }
  function outgoing(line) {
    if (!line.startsWith('move ')) {
      finish();
      observe(line, true);
      return false;
    }
    if (!sending || held.size || mode !== 'udp' || !allowed()) return false;
    const time = now();
    if (time >= nextProbe) tick();
    if (mode !== 'udp') return false;
    const [, dx, dy] = line.split(' ').map(Number);
    if (tx && (Math.abs(tx.x) + Math.abs(dx) > 79000 || Math.abs(tx.y) + Math.abs(dy) > 79000 || tx.seq === 0xffffffff)) finish();
    if (!tx) {
      if (txEpoch === 0xffffffff) return false;
      tx = empty(++txEpoch);
      meta('begin', {epoch:txEpoch});
      checkpointAt = time;
    }
    tx.x += dx;
    tx.y += dy;
    tx.seq++;
    send(move, tx.epoch, tx.seq, tx.x, tx.y);
    // An immediate socket error already flushed this displacement via end.
    if (!tx) return true;
    if (time - checkpointAt >= 65) {
      meta('check', tx);
      checkpointAt = time;
    }
    if (tail) tail.refresh();
    else tail = setTimeout(() => {
      tail = undefined;
      if (tx && allowed()) meta('check', tx);
    }, 28).unref();
    return true;
  }
  return {handle, outgoing, incoming:line => observe(line, false), reset,
    close() {
      if (closed) return;
      closed = true;
      clearInterval(timer);
      reset();
      dispose();
    }};
}
