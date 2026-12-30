// SPDX-License-Identifier: MPL-2.0
import { createInterface } from 'node:readline';
import { spawn, execFileSync } from 'node:child_process';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { decodePair, inheritPairStore } from '../../../apps/desktop/pair-store.mjs';
import { openMotion } from '../../../apps/desktop/mesh-motion.mjs';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { isIP } from 'node:net';
import { resolve, relative, sep, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import tls from 'node:tls';
import { createHash } from 'node:crypto';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const lines = /^(?:offer (?:left|right|up|down) (?:0|[1-9]\d{0,3}|10000)(?: [a-f0-9]{32})?|return-drag (?:0|[1-9]\d{0,3}|10000) [a-f0-9]{32}|accepted|leave|return|history-request|screen-lock [01]|move -?\d{1,4} -?\d{1,4}|button [0-2] [01]|wheel -?\d{1,4} -?\d{1,4}|key \d{1,3} [01])$/;
const localDragControl = /^(?:drag-arm outgoing [a-f0-9]{32}(?: return)?|(?:drag-arm incoming|drag-disarm) [a-f0-9]{32})$/;
const localCursorLocator = /^cursor-locator (?:0|1(?: (?:black|orangeWhite|shorthair|siamese|oddWhite|tuxedo|ragdoll|bengal|lihua|ring))?)$/;

function connectFailure(code) {
  switch (code) {
    case 'ECONNREFUSED': return 'not-listening';
    case 'ETIMEDOUT': return 'timed-out';
    case 'EHOSTUNREACH': case 'ENETUNREACH': return 'unreachable';
    case 'EACCES': case 'EPERM': return 'permission';
    default: return 'failed';
  }
}

function pairingFailure(code = '') {
  if (typeof code !== 'string') return null;
  switch (code) {
    case 'CERT_HAS_EXPIRED': return 'expired';
    case 'CERT_NOT_YET_VALID': return 'not-yet-valid';
    case 'DEPTH_ZERO_SELF_SIGNED_CERT': case 'SELF_SIGNED_CERT_IN_CHAIN': case 'CERT_UNTRUSTED':
    case 'UNABLE_TO_VERIFY_LEAF_SIGNATURE': case 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY':
    case 'ERR_TLS_CERT_ALTNAME_INVALID': return 'untrusted';
    default: return code.startsWith('ERR_SSL_') || code.startsWith('ERR_TLS_') ? 'failed' : null;
  }
}

function diagnostic(check, result) {
  if (process.connected) process.send({ type: 'diagnostic', check, result }, () => {});
}

function init(path) {
  const folder = resolve(path);
  const location = relative(root, folder);
  if (location !== '..' && !location.startsWith(`..${sep}`)) {
    throw new Error('配对材料必须保存在项目目录外');
  }
  mkdirSync(folder, { mode: 0o700 });
  const keyPath = resolve(folder, 'tls-key.pem');
  const certPath = resolve(folder, 'tls-cert.pem');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes',
    '-days', '2', '-subj', '/CN=cross-screen-prototype', '-addext', 'subjectAltName=DNS:cross-screen-prototype',
    '-keyout', keyPath, '-out', certPath], { stdio: 'ignore' });
  const cert = readFileSync(certPath, 'utf8');
  const token = randomBytes(32).toString('hex');
  for (const [filename, content] of [
    ['host.json', { cert, token, key: readFileSync(keyPath, 'utf8') }],
    ['guest.json', { cert, token }],
  ]) {
    writeFileSync(resolve(folder, filename), JSON.stringify(content), { mode: 0o600, flag: 'wx' });
  }
  console.log('已生成两端短期配对材料。仅通过可信途径将 guest.json 交给对端。');
}

function readLines(stream, onLine, onInvalid, limit = 512) {
  let buffer = '';
  stream.setEncoding('utf8');
  stream.on('data', (chunk) => {
    buffer += chunk;
    let index;
    while ((index = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, index);
      buffer = buffer.slice(index + 1);
      if (line.length > limit) { onInvalid(); return; }
      onLine(line.trimEnd());
    }
    if (buffer.length > limit) { buffer = ''; onInvalid(); }
  });
}

async function start(mode, path, address, portText, adapter, adapterArgs) {
  inheritPairStore();
  if (isIP(address) !== 4 || !/^(?:10\.|192\.168\.|127\.|172\.(?:1[6-9]|2\d|3[01])\.)/.test(address)) {
    diagnostic('transport', 'address-unavailable');
    throw new Error('请输入局域网 IPv4 地址，或使用 127.0.0.1 做本机自测');
  }
  const port = Number(portText);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) {
    diagnostic('transport', 'invalid-port');
    throw new Error('端口应为 1024–65535');
  }
  let pair;
  try { pair = await decodePair(readFileSync(path, 'utf8'), {quiet:true}); } catch { /* The contents of the pairing file stay private. */ }
  if (!pair || typeof pair.token !== 'string' || !/^[a-f0-9]{64}$/.test(pair.token)
    || typeof pair.cert !== 'string' || !pair.cert || (mode === 'host' && (typeof pair.key !== 'string' || !pair.key))) {
    diagnostic('pairing', 'invalid');
    throw new Error('配对材料无效');
  }
  // Keep the session's status records separate from the relay's own diagnostics.
  // The parent consumes complete lines, even if the adapter splits a write.
  const child = spawn(adapter, adapterArgs, { stdio: ['pipe', 'pipe', 'pipe'] });
  const events=createInterface({input:child.stderr,crlfDelay:Infinity});
  events.on('line', line => {
    // Consume local timing records here. Never forward them to a peer or logs.
    if (line.startsWith('[motion-stats]')) {
      const stat = /^\[motion-stats\] (win|mac)((?: \d{1,10}){6})$/.exec(line);
      if (stat && process.env.MOUSEROAM_MOTION_STATS === '1' && process.connected) {
        process.send({ type:'pointer:stats', source:stat[1], values:stat[2].trim().split(' ').map(Number) }, () => {});
      }
      return;
    }
    // Release coordinates belong to this adapter and must never reach the
    // peer, console, or a diagnostic log. Consume malformed records too.
    if (/^\[native-drag\] (?:released|cancelled)/.test(line)) {
      const up = /^\[native-drag\] released ([a-f0-9]{32}) (remote|physical) (-?\d{1,7}) (-?\d{1,7})$/.exec(line);
      const cancel = /^\[native-drag\] cancelled ([a-f0-9]{32})$/.exec(line);
      if (up) fileEvent({type:'input:release', id:up[1], release:up[2], x:Number(up[3]), y:Number(up[4])});
      else if (cancel) fileEvent({type:'input:release', id:cancel[1], release:'cancelled'});
      return;
    }
    process.stderr.write(line+'\n');
  });
  // The original guest keeps the original wire protocol. Other members prove an
  // independent secret over the same pinned TLS listener.
  let group = false, groupPoint, allowControl=true;
  let motion;
  function stopMotion() {
    motion?.close();
    motion = undefined;
  }
  function activateGroup() {
    stopMotion();
    group = true;
  }
  let members = new Map(), withdrawn=new Set();
  const extra = new Map();
  const guests = new Set();
  const digest = token => createHash('sha256').update(token).digest('hex');
  const groupPrefix = 'group ';
  function route(socket, data) {
    if (!socket?.writable || socket.destroyed) return;
    const line = groupPrefix + JSON.stringify(data) + '\n';
    if (Buffer.byteLength(line) > 100000 || socket.writableLength > 400000) return socket.destroy();
    socket.write(line);
  }
  function groupFrame(id, line) {
    if (!line.startsWith(groupPrefix)) return false;
    try {
      const data = JSON.parse(line.slice(groupPrefix.length));
      if (!data || typeof data.type !== 'string') return true;
      if (mode === 'guest' && data.type === 'activate') activateGroup();
      if (group) fileEvent({ type:'group:packet', id, data });
    } catch { /* Ignore an invalid envelope. */ }
    return true;
  }
  let server;
  let socket;
  let linked = false, displayReplies = false;
  const displayReply = line => line === 'return locked' || line === 'return dark';
  let ready = false;
  let remoteReady = false;
  let stopping = false;
  let closingTrust = false;
  let retry;
  let attempted = false;
  const settings = { minVersion: 'TLSv1.2', maxVersion: 'TLSv1.3' };
  const report = (line) => console.error(`[relay] ${line}`);
  const fileEvent = (event) => {
    if (process.connected) process.send(event, () => {});
  };
  const fileFrame = (line) => /^file \{[^\r\n]*\}$/.test(line) && Buffer.byteLength(line) <= 512;
  const clipboardFrame = (line) => /^(?:clip (?:on|off)|cliph? [a-f0-9]{32} \d{1,3} \d{1,3} [A-Za-z0-9+/]+={0,2})$/.test(line)
    && Buffer.byteLength(line) <= 512;
  if (process.connected) {
    process.on('message', (message) => {
      if (message?.type === 'network:interfaces' && mode === 'guest' && !closingTrust && !stopping) {
        // A DHCP change can leave the old TCP connection half-open until its heartbeat expires.
        if (socket?.localAddress && !message.addresses.includes(socket.localAddress)) socket.destroy();
        return;
      }
      if(message?.type==='access:control' && typeof message.enabled==='boolean'){
        if(allowControl && !message.enabled && !group) {
          motion?.reset();
          native('input-control return');
          if(linked){network('leave');network('return');}
        }
        allowControl=message.enabled;
        return;
      }
      if (message?.type === 'trust:disconnect') {
        if (closingTrust || stopping) return;
        if (!message.notify || !linked || !socket?.writable) { stop(); return; }
        closingTrust = true;
        stopMotion();
        linked = false;
        native('offline');
        const deadline = setTimeout(stop, 300).unref();
        socket.write('file {"command":"trust-revoked"}\n', () => {
          clearTimeout(deadline);
          stop();
        });
        return;
      }
      if (message?.type === 'group:members' && mode === 'host') {
        members = new Map(message.members.map(m => [m.verifier,m.id]));
        withdrawn=new Set(message.withdrawn??[]);
        for (const [id, conn] of extra) if (![...members.values()].includes(id)) {
          route(conn,{type:'removed'}); conn.end();
        }
        return;
      }
      if (message?.type === 'group:start' && (mode === 'host' || message.cached===true)) { activateGroup(); return; }
      if (message?.type === 'group:send') {
        route(mode === 'guest' || message.id === 'first' ? socket : extra.get(message.id), message.data);
        return;
      }
      if (typeof message?.line !== 'string') return;
      if (message.type === 'group:native' && group && displayReply(message.line)) return native(message.line);
      if (message.type === 'group:native' && (group || message.line.startsWith('edge-policy '))) {
        if (lines.test(message.line) || localDragControl.test(message.line)
          || /^(?:online|offline|layout-block|layout-edge (?:left|right|up|down) [a-f0-9]{32}|layout-spans (?:left|right|up|down)(?: -?\d{1,6}){2,386}|primary-control (?:local|peer|none|free)|input-control (?:return|pause|resume)|group-jump|group-mode [01]|group-sides [a-z,]{1,24}|edge-policy [0-5](?: [01] [01] (?:-|[A-Za-z0-9+\/=]{1,1368}))?)$/.test(message.line)) native(message.line);
        return;
      }
      if (group && message.type !== 'input:local') return;
      if (message.type === 'input:local' &&
          ((!group && linked && message.line==='jump-local') ||
           localCursorLocator.test(message.line) ||
           (process.platform === 'darwin' && process.env.CROSSSCREEN_MANAGED_CONTROL === '1' && /^mac-lock-control [01]$/.test(message.line)) ||
           /^jump-keys [0-8](?: \d{3,4} \d{1,10}){0,8}$/.test(message.line))) {
        native(message.line);
        return;
      }
      if (message.type === 'input:local' && /^input-control (recover|restart) [a-f0-9]{32}$/.test(message.line)) {
        motion?.reset();
        native(message.line);
        return;
      }
      if (message.type === 'input:local' && /^(?:input-control (?:pause|resume|return)|primary-control (?:local|peer|none|free)|history-key (?:[1-9]|1[0-5]) (?:[4-9]|[1-3][0-9]|5[89]|6[0-9]) [01] [01] [01]|history-paste [0-9]{1,10}(?: [a-f0-9]{32})?)$/.test(message.line)) {
        if (/^input-control (pause|return)$/.test(message.line)) motion?.reset();
        native(message.line);
        return;
      }
      if (linked && message.type === 'layout:local'
          && /^(?:layout-block|layout-edge (?:left|right|up|down) [a-f0-9]{32}|layout-spans (?:left|right|up|down)(?: -?\d{1,6}){2,386})$/.test(message.line)) {
        native(message.line);
        return;
      }
      if (!linked) return;
      if (message.type === 'file:send' && fileFrame(message.line)) {
        network(message.line);
      } else if (message.type === 'drag:local' && localDragControl.test(message.line)) {
        native(message.line);
      } else if (message.type === 'clipboard:send' && clipboardFrame(message.line)) {
        if (message.line.length <= 8 || socket?.writableLength < 4096) {
          network(`file ${JSON.stringify({ command: 'clipboard-text', line: message.line })}`);
        }
      }
    });
    process.on('disconnect', stop);
  }
  let nextMotion = 0;
  function pointerActivity(line) {
    if (!line.startsWith('move ')) return;
    const now = performance.now();
    if (now < nextMotion) return;
    nextMotion = now + 200;
    fileEvent({type:'pointer:active'});
  }
  function native(line) {
    if (child.stdin.writable) child.stdin.write(line + '\n');
    pointerActivity(line);
  }
  function network(line) {
    if (!socket?.writable) return;
    if (socket.writableLength > 32_768) { socket.destroy(); return; }
    socket.write(line + '\n');
    pointerActivity(line);
  }
  function stop() {
    if (stopping) return;
    stopping = true;
    stopMotion();
    clearTimeout(retry);
    native('offline');
    child.stdin.end();
    socket?.destroy();
    for (const conn of guests) conn.destroy();
    server?.close();
  }
  function setLinked() {
    if (linked || closingTrust || stopping) return;
    linked = true;
    // Old relays safely ignore unknown group metadata. Never send an extended
    // dual-device input line unless this authenticated socket opted in.
    if (!group && process.env.CROSSSCREEN_MANAGED_CONTROL === '1') {
      network('group {"type":"display-replies"}');
      const current = socket;
      motion = openMotion({tls:current, host:mode === 'host', control:network, deliver:native, report:fileEvent,
        allowed:() => linked && !group && allowControl && !stopping && !closingTrust &&
          socket === current && current.writable && !current.destroyed});
    }
    if (mode === 'guest' && process.env.CROSSSCREEN_MANAGED_CONTROL === '1') network('file {"command":"group-capable"}');
    if (!group) native('online');
    report('双端输入适配器就绪');
    fileEvent({ type: 'file:online', local: socket?.localAddress, peer: socket?.remoteAddress });
  }
  function attach(connection) {
    let other;
    let joined = false;
    if (mode === 'guest') socket = connection;
    else { guests.add(connection); if (guests.size > 15) { guests.delete(connection); connection.destroy(); return; } }
    diagnostic('transport', 'reached');
    connection.setNoDelay();
    let transportFailed = false;
    connection.setTimeout(2400, () => {
      transportFailed = true;
      diagnostic('transport', 'timed-out');
      connection.destroy();
    });
    let authenticated = false;
    const timer = setInterval(() => { if (authenticated && connection.writable) connection.write('ping\n'); }, 700);
    readLines(connection, (line) => {
      if (connection.destroyed || connection.writableEnded) return;
      if (!authenticated) {
        if (mode === 'host') {
          const match = /^auth ([a-f0-9]{64})$/.exec(line);
          if(match && withdrawn.has(digest(match[1]))){
            connection.end('member-removed\n');
            return;
          }
          if (match) other = members.get(digest(match[1]));
          if (extra.size + Number(!!socket) >= 7) { connection.end('full\n'); return; }
          if (other ? extra.has(other) : socket || !match || !timingSafeEqual(Buffer.from(match[1]), Buffer.from(pair.token))) {
            diagnostic('pairing', 'rejected');
            connection.end('auth-rejected\n', () => connection.destroy());
            return;
          }
          if (other) extra.set(other,connection);
          else socket = connection;
          connection.write('paired\n');
        } else if (line !== 'paired') {
          // Only an explicit response over the pinned TLS session means revocation.
          if(line==='member-removed' && pair.groupMember)fileEvent({type:'group:withdrawn'});
          diagnostic('pairing', line === 'auth-rejected' ? 'rejected' : 'failed');
          connection.destroy();
          return;
        }
        authenticated = true;
        diagnostic('pairing', 'verified');
        report('TLS 身份已确认');
        if (ready) connection.write('ready\n');
        return;
      }
      if (line === 'ping') return;
      if (other) {
        if (!joined && line === 'ready') {
          joined = true;
          fileEvent({type:'group:online', id:other, peer:connection.remoteAddress, local:connection.localAddress});
        } else if (joined && extra.get(other) === connection) groupFrame(other,line);
        return;
      }
      if (line === 'ready') {
        remoteReady = true;
        if (ready) setLinked();
        return;
      }
      // Only the original authenticated socket can withdraw this pairing.
      // Additional members were routed above and never enter this branch.
      if (line === 'file {"command":"trust-revoked"}') {
        if (linked && socket === connection && !pair.groupMember) {
          stopMotion();
          fileEvent({ type: 'trust:withdrawn' });
        }
        return;
      }
      if (linked && line === 'group {"type":"display-replies"}') { displayReplies=true; return; }
      if (linked && socket === connection && motion?.handle(line)) return;
      if (linked && groupFrame('first',line)) return;
      if (mode === 'host' && linked && line === 'file {"command":"group-capable"}') {
        fileEvent({type:'group:capable',id:'first'}); return;
      }
      if (group) return;
      if (linked && displayReplies && displayReply(line)) {
        motion?.incoming(line);
        if (allowControl) native(line);
      } else if (linked && lines.test(line)) {
        if (allowControl) motion?.incoming(line);
        if(allowControl || line==='leave' || line==='return')native(line);
        else if(line.startsWith('offer '))network('return');
      }
      else if (linked && fileFrame(line)) {
        const clipboard = /^file \{"command":"clipboard-text","line":"([^"]+)"\}$/.exec(line)?.[1];
        const pause = /^file \{"command":"input-pause","value":([01])\}$/.exec(line)?.[1];
        if (pause) {
          if (pause === '1') motion?.reset();
          if (allowControl) native(`input-pause ${pause}`);
        }
        else if (clipboard && clipboardFrame(clipboard)) fileEvent({ type: 'clipboard:frame', line: clipboard });
        else fileEvent({ type: 'file:frame', line });
      }
      else protocolFailure();
    }, protocolFailure, 100000);
    function protocolFailure() {
      transportFailed = true;
      diagnostic('transport', 'protocol');
      connection.destroy();
    }
    connection.on('error', (error) => report(error.code ?? 'TLS 连接失败'));
    connection.on('close', () => {
      clearInterval(timer);
      guests.delete(connection);
      if (other && extra.get(other) === connection) {
        extra.delete(other);
        if (joined) fileEvent({type:'group:offline',id:other});
      }
      if (socket !== connection) return;
      stopMotion();
      socket = undefined;
      if (linked && !transportFailed && !stopping) diagnostic('transport', 'disconnected');
      remoteReady = false;
      displayReplies = false;
      linked = false;
      if (!group) native('offline');
      fileEvent({ type: 'file:offline' });
      if (!stopping && mode === 'guest') retry = setTimeout(connect, 850);
    });
    if (mode === 'guest') network(`auth ${pair.token}`);
  }
  function connect() {
    if (!attempted) diagnostic('transport', 'connecting');
    attempted = true;
    let connection;
    try {
      connection = tls.connect({ ...settings, host: address, port, ca: pair.cert,
        servername: 'cross-screen-prototype', rejectUnauthorized: true });
    } catch {
      diagnostic('pairing', 'invalid');
      report('无法读取 TLS 配对材料');
      process.exitCode = 1;
      stop();
      return;
    }
    const timer = setTimeout(() => {
      diagnostic('transport', 'timed-out');
      connection.destroy();
    }, 2400);
    let attached = false;
    connection.once('secureConnect', () => {
      clearTimeout(timer);
      attached = true;
      attach(connection);
    });
    connection.once('error', (error) => {
      if (attached) return;
      report(error.code ?? '连接失败');
      const tlsFailure = pairingFailure(error.code);
      if (tlsFailure) {
        diagnostic('transport', 'reached');
        diagnostic('pairing', tlsFailure);
      } else {
        diagnostic('transport', connectFailure(error.code));
      }
    });
    connection.once('close', () => {
      clearTimeout(timer);
      if (!attached && !stopping) retry = setTimeout(connect, 850);
    });
  }
  readLines(child.stdout, (line) => {
    if (line === 'accepted-locked') {
      motion?.reset();
      line = 'accepted';
    }
    const result = /^input-result ([a-f0-9]{32}) (clear|held|unavailable)$/.exec(line);
    if (result) {
      fileEvent({type:'input:result', id:result[1], state:result[2]});
      return;
    }
    if (line === 'ready') {
      ready = true;
      diagnostic('adapter', 'ready');
      // Only send readiness once the secure peer has authenticated.
      if (remoteReady) {
        network('ready');
        setLinked();
      }
      return;
    }
    if (line === 'history-open') { fileEvent({ type: 'clipboard:history-open' }); return; }
    if (!linked && !group) return;
    const shortcut=/^group-jump k([0-9]{1,10})$/.exec(line);
    if(shortcut){fileEvent({type:'jump:local',handle:shortcut[1]});return;}
    if (group && /^group-point -?\d{1,6} -?\d{1,6}$/.test(line)) {
      groupPoint=line.split(' ').slice(1).map(Number);
      return;
    }
    if (group && (lines.test(line) || displayReply(line) || /^group-(?:jump [0-8]|next (?:left|right|up|down) \d{1,5})$/.test(line))) {
      const point=groupPoint;
      groupPoint=undefined;
      fileEvent({type:'group:input',line,point});
      pointerActivity(line);
      return;
    }
    if (line === 'pet-local' || line === 'pet-takeover') {
      fileEvent({type:'pet:activity', takeover:line === 'pet-takeover'});
      return;
    }
    const pet = /^pet-input ((?:key \d{1,3} [01]|button [0-2] [01]|wheel -?1))$/.exec(line);
    if (pet) { fileEvent({ type: 'pet:input', line: pet[1] }); return; }
    if (group) return;
    const layout = /^layout-applied (left|right|up|down) ([a-f0-9]{32})$/.exec(line);
    if (layout) {
      fileEvent({ type: 'layout:applied', edge: layout[1], id: layout[2] });
      return;
    }
    const pause = /^input-pause ([01])$/.exec(line)?.[1];
    if (!allowControl) {if(line.startsWith('offer '))native('return');return;}
    if ((pause || displayReply(line) || lines.test(line)) && motion?.outgoing(line)) {
      pointerActivity(line);
      return;
    }
    if (pause) network(`file {"command":"input-pause","value":${pause}}`);
    else if (displayReply(line)) network(displayReplies ? line : 'return');
    else if (lines.test(line)) network(line);
  }, stop);
  child.stdin.on('error', stop);
  child.on('error', (error) => {
    diagnostic('adapter', error.code === 'ENOENT' ? 'missing' : error.code === 'EACCES' ? 'permission' : 'failed');
    report(error.code ?? '无法启动输入适配器');
    process.exitCode = 1;
    stop();
  });
  child.on('exit', (code) => {
    if (!stopping) {
      diagnostic('adapter', 'failed');
      process.exitCode = code || 1;
    }
    stop();
  });
  child.on('close', () => {
    if (process.connected) process.disconnect();
  });
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  // Wait for the adapter before connecting so the readiness snapshot is truthful.
  const launch = setInterval(() => {
    if (stopping) { clearInterval(launch); return; }
    if (!ready) return;
    clearInterval(launch);
    if (mode === 'guest') connect();
    else {
      try { server = tls.createServer({ ...settings, key: pair.key, cert: pair.cert }, attach); }
      catch {
        diagnostic('pairing', 'invalid');
        report('无法读取 TLS 配对材料');
        process.exitCode = 1;
        stop();
        return;
      }
      server.on('error', (error) => {
        diagnostic('transport', { EADDRINUSE: 'port-in-use', EADDRNOTAVAIL: 'address-unavailable' }[error.code] ?? connectFailure(error.code));
        report(error.code ?? '无法监听');
        process.exitCode = 1;
        stop();
      });
      server.on('tlsClientError', (error) => {
        if (!socket) {
          diagnostic('transport', 'reached');
          diagnostic('pairing', pairingFailure(error.code) ?? 'failed');
        }
        report(error.code ?? 'TLS 握手失败');
      });
      server.listen(port, address, () => {
        diagnostic('transport', 'listening');
        report(`已监听 ${address}:${port}`);
      });
    }
  }, 30);
}

const [mode, path, address, port, adapter, ...adapterArgs] = process.argv.slice(2);
try {
  if (mode === 'init' && path) init(path);
  else if ((mode === 'host' || mode === 'guest') && path && address && port && adapter) {
    await start(mode, path, address, port, adapter, adapterArgs);
  } else {
    throw new Error('用法：node peer.mjs init <配对目录> 或 node peer.mjs host|guest <配对文件> <局域网地址> <端口> <适配器> [参数]');
  }
} catch (error) {
  console.error(`[relay] ${error.message}`);
  if (process.connected) process.disconnect();
  process.exitCode = 1;
}
