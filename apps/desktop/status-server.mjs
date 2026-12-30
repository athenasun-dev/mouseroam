// SPDX-License-Identifier: MPL-2.0
import { createPetState, createPetFocus } from './pet-state.mjs';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import http from 'node:http';
import { plainPart, maxPlainBytes } from './clipboard-rich.mjs';
import { maxClipboardTextBytes } from './clipboard-text.mjs';
import { maxClipboardImageBytes } from './clipboard-image.mjs';

const localAddress = '127.0.0.1';
const maxClients = 16;
const maxTransferHistory = 100;
const finalTransferStates = new Set(['completed', 'failed', 'cancelled', 'interrupted']);
const routes = {
  '/mo.png': ['mo.png', 'image/png'],
  '/cats.png': ['cats.png', 'image/png'],
  '/hardware.png': ['hardware.png', 'image/png'],
  '/dawn.jpg': ['dawn.jpg', 'image/jpeg'],

  '/': ['index.html', 'text/html; charset=utf-8'],
  '/status.css': ['status.css', 'text/css; charset=utf-8'],
  '/languages.mjs': ['languages.mjs', 'text/javascript; charset=utf-8'],
  '/i18n.mjs': ['i18n.mjs', 'text/javascript; charset=utf-8'],
  '/workspaces.mjs': ['workspaces.mjs', 'text/javascript; charset=utf-8'],
  '/first-use.mjs': ['first-use.mjs', 'text/javascript; charset=utf-8'],
  '/status.mjs': ['status.mjs', 'text/javascript; charset=utf-8'],
  '/history-shortcut.mjs': ['history-shortcut.mjs', 'text/javascript; charset=utf-8'],
  '/launch-ready.mjs': ['launch-ready.mjs', 'text/javascript; charset=utf-8'],
  '/layout-geometry.mjs': ['layout-geometry.mjs', 'text/javascript; charset=utf-8'],
};
const focusLine = /^\[desktop-session\] \{"event":"focus","state":"(offline|local|offering|accepting|remote|receiving)"(?:,"locked":(true|false))?(?:,"paused":(true|false),"peerPaused":(true|false))?\}$/;
const typingLine = '[desktop-session] {"event":"activity","state":"typing"}';
// Only the local adapter reports the outcome of rendering. A focus change
// or a peer acknowledgement cannot tell us whether a frame was submitted.
const locatorLine = /^\[native-locator\] (local|remote|return|startup) (shown|completed|interrupted|recovered|disabled|drag|cancelled|asset|window|layer|draw|position|timeout|init)$/;
const handoffCheckLine = /^\[handoff-check\] (edge-key-held|edge-button-held|edge-policy|edge-hook-idle|local-state-repaired|local-button-repaired|local-input-held|layout-mismatch|control-busy|drag-not-ready|no-seam|source-retreat|source-timeout|source-input-held|source-cancel|peer-return|peer-locked|peer-dark|desktop-locked|display-dark|elevated-input|input-denied|pointer-placement|source-reclaimed|input-unavailable|input-resumed)$/;
const displayDenials = new Set(['peer-locked','peer-dark']);
const handoffRefusalLine = /^\[handoff-check\] (takeover-guard|control-sending|handoff-pending|local-paused|peer-paused|control-locked|peer-offline)$/;
const fallbackCauses = new Set(['blocked','timeout','no-reply','no-probe']);
const inputNoticeReasons = new Set(['elevated-input','input-denied','pointer-placement']);
const elevatedEdgeLine = /^\[handoff-check\] (edge-key-held|edge-button-held|edge-hook-idle|local-input-held|input-unavailable) elevated$/;
const inputHintResults = new Set(['pet','pointer','missed','busy','covered']);
const tcpPointerReasons = new Set(['blocked','timeout','legacy','disabled','degraded']);
const linkCounter = value => Number.isSafeInteger(value) && value >= 0 && value <= 0xffffffff;
// The first shortcut only stages files. A subsequent native paste is not observable here.
const resultReasons = new Set(['ready','failed']);
const fileNoticeReasons = new Set(['limit','source','space','attachment-limit']);
const pasteReasons = new Set([...resultReasons,...fileNoticeReasons,'preparing','changed','excluded']);
const pasteHints = new Set(['pet','pointer','missed']);
const dragReasons = new Set(['direct','preparing','cancelled','no-release','unknown-target',
  'partial','unavailable','full','rejected','accepted']);
const hintLifetime = 5000;
const preparingDelay = 1000;
const preparationLimit = 310000;
const nativeCommands = new Set(['/send-file', '/cancel-file', '/cancel-paste', '/preview-drag', '/preview-edge-drag', '/commit-drag',
  '/cancel-drag', '/arm-drag', '/leave-drag-edge', '/stage-shell-drop', '/finish-shell-drop', '/fail-shell-drop',
  '/file-clipboard-setting', '/copy-file-clipboard', '/paste-file-clipboard', '/paste-attachment-clipboard', '/relay-press', '/relay-clipboard', '/relay-drag', '/cancel-relay', '/input-control', '/paste-history-local']);
const privateSettings = new Set(['macLockBinding','deviceShortcuts','peerAccess','meshCache','groupRegistry','layoutProfiles', 'hostEdge', 'hostPlacement', 'controller', 'clipboardFileRefs']);
const publicSettings = (values) => Object.fromEntries(Object.entries(values).filter(([key]) => !privateSettings.has(key)));

// The pairing view needs direction and type only. Never put raw preferences,
// history, paths or device rules into the event stream.
function clipboardScope(preferences) {
  const saved = preferences?.read();
  const kinds = ['text', 'image', 'file'];
  if (!saved || !kinds.every(kind => ['', 'Send', 'Receive'].every(suffix =>
    typeof saved[kind + 'Clipboard' + suffix] === 'boolean'))) return;
  const enabled = direction => kinds.filter(kind => saved[kind+'Clipboard'] && saved[kind+'Clipboard'+direction]);
  return {send:enabled('Send'), receive:enabled('Receive')};
}
const imageCommands = new Set(['/native-image-clipboard', '/native-image-clipboard-setting', '/ack-image-clipboard', '/clear-image-clipboard']);

// macOS supplies UUID().uuidString, Windows supplies StringFromGUID2 with
// braces. Only the standalone development server has no native launcher.
export function localSession(required = false) {
  const session = process.env.CROSSSCREEN_APP_SESSION;
  if (session === undefined && !required && process.env.CROSSSCREEN_PROTECT_PAIR !== '1'
      && process.env.CROSSSCREEN_MAIN_WINDOW !== '1' && process.env.CROSSSCREEN_SPACE_DEFAULT === undefined) return;
  const uuid = session?.startsWith('{') && session.endsWith('}') ? session.slice(1,-1) : session;
  if (!uuid || !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(uuid))
    throw new Error('Missing or invalid desktop session');
  return session;
}

// A web view does not attach application headers to its module imports. Keep
// the anonymous GET list identical at the launcher and the worker boundary.
export function authorizedLocalRequest(request, address, session, setupAsset = false) {
  const {host,origin,'sec-fetch-site':site} = request.headers;
  if (host !== address || (origin !== undefined && origin !== 'http://' + address)
      || (site && site !== 'same-origin' && site !== 'none') || !request.url?.startsWith('/')) return false;
  return !session || request.headers['x-crossscreen-session'] === session ||
    (request.method === 'GET' && (setupAsset || Object.hasOwn(routes,request.url)));
}

export async function readLocalObject(request,response,limit) {
  const chunks = [];
  let size = 0;
  try {
    for await (const chunk of request) {
      size += chunk.length;
      if (size > limit) {
        response.writeHead(413,{Connection:'close'}).end();
        return;
      }
      chunks.push(chunk);
    }
    if (response.destroyed || !request.complete) return;
    const payload = JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks)));
    if (payload && typeof payload === 'object' && !Array.isArray(payload)) return payload;
  } catch { /* Interrupted or malformed commands must not invoke a handler. */ }
  if (!response.destroyed) response.writeHead(400).end();
}

function nativeRequest(request) {
  return request.headers['x-crossscreen-native'] === '1' && !request.headers.origin && !request.headers['sec-fetch-site'];
}

export function servePetFrame(request, response, pet, preferences, frownAt, waited=false) {
  const petFrame = /^\/native-pet-frame\?([01])(?:&x=(-?\d{1,3})&y=(-?\d{1,3}))?(&lift=1)?$/.exec(request.url);
  if (!petFrame) return false;
  if (!nativeRequest(request)) return response.writeHead(403).end();
  const gaze = petFrame[2] === undefined ? undefined : petFrame.slice(2,4).map(value => Math.max(-1,Math.min(1,Number(value)/100)));
  const settings = preferences?.readPet?.() ?? preferences?.read();
  const visible = settings?.petVisible !== false;
  if (visible && !waited && frownAt === undefined) {
    const rest = pet.rest?.(gaze, Boolean(petFrame[4]));
    if (rest) {
      void rest.then(() => {
        if (!response.destroyed) servePetFrame(request,response,pet,preferences,frownAt,true);
      });
      return true;
    }
  }
  response.setHeader('X-CrossScreen-Pet-Scale', settings?.petScale ?? 100);
  response.setHeader('X-CrossScreen-Pet-Visible', visible ? '1' : '0');
  const frame = visible && pet.render(!settings?.petReducedMotion && petFrame[1] === '1', gaze, Boolean(petFrame[4]), settings?.petSkin, Date.now(),
    () => response.setHeader('X-CrossScreen-Pet-Ring-Only','1'), frownAt);
  if (!frame) return response.writeHead(204, { 'Cache-Control':'no-store' }).end();
  void frame.then(png => {
    if (response.destroyed) return;
    if (!png) return response.writeHead(204, { 'Cache-Control':'no-store' }).end();
    response.writeHead(200, { 'Content-Type':'image/png', 'Cache-Control':'no-store' }).end(png);
  }).catch(() => { if (!response.destroyed && !response.headersSent) response.writeHead(503).end(); });
  return true;
}

export async function openStatusServer({ access, shortcuts, lockControl, platform, role, edge, port = 0, fileCommand, readRelay, readDrag, readClipboard, textClipboard, imageClipboard,
  readImageClipboard = () => imageClipboard, diagnostics, openPermission, preferences, layout, joinSession, trust, pairing, controller, clipboardHistory, recordBinding, changeClipboardMode, suppressCopy, group }) {
  const session = localSession();
  function visibleSettings(values) {
    const result=publicSettings(values);
    if (platform === 'mac' && lockControl) result.macLockControl = lockControl.read();
    if(shortcuts)result.jumpKeys=shortcuts.read(values);
    return result;
  }
  // Quiet login does not need any page resources. Coalesce concurrent reads
  // of an allowlisted asset without pinning the whole UI for the session.
  const pageReads = new Map();
  const subscribers = new Set();
  let lastMotion, pointerLink, linkAt;
  // Keep past refusals in this workspace's server, off the input and SSE paths.
  // Snapshot owns the latest event, including any subsequent bubble receipt.
  const pastHandoffs = [];
  function withInputDiagnostics(state) {
    if (snapshot.handoffCheck) state = {...state, handoffHistory:[snapshot.handoffCheck,...pastHandoffs]};
    if (snapshot.connection !== 'online') return state;
    const now = Date.now();
    // UDP reports every two seconds. A TCP-only session may report just once.
    if (pointerLink && pointerLink.transport !== 'tcp' && (now < linkAt || now - linkAt >= 8000)) pointerLink = undefined;
    return {...state, ...(lastMotion && now-lastMotion.at <= 60000 && {motion:lastMotion}), ...(pointerLink && {pointerLink})};
  }
  const nativeSubscribers = new WeakSet();

  // Match DesktopStatus fields only. History can exceed the native SSE line limit.
  function nativeEvent(attachmentNotice, notice) {
    const {connection,focus,switching,edge,typing,locked,paused,peerPaused,petVisible,layout,trust,transfer} = snapshot;
    const state = {connection,focus,switching,edge,typing,locked,paused,peerPaused,petVisible,attachmentNotice,
      layout: layout && {phase:layout.phase}, trust: trust && {peerName:trust.peerName}};
    const alert = currentInputNotice();
    if (platform === 'mac' && displayDenials.has(alert?.reason)) {
      state.inputNotice = alert.reason;
      state.inputNoticeAt = alert.at;
    }
    if (notice) {
      state.attachmentNoticeAt = notice.at;
      state.attachmentRevision = notice.revision;
    }
    if (transfer) {
      const {id,direction,state:phase,reason,recovering,fileCount,filesCompleted,awaitingShell,sourceStall} = transfer;
      state.transfer = {id,direction,state:phase,reason,recovering,fileCount,filesCompleted,awaitingShell,sourceStall};
    }
    if (platform === 'mac' && hasPaste()) state.pasteTasks = pasteProgress();
    return `data: ${JSON.stringify(state)}\n\n`;
  }
  const pet = createPetState();
  const petFocus = createPetFocus(() => controller?.claimPet?.(), updatePet);
  let snapshot = { platform, role, edge, connection: 'starting', focus: null, switching: false, typing: false, locked: false,
    clipboardScope: clipboardScope(preferences),
    paused: false, peerPaused: false, ...(preferences && { petVisible: preferences.read().petVisible ?? null }),
    ...(layout && { layout: { phase: 'waiting', reason: null } }),
    ...(joinSession && { join: { phase: 'starting', reason: null } }),
    ...(trust && { trust: trust.initial }),
    ...(pairing && { pairing: { phase: 'idle' } }) };
  pet.update(snapshot);
  let quietTimer, pasteTimer, pendingHint, hintTimer, dragTimer;
  let lastWindowsBubble = 0, windowsBubbleUntil = 0;
  let nativeFocus, crossings=0, receipt;
  // The Windows pet polls a short-lived notice. Never replay a historical
  // diagnostic after a disconnect, pause, active transfer or paste.
  let inputNotice, nextGenericNotice = 0, lastCheckAt = 0;
  const currentInputNotice = () => inputNotice && performance.now() < inputNotice.until ? inputNotice : undefined;
  function canNotifyInput() {
    return (platform === 'windows' || platform === 'mac') && snapshot.connection === 'online' && !snapshot.paused && !snapshot.peerPaused &&
      !['preparing', 'waiting', 'sending', 'receiving', 'placing'].includes(snapshot.transfer?.state) &&
      snapshot.pasteCheck?.reason !== 'preparing';
  }

  let transferHistory;
  const running = new Map();
  // A receiver creates these IDs locally. Never arm a cancel button for an
  // outgoing job, a drag, an attachment, or a completed transfer.
  function directPaste(task) {
    return task?.directPaste === true && task.direction === 'incoming' &&
      ['preparing','waiting','receiving'].includes(task.state) &&
      /^[a-f0-9]{32}$/.test(task.id);
  }
  function hasPaste() {
    // "locked" pins pointer focus. Native clients separately check OS screen lock.
    return snapshot.connection === 'online' && snapshot.activeTransfers?.some(directPaste);
  }
  function pasteProgress() {
    if (!hasPaste()) return [];
    const bytes = n => Number.isSafeInteger(n) && n > 0 ? n : 0;
    return snapshot.activeTransfers.filter(directPaste).slice(0,8).map(task => ({
      id:task.id, bytes:bytes(task.bytes), total:bytes(task.total), bytesPerSecond:bytes(task.bytesPerSecond),
      fileCount:bytes(task.fileCount) || 1,
      name:typeof task.name === 'string' && !/[\x00-\x1f\\/\x7f]/.test(task.name) &&
        Buffer.byteLength(task.name) <= 200 ? task.name : ''
    }));
  }
  const samples = new Map();
  function withRate(task) {
    const now = performance.now();
    const before = samples.get(task.id);
    if (!['sending','receiving'].includes(task.state) || task.recovering || !Number.isFinite(task.bytes)) {
      samples.delete(task.id);
      return task;
    }
    if (!before || task.bytes<before.bytes) {
      samples.set(task.id,{now,bytes:task.bytes});
      return task;
    }
    if (now-before.now>=400) {
      before.rate=Math.round((task.bytes-before.bytes)*1000/(now-before.now));
      before.bytes=task.bytes;
      before.now=now;
    }
    return before.rate ? {...task,bytesPerSecond:before.rate} : task;
  }

  function send(response, text) {
    if (!response.write(text)) response.destroy();
  }

  function updatePet() {
    const focus = petFocus.update(snapshot, nativeFocus);
    if (inputNotice && (focus !== 'local' || snapshot.switching || snapshot.petVisible === false))
      inputNotice.frownAt = undefined;
    pet.update({ ...snapshot, focus });
  }

  function refreshScope() {
    publish({clipboardScope:clipboardScope(preferences)}, {uiOnly:true});
  }

  function publish(changes, { uiOnly = false } = {}) {
    snapshot = { ...snapshot, ...changes, ...(diagnostics && {trial:{input:diagnostics.adapter?.(),crossings,receipt}}) };
    if (snapshot.connection !== 'online' || snapshot.paused || snapshot.peerPaused) lastMotion = undefined;
    if (snapshot.connection !== 'online' || snapshot.group) pointerLink = undefined;
    if (inputNotice && !canNotifyInput()) inputNotice = undefined;
    if (displayDenials.has(inputNotice?.reason) && snapshot.focus === 'peer') inputNotice = undefined;
    if (snapshot.connection !== 'online' && snapshot.dragCheck) {
      clearTimeout(dragTimer);
      delete snapshot.dragCheck;
    }
    if (snapshot.connection !== 'online' && snapshot.pasteCheck) {
      clearTimeout(pasteTimer);
      forgetHint();
      delete snapshot.pasteCheck;
    }
    if (!uiOnly) updatePet();
    let event;
    for (const response of subscribers) {
      if (nativeSubscribers.has(response)) {
        if (!uiOnly) send(response, nativeEvent());
      } else {
        event ??= `data: ${JSON.stringify(snapshot)}\n\n`;
        send(response, event);
      }
    }
  }

  function forgetHint() {
    clearTimeout(hintTimer);
    pendingHint = undefined;
  }

  function notifyNative(notice) {
    const event = nativeEvent(notice?.reason ?? 'clear',notice);
    for (const response of subscribers) if (nativeSubscribers.has(response)) send(response,event);
  }

  function reportPaste(reason, hint) {
    if (!pasteReasons.has(reason) || snapshot.connection !== 'online') return false;
    windowsBubbleUntil = 0;
    forgetHint();
    clearTimeout(pasteTimer);
    const at = Date.now();
    const previous = snapshot.pasteCheck;
    const pasteCheck = {reason,at};
    if (hint) pasteCheck.hint = hint;
    if (previous?.reason === 'preparing' && reason !== 'preparing' && at >= previous.at &&
        at - previous.at <= preparationLimit) pasteCheck.elapsedMs = at - previous.at;
    publish({pasteCheck});
    pasteTimer = setTimeout(() => publish({pasteCheck:undefined}), 600_000).unref();
    return true;
  }

  function liveHint() {
    if (!pendingHint || pendingHint.at !== snapshot.pasteCheck?.at || snapshot.connection !== 'online') return;
    const age = Date.now() - pendingHint.at;
    if (pendingHint.reason === 'preparing') {
      if (age >= preparingDelay && age < preparationLimit) return pendingHint;
    } else if (age >= 0 && age < hintLifetime) return pendingHint;
  }

  function beginNotice(reason, revision) {
    // The clipboard sequence stays on the native stream. No stale selection
    // may gain a fresh reminder when a subscriber reconnects.
    const notice = {reason, revision, at:snapshot.pasteCheck.at};
    pendingHint = notice;
    if (reason === 'preparing') {
      notifyNative();
      hintTimer = setTimeout(() => {
        if (pendingHint !== notice) return;
        if (liveHint()) notifyNative(notice);
        hintTimer = setTimeout(forgetHint, preparationLimit - preparingDelay).unref();
      }, preparingDelay).unref();
      return;
    }
    notifyNative(notice);
    hintTimer = setTimeout(() => {
      if (pendingHint !== notice) return;
      forgetHint();
      if (reason === 'ready' && snapshot.pasteCheck?.at === notice.at && !snapshot.pasteCheck.hint)
        publish({pasteCheck:{...snapshot.pasteCheck,hint:'unconfirmed'}});
    },hintLifetime).unref();
  }

  function localPageRequest(request, header) {
    return request.headers[header] === '1'
      && (!request.headers.origin || request.headers.origin === `http://${request.headers.host}`)
      && (!request.headers['sec-fetch-site'] || request.headers['sec-fetch-site'] === 'same-origin');
  }

  async function command(request, response, pageHeader) {
    const authorized = pageHeader ? localPageRequest(request, pageHeader) : nativeRequest(request);
    const permissions=request.url==='/access';
    const grouping = request.url === '/group';
    const settings = request.url === '/settings';
    const display = request.url === '/layout';
    const joining = request.url === '/join';
    const revoking = request.url === '/trust/revoke';
    const recovering = request.url === '/trust/recover';
    const enrolling = request.url === '/pairing';
    const handingOff = request.url === '/controller';
    const history = request.url === '/clipboard-history';
    if (!(permissions ? access : grouping ? group : settings ? preferences : display ? layout : joining ? joinSession : recovering ? trust?.recover : revoking ? trust : enrolling ? pairing : handingOff ? controller : history ? clipboardHistory : fileCommand) || !authorized
      || request.headers['content-type'] !== 'application/json') {
      return response.writeHead(403).end();
    }
    const fileList = ['/copy-file-clipboard','/send-file','/preview-drag','/preview-edge-drag'].includes(request.url);
    const payload = await readLocalObject(request,response,fileList ? 256*1024 : 32768);
    if (!payload) return;
    try {
      if (request.url === '/copy-file-clipboard' && Object.hasOwn(payload,'failure') &&
          (Object.keys(payload).length !== 2 || !Array.isArray(payload.paths) || payload.paths.length !== 0 ||
            !['source','limit'].includes(payload.failure))) return response.writeHead(400).end();
      if (request.url === '/cancel-paste') {
        if (Object.keys(payload).length !== 1 || typeof payload.id !== 'string' || !/^[a-f0-9]{32}$/.test(payload.id))
          return response.writeHead(400).end();
        if (!hasPaste() || !directPaste(running.get(payload.id))) return response.writeHead(409).end();
        await fileCommand('/cancel-file', {id:payload.id});
        return response.writeHead(202,{'Cache-Control':'no-store'}).end();
      }
      if (request.url === '/relay-press' || request.url === '/cancel-relay') {
        const press = request.url === '/relay-press';
        if (Object.keys(payload).length !== (press ? 2 : 1) || typeof payload.id !== 'string' ||
            !/^[a-f0-9]{32}$/.test(payload.id) || (press && !Number.isSafeInteger(payload.sequence)))
          return response.writeHead(400).end();
      }
      if (['/paste-attachment-clipboard','/relay-clipboard','/relay-drag'].includes(request.url)) {
        if (Object.keys(payload).length !== 1 || typeof payload.id !== 'string' ||
            !/^[a-f0-9]{32}$/.test(payload.id)) return response.writeHead(400).end();
        const abort = new AbortController();
        response.once('close', () => { if (!response.writableEnded) abort.abort(); });
        if (response.destroyed) return;
        const paths = await fileCommand(request.url,payload,abort.signal);
        if (response.destroyed) return;
        return response.writeHead(200, {'Content-Type':'application/octet-stream','Cache-Control':'no-store'})
          .end(Buffer.from(paths.join('\0')));
      }
      if (handingOff && Object.keys(payload).length && (Object.keys(payload).length !== 1 ||
          typeof payload.free !== 'boolean')) return response.writeHead(400).end();
      if (settings && privateSettings.has(payload?.key)) return response.writeHead(400).end();
      let task;
      if (settings && payload?.key === 'clipboardHistoryCapacity' && controller && (snapshot.group ? snapshot.group.owner!==snapshot.group.self : controller.state().owner !== 'local')) {
        return response.writeHead(403).end();
      }
      if(settings && shortcuts && payload?.key==='jumpKeys') task=visibleSettings(await shortcuts.save(payload.value));
      else if (settings && payload?.key === 'macLockControl') {
        if (platform !== 'mac' || !lockControl || !session || pageHeader || !nativeRequest(request)
          || typeof payload.value !== 'boolean' || Object.keys(payload).length !== 2)
          return response.writeHead(403).end();
        task = visibleSettings(await lockControl.set(payload.value));
      }
      else if (permissions) task=await access(payload);
      else if (grouping) task = await group().request(payload);
      else if (settings) {
        if (payload?.key === 'historyBinding' && payload.value?.winV && platform !== 'windows') return response.writeHead(400).end();
        const initialize = payload?.initialize === true;
        if (initialize && (pageHeader || payload.key !== 'petVisible' || payload.value !== false)) {
          return response.writeHead(400).end();
        }
        task = visibleSettings(await preferences.set(payload?.key, payload?.value, { initialize }));
        if (payload?.key === 'petVisible') publish({ petVisible: task.petVisible });
      }
      else if (display) task = await layout.request(payload?.edge, payload?.offset);
      else if (joining) task = await joinSession.request(payload);
      else if (enrolling) task = await pairing.request(payload);
      else if (handingOff) task = typeof payload?.free==='boolean' ? await controller.mode(payload.free) : await controller.request();
      else if (history && payload?.action === 'record' && recordBinding && typeof payload.active === 'boolean') {
        recordBinding(payload.active);
        task = {};
      }
      else if (history && payload?.action === 'mode' && changeClipboardMode) task = changeClipboardMode(payload.mode);
      else if (history && payload?.action === 'retry-file-refs') task = await clipboardHistory.retryFileRefs();
      else if (history && payload?.action === 'clear') task = group?.()?.active() ? await group().request({action:'clear'}) : await clipboardHistory.resetGroup();
      else if (history && ['windows','mac'].includes(platform) && payload?.action === 'open') { clipboardHistory.open(); task = {}; }
      else if (history) task = await clipboardHistory.select(payload?.id, ['windows','mac'].includes(platform) ? payload?.popup : undefined);
      else if (request.url === '/copy-file-clipboard' && (payload?.path || payload?.paths?.length || payload.failure) && suppressCopy?.()) task = {};
      else if (recovering) {
        if (payload.confirmed !== true || Object.keys(payload).length !== 1) return response.writeHead(400).end();
        task = await trust.recover();
      }
      else if (revoking && payload?.confirmed === true) task = await trust.revoke();
      else if (revoking) return response.writeHead(400).end();
      else task = await fileCommand(request.url === '/transfer/cancel' ? '/cancel-file' : request.url, payload);
      if ((settings && /^(text|image|file)Clipboard(Send|Receive)?$/.test(payload?.key)) ||
          request.url === '/file-clipboard-setting') refreshScope();
      return response.writeHead(202, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }).end(JSON.stringify(task));
    } catch (error) {
      if (response.destroyed) return;
      const reason = error.reason ?? 'source';
      if (request.url === '/paste-file-clipboard' && reason === 'cancelled') return response.writeHead(204).end();
      const code = request.url === '/copy-file-clipboard' && reason === 'source' ? 422
        : request.url === '/paste-file-clipboard' && reason === 'full' ? 507
        : { limit:413, busy: 409, 'rate-limited': 429, offline: 503, 'settings-unavailable': 503 }[reason] ?? 400;
      response.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' }).end(JSON.stringify({ reason }));
    }
  }

  async function clipboardCommand(request, response) {
    if (!textClipboard || !nativeRequest(request)) return response.writeHead(403).end();
    if (request.method === 'GET' && request.url === '/native-text-clipboard') {
      const { enabled, incoming } = textClipboard.read();
      const header = `${Number(enabled)}\n${incoming ? `${incoming.id}\n` : ''}`;
      return response.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' })
        .end(incoming ? Buffer.concat([Buffer.from(header), incoming.body]) : header);
    }
    if (request.method !== 'POST' || request.headers['content-type'] !== 'text/plain; charset=utf-8') {
      return response.writeHead(405).end();
    }
    const chunks = [];
    let size = 0;
    try {
      const limit = request.url === '/native-text-clipboard' ? maxClipboardTextBytes : 32;
      for await (const chunk of request) {
        size += chunk.length;
        if (size > limit) return response.writeHead(413, { Connection: 'close' }).end();
        chunks.push(chunk);
      }
      const body = Buffer.concat(chunks);
      if (request.url === '/native-text-clipboard') {
        if (plainPart(body).length > maxPlainBytes) return response.writeHead(413).end();
        const accepted = suppressCopy?.() || (group?.()?.active() ? group().copyText(body) : textClipboard.copy(body));
        if (accepted) readImageClipboard()?.revokeOutgoing();
        return response.writeHead(accepted ? 202 : 400).end();
      }
      const value = body.toString();
      if (request.url === '/native-text-clipboard-setting' && (value === '0' || value === '1')) {
        if (preferences) {
          await preferences.set('textClipboard', value === '1');
          refreshScope();
        }
        else textClipboard.setting(value === '1');
        return response.writeHead(202).end();
      }
      if (request.url === '/ack-text-clipboard' && /^[a-f0-9]{32}$/.test(value)) {
        textClipboard.acknowledge(value);
        return response.writeHead(202).end();
      }
      return response.writeHead(400).end();
    } catch {
      if (!response.destroyed) return response.writeHead(400).end();
    }
  }

  async function clipboardImageCommand(request, response, id) {
    const imageClipboard = readImageClipboard();
    if (!imageClipboard || !nativeRequest(request)) return response.writeHead(403).end();
    if (request.method === 'GET') {
      const { enabled, incoming } = imageClipboard.read();
      if (id) {
        if (incoming?.id !== id) return response.writeHead(404).end();
        return response.writeHead(200, { 'Content-Type': 'image/png', 'Content-Length': incoming.body.length }).end(incoming.body);
      }
      if (request.url === '/native-image-clipboard') {
        return response.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' })
          .end(`${Number(enabled)}\n${incoming ? `${incoming.id}\n` : ''}`);
      }
    }
    if (request.method !== 'POST' || id) return response.writeHead(405).end();
    const upload = request.url === '/native-image-clipboard';
    const type = upload ? 'image/png' : 'text/plain; charset=utf-8';
    if (request.headers['content-type'] !== type) return response.writeHead(415).end();
    const chunks = [];
    let size = 0;
    try {
      for await (const chunk of request) {
        size += chunk.length;
        if (size > (upload ? maxClipboardImageBytes : 32)) return response.writeHead(413, { Connection: 'close' }).end();
        chunks.push(chunk);
      }
      const body = Buffer.concat(chunks);
      if (upload) {
        const accepted = suppressCopy?.() || imageClipboard.copy(body);
        if (accepted) textClipboard?.revokeOutgoing();
        else imageClipboard.revokeOutgoing();
        return response.writeHead(accepted ? 202 : 400).end();
      }
      const value = body.toString();
      if (request.url === '/native-image-clipboard-setting' && (value === '0' || value === '1')) {
        if (preferences) {
          await preferences.set('imageClipboard', value === '1');
          refreshScope();
        }
        else imageClipboard.setting(value === '1');
      } else if (request.url === '/ack-image-clipboard' && /^[a-f0-9]{32}$/.test(value)) {
        imageClipboard.acknowledge(value);
      } else if (request.url === '/clear-image-clipboard' && value === '1') {
        imageClipboard.revokeOutgoing();
      } else return response.writeHead(400).end();
      return response.writeHead(202).end();
    } catch {
      if (!response.destroyed) return response.writeHead(400).end();
    }
  }

  async function handle(request,response) {
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('Content-Security-Policy', "default-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'");
    if (!authorizedLocalRequest(request, `${localAddress}:${server.address()?.port}`,session)) {
      return response.writeHead(403).end();
    }
    if (request.url === '/native-input-hint' && request.method === 'POST') {
      if (!['windows','mac'].includes(platform) || !nativeRequest(request) || request.headers['content-type'] !== 'application/json')
        return response.writeHead(403).end();
      const data = await readLocalObject(request,response,80);
      if (!data) return;
      if (Object.keys(data).length !== 2 || !Number.isSafeInteger(data.at) || data.at <= 0 || !inputHintResults.has(data.hint))
        return response.writeHead(400).end();
      const entry = snapshot.handoffCheck;
      const active = currentInputNotice();
      if (active?.at !== data.at || entry?.at !== data.at || !entry.hint || entry.hint === data.hint)
        return response.writeHead(409).end();
      // The native window decides which screen actually contains a visible pet.
      // React only to a successful paint. A re-anchor cannot replay the face.
      if (data.hint !== 'pet') active.frownAt = undefined;
      else if ((active.reason === 'elevated-input' || active.reason === 'peer-locked') && !active.reacted && snapshot.petVisible !== false &&
               !snapshot.switching && snapshot.focus === 'local') {
        active.reacted = true;
        active.frownAt = performance.now();
      }
      publish({handoffCheck:{...entry,hint:data.hint}}, {uiOnly:true});
      return response.writeHead(202).end();
    }
    if (request.url === '/native-drag-diagnostic' && request.method === 'POST') {
      if (!nativeRequest(request) || request.headers['content-type'] !== 'application/json')
        return response.writeHead(403).end();
      const data = await readLocalObject(request,response,80);
      if (!data) return;
      if (Object.keys(data).length !== 1 || !dragReasons.has(data.reason)) return response.writeHead(400).end();
      if (snapshot.connection !== 'online') return response.writeHead(409).end();
      clearTimeout(dragTimer);
      publish({dragCheck:{reason:data.reason, at:Date.now()}}, {uiOnly:true});
      dragTimer = setTimeout(() => publish({dragCheck:undefined},{uiOnly:true}), 600_000).unref();
      return response.writeHead(202).end();
    }
    if (request.url === '/native-paste-check' && request.method === 'POST') {
      if (!nativeRequest(request) || request.headers['content-type'] !== 'application/json')
        return response.writeHead(403).end();
      const data = await readLocalObject(request,response,80);
      if (!data) return;
      const count = Object.keys(data).length;
      if (Object.hasOwn(data,'at')) {
        if (count !== 2 || !Number.isSafeInteger(data.at) || !pasteHints.has(data.hint))
          return response.writeHead(400).end();
        // An acknowledgement may arrive after the next paste or after a space switch.
        const notice = liveHint();
        const previous = snapshot.pasteCheck?.hint;
        if (notice?.reason !== 'ready' || notice.at !== data.at || previous === data.hint ||
            previous === 'missed' || (previous && data.hint === 'missed')) return response.writeHead(409).end();
        // A pet can appear after an initial pointer hint. Update the location
        // without resetting the clock or showing a second bubble.
        if (data.hint === 'missed') forgetHint();
        publish({pasteCheck:{...snapshot.pasteCheck,hint:data.hint}});
        return response.writeHead(202).end();
      }
      if (Object.hasOwn(data,'revision')) {
        // A Win32 bubble can move between pointer and pet. A later placement
        // receipt must not restart its duration or overwrite a newer result.
        const {reason,hint,revision}=data;
        if (platform!=='windows' || count!==3 || !resultReasons.has(reason) || !pasteHints.has(hint) ||
            !Number.isSafeInteger(revision) || revision<1) return response.writeHead(400).end();
        if (revision<lastWindowsBubble || snapshot.connection!=='online') return response.writeHead(409).end();
        if (revision===lastWindowsBubble) {
          const prior=snapshot.pasteCheck;
          if (performance.now()>=windowsBubbleUntil || prior?.reason!==reason || prior.hint===hint ||
              prior.hint==='missed' || hint==='missed') return response.writeHead(409).end();
          publish({pasteCheck:{...prior,hint}},{uiOnly:true});
        } else {
          reportPaste(reason,hint);
          lastWindowsBubble=revision;
          windowsBubbleUntil=performance.now()+hintLifetime;
        }
        return response.writeHead(202).end();
      }
      if (!pasteReasons.has(data.reason) || (count !== 1 &&
          !(count === 2 && resultReasons.has(data.reason) && pasteHints.has(data.hint))))
        return response.writeHead(400).end();
      if (!reportPaste(data.reason,data.hint)) return response.writeHead(409).end();
      if (platform === 'mac' && fileNoticeReasons.has(data.reason)) notifyNative({reason:data.reason,at:snapshot.pasteCheck.at});
      return response.writeHead(202).end();
    }
    if (request.url === '/diagnostics' && request.method === 'GET') {
      if (!diagnostics) return response.writeHead(404).end();
      return response.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' }).end(JSON.stringify(withInputDiagnostics(diagnostics.read())));
    }
    if (request.url === '/settings' && request.method === 'GET') {
      if (!preferences) return response.writeHead(404).end();
      if (!localPageRequest(request, 'x-crossscreen-settings') && !nativeRequest(request)) return response.writeHead(403).end();
      return response.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' }).end(JSON.stringify(visibleSettings(preferences.read())));
    }
    if (request.url === '/settings' && request.method === 'POST') {
      const header = request.headers['x-crossscreen-settings'] ? 'x-crossscreen-settings' : undefined;
      return command(request, response, header);
    }
    if (request.method==='POST' && request.url==='/access'){
      return command(request,response,'x-crossscreen-settings');
    }
    if (request.method === 'POST' && request.url === '/group') {
      return command(request,response,'x-crossscreen-group');
    }
    if (request.method === 'POST' && request.url === '/clipboard-history') {
      return command(request, response, 'x-crossscreen-history');
    }
    if (request.method === 'POST' && request.url === '/controller') {
      return command(request, response, 'x-crossscreen-controller');
    }
    if (request.method === 'POST' && request.url === '/layout') {
      return command(request, response, 'x-crossscreen-layout');
    }
    if (request.method === 'POST' && request.url === '/join') {
      return command(request, response, 'x-crossscreen-join');
    }
    if (request.method === 'POST' && ['/trust/revoke','/trust/recover'].includes(request.url)) {
      return command(request, response, 'x-crossscreen-trust');
    }
    if (request.method === 'POST' && request.url === '/pairing') {
      return command(request, response, 'x-crossscreen-pairing');
    }
    if (request.url === '/diagnostics/check' && request.method === 'POST') {
      if (!diagnostics) return response.writeHead(404).end();
      if (!localPageRequest(request, 'x-crossscreen-diagnostics')) {
        return response.writeHead(403).end();
      }
      void diagnostics.check().then((state) => {
        response.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' }).end(JSON.stringify(withInputDiagnostics(state)));
      }).catch(() => { if (!response.destroyed) response.writeHead(500).end(); });
      return;
    }
    if (request.url === '/diagnostics/permission' && request.method === 'POST') {
      if (!localPageRequest(request, 'x-crossscreen-diagnostics') || !openPermission) return response.writeHead(403).end();
      const category = diagnostics?.read().adapter;
      if (!['accessibility', 'input-monitoring'].includes(category)) return response.writeHead(409).end();
      void openPermission(category).then(() => response.writeHead(204).end())
        .catch(() => { if (!response.destroyed) response.writeHead(503).end(); });
      return;
    }
    if (request.method === 'POST' && ['/transfer/cancel', '/transfer/retry', '/reveal-received'].includes(request.url)) {
      return command(request, response, 'x-crossscreen-transfer');
    }
    if (['/native-text-clipboard', '/native-text-clipboard-setting', '/ack-text-clipboard'].includes(request.url)) {
      return clipboardCommand(request, response);
    }
    const imageId = /^\/clipboard-image-body\/([a-f0-9]{32})$/.exec(request.url)?.[1];
    if (imageId || imageCommands.has(request.url)) {
      return clipboardImageCommand(request, response, imageId);
    }
    if (request.method === 'POST' && request.url === '/input-control' && request.headers['x-crossscreen-diagnostics']) {
      return command(request, response, 'x-crossscreen-diagnostics');
    }
    if (request.method === 'POST' && nativeCommands.has(request.url)) {
      return command(request, response);
    }
    if (request.method !== 'GET') return response.writeHead(405, { Allow: 'GET' }).end();
    if (request.url === '/native-clipboard-history-shortcut' || request.url === '/native-clipboard-history-selection') {
      if (!clipboardHistory || !nativeRequest(request)) return response.writeHead(403).end();
      if (request.url.endsWith('-shortcut')) {
        return response.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' })
          .end(preferences?.read().clipboardHistoryShortcut ?? 'V');
      }
      const next = clipboardHistory.consume();
      return response.writeHead(200, { 'Content-Type': 'application/octet-stream' })
        .end(next ? Buffer.concat([Buffer.from(`${next.kind}${next.popup ? ":"+next.popup : ""}\n`), next.content]) : undefined);
    }
    if (request.url === '/native-paste-progress') {
      if (!nativeRequest(request)) return response.writeHead(403).end();
      const lines = pasteProgress().map(t => [t.id,t.bytes,t.total,t.bytesPerSecond,t.fileCount,t.name].join(' ')+'\n');
      return response.writeHead(200,{'Content-Type':'text/plain; charset=utf-8','Cache-Control':'no-store'}).end(lines.join(''));
    }
    if (request.url === '/native-finder-paste') {
      if (!readClipboard || !nativeRequest(request)) return response.writeHead(403).end();
      const { enabled, file, failure } = readClipboard();
      const blocked = Boolean(textClipboard?.read().incoming || readImageClipboard()?.read().incoming);
      return response.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' })
        .end(JSON.stringify({ enabled, id: file?.id ?? failure?.id ?? null, blocked, ...(file?.folder && {folder:true}),
          ...(failure && {failure:failure.reason}) }));
    }
    if (request.url === '/native-relay-state' || request.url === '/native-relay-press') {
      if (!readRelay || !nativeRequest(request)) return response.writeHead(403).end();
      const press = request.url === '/native-relay-press';
      return response.writeHead(200, { 'Content-Type': press ? 'application/json' : 'text/plain; charset=utf-8',
        'Cache-Control':'no-store' }).end(press ? JSON.stringify(readRelay(true)) : readRelay(false));
    }
    if (request.url === '/native-file-clipboard' || request.url === '/native-file-clipboard-text') {
      if (!readClipboard || !nativeRequest(request)) return response.writeHead(403).end();
      const clipboard = readClipboard();
      if (request.url === '/native-file-clipboard-text') {
        const { enabled, file, failure } = clipboard;
        response.setHeader('X-MR-Count', String(file?.count ?? (file ? 1 : 0)));
        const name = file?.count ? `${file.count} 个文件` : file?.name;
        return response.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' })
          .end(`${Number(enabled)}\n${file ? `${file.id}\n${file.size}\n${file.folder?2:0}\n${name}` :
            failure ? `!${failure.reason} ${failure.id}` : ''}`);
      }
      return response.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' }).end(JSON.stringify(clipboard));
    }
    if (request.url === '/native-drag' || request.url === '/native-drag-text') {
      if (!readDrag || !nativeRequest(request)) return response.writeHead(403).end();
      const drag = readDrag();
      if (request.url === '/native-drag-text') {
        const name = drag?.files ? `${drag.files.length} 个文件` : drag?.name;
        const entries = drag?.files?.map((file) => `\n${file.folder ? 'd' : ''}${file.size}\n${file.name}`).join('') ?? '';
        return response.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' })
          .end(drag ? `${drag.id}\n${drag.size}\n${Number(drag.handoff === true) + 2 * Number(drag.folder === true)}\n${name}${entries}` : '');
      }
      return response.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' }).end(JSON.stringify(drag));
    }
    if (servePetFrame(request, response, pet, preferences, currentInputNotice()?.frownAt)) return;
    if (request.url === '/events') {
      if (subscribers.size >= maxClients) return response.writeHead(503).end();
      response.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
      subscribers.add(response);
      response.once('close', () => subscribers.delete(response));
      if (nativeRequest(request)) {
        nativeSubscribers.add(response);
        const pending = liveHint();
        return send(response, pending && !snapshot.pasteCheck.hint ? nativeEvent(pending.reason,pending) : nativeEvent());
      }
      return send(response, `data: ${JSON.stringify(snapshot)}\n\n`);
    }
    if (request.url === '/snapshot') {
      return response.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' }).end(JSON.stringify(snapshot));
    }
    if (['/native-state', '/native-state-v3', '/native-state-v4', '/native-state-v5', '/native-state-v6', '/native-state-v7'].includes(request.url)) {
      if (request.url === '/native-state-v7' && nativeRequest(request)) {
        if (hasPaste()) response.setHeader('X-MR-Paste','1');
        if (readDrag && !readDrag()) response.setHeader('X-MR-No-Drag','1');
        // One poll only. Never consume a history command or put clipboard contents in headers.
        if (request.headers['x-mr-check-clipboard'] === '1' && clipboardHistory?.hasSelection?.() === false) {
          const files = readClipboard?.();
          const text = textClipboard?.read();
          const image = readImageClipboard()?.read();
          if (files && !files.file && !files.failure && text && !text.incoming && image && !image.incoming &&
              [files, text, image].every(item => typeof item.enabled === 'boolean')) {
            response.setHeader('X-MR-Idle-Clipboard', [files, text, image].map(item => Number(item.enabled)).join(''));
          }
        }
      }
      const { connection, focus, switching, typing, locked, paused, peerPaused, transfer } = snapshot;
      const base = `${connection} ${focus ?? 'none'} ${Number(switching)} ${Number(typing)} ${Number(locked)}`;
      const pause = `${Number(paused)} ${Number(peerPaused)}`;
      const nativeEdge = snapshot.layout ? (snapshot.layout.phase === 'ready' ? snapshot.edge : 'blocked') : 'legacy';
      const notice = transfer?.state === 'completed' ? (transfer.direction === 'incoming' ? 'received' : 'delivered')
        : ['failed', 'interrupted'].includes(transfer?.state) && transfer.reason !== 'cancelled' ? 'failed'
        : ['preparing', 'waiting', 'sending', 'receiving', 'placing'].includes(transfer?.state) ? 'pending' : 'none';
      const active = currentInputNotice();
      const input = active?.reason ?? 'none';
      const version = request.url === '/native-state-v7' ? `v7 ${base} ${pause} ${nativeEdge} ${notice} ${input} ${active?.at ?? 0}`
        : request.url === '/native-state-v6' ? `v6 ${base} ${pause} ${nativeEdge} ${notice} ${input}`
        : request.url === '/native-state-v5' ? `v5 ${base} ${pause} ${nativeEdge} ${notice}`
        : request.url === '/native-state-v4' ? `v4 ${base} ${pause} ${nativeEdge}`
        : request.url === '/native-state-v3' ? `v3 ${base} ${pause}` : `v2 ${base}`;
      return response.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' })
        .end(`${version}\n`);
    }
    const file = Object.hasOwn(routes, request.url) && routes[request.url];
    if (!file) return response.writeHead(404).end();
    const [name, type] = file;
    if (!pageReads.has(name)) {
      pageReads.set(name, readFile(new URL(`./ui/${name}`, import.meta.url)).finally(() => pageReads.delete(name)));
    }
    const body = await pageReads.get(name);
    return response.writeHead(200, { 'Content-Type': type }).end(body);
  }
  const server = http.createServer((request,response) => {
    void handle(request,response).catch(() => {
      if (response.headersSent) response.destroy();
      else if (!response.destroyed) response.writeHead(503).end();
    });
  });
  server.listen(port, localAddress);
  await once(server, 'listening');
  const heartbeat = setInterval(() => {
    for (const response of subscribers) send(response, ': keepalive\n\n');
  }, 15000).unref();

  function stopped() {
    clearTimeout(quietTimer);
    publish({ endpoints: undefined, connection: 'stopped', focus: null, switching: false, typing: false, locked: false, paused: false, peerPaused: false });
  }

  return {
    url: `http://${localAddress}:${server.address().port}/`,
    stopped,
    publishRecovery(recovery) {
      // A slow peer reply must not resurrect a key already released locally.
      const sampled = snapshot.recovery?.local==='pending' && ['held','clear'].includes(recovery.local);
      publish({recovery, ...(sampled && {inputHeld:recovery.local==='held'})});
    },
    publishEndpoints(endpoints) {
      if (snapshot.endpoints?.local !== endpoints?.local || snapshot.endpoints?.peer !== endpoints?.peer) publish({ endpoints });
    },
    publishTransfer(transfer) {
      if (!transfer) { running.clear(); samples.clear(); }
      else if (transfer.id) {
        transfer=withRate(transfer);
        const previous = running.get(transfer.id);
        if (transfer.edgeDrag && transfer.state==='completed' && previous?.edgeDrag) receipt=transfer.id;
        if (previous?.name && !transfer.name) transfer = {...transfer,name:previous.name};
        if (finalTransferStates.has(transfer.state)) running.delete(transfer.id);
        else running.set(transfer.id,transfer);
      }
      if (transfer?.id && finalTransferStates.has(transfer.state)) {
        const { id, direction, state, fileCount, canReveal } = transfer;
        transferHistory = [{ id, name:transfer.name, direction, state, fileCount, canReveal, peerName: transfer.peerName ?? snapshot.trust?.peerName },
          ...(transferHistory ?? []).filter((entry) => entry.id !== id)].slice(0, maxTransferHistory);
      }
      const activeTransfers = running.size ? [...running.values()] : undefined;
      publish({ transfer:activeTransfers?.find(t=>t.direction==='incoming') ?? activeTransfers?.[0] ?? transfer,
        activeTransfers, transferHistory });
    },
    publishGroup(group) {
      if (!group) { publish({group:null}); return; }
      const local=group.self===group.owner;
      publish({group, connection:group.paused?'disconnected':'online', focus:group.focus===group.self?'local':'peer',
        edge:group.edge,layout:{phase:'ready',edge:group.edge,offset:0},
        controller:{owner:local?'local':'peer',active:!group.paused,canHandoff:false,phase:group.waiting?'waiting':'idle'}});
    },
    publishGroupError(groupError) { publish({groupError}); },
    publishGroupCodeUsed() { publish({groupCodeUsed:Date.now()}); },
    publishScreens(screens) { publish({ screens }); },
    publishClipboardMode(clipboardMode) { publish({ clipboardMode }); },
    publishClipboardHistory(clipboardHistory) { publish({ clipboardHistory }); },
    publishController(controller) { publish({ controller }); },
    publishAdapter(result) {
      const previous = diagnostics?.adapter?.();
      diagnostics?.record('adapter',result);
      if (previous !== diagnostics?.adapter?.()) publish({}, {uiOnly:true});
    },
    publishPairing(pairing) { publish({ pairing }); },
    publishLayout({ edge, phase, reason, offset = 0 }) { publish({ edge, layout: { phase, reason, offset } }); },
    publishTrust(trust) {
      if (trust.phase === 'revoked' || trust.phase === 'unavailable') {
        clearTimeout(quietTimer);
        publish({ trust, endpoints: undefined, connection: 'stopped', focus: null, switching: false, typing: false, locked: false, paused: false, peerPaused: false });
      } else publish({ trust });
    },
    publishAttachment(reason, revision) {
      if (reason === 'dismiss') {
        forgetHint();
        notifyNative();
        return;
      }
      const showsHint = resultReasons.has(reason) || reason === 'preparing';
      if (showsHint ? !Number.isSafeInteger(revision) || revision < 0 : revision !== undefined) return;
      if (!reportPaste(reason)) return;
      if (showsHint) beginNotice(reason,revision);
      else notifyNative();
    },
    publishJoin(phase, reason = null) {
      const state = snapshot.connection === 'starting' && phase !== 'connected' ? { connection: 'waiting' } : {};
      publish({ ...state, join: { phase, reason } });
    },
    recordPointerLink(message) {
      if (message?.type !== 'pointer:link') return;
      const {transport,reason,rttMs,jitterMs,fallbacks} = message;
      if (transport === 'off' || reason === 'group' || snapshot.connection !== 'online' || snapshot.group) {
        pointerLink = undefined;
        return;
      }
      if (!linkCounter(fallbacks) || !(transport === 'udp' && reason === 'ready' ||
          transport === 'probing' && reason === 'probing' || transport === 'tcp' && tcpPointerReasons.has(reason))) return;
      pointerLink = {transport,reason,fallbacks};
      const last = message.lastFallback;
      if (transport !== 'probing' && fallbacks > 0 && fallbackCauses.has(last?.reason) &&
          Number.isSafeInteger(last.at) && last.at > 0 && last.at <= 8640000000000000)
        pointerLink.lastFallback = {at:last.at, reason:last.reason};
      if (transport === 'udp') {
        if (linkCounter(rttMs)) pointerLink.rttMs = rttMs;
        if (linkCounter(jitterMs)) pointerLink.jitterMs = jitterMs;
      }
      linkAt = Date.now();
    },
    recordMotion({source,values}) {
      if (process.env.MOUSEROAM_MOTION_STATS !== '1' || snapshot.connection !== 'online' ||
          source !== (platform==='mac' ? 'mac' : 'win') || !Array.isArray(values) || values.length !== 6 ||
          !values.every(value => Number.isSafeInteger(value) && value >= 0 && value < 1e10)) return;
      lastMotion = {source,values,at:Date.now()};
    },
    observe(line) {
      if (snapshot.trust?.phase === 'revoked' || snapshot.trust?.phase === 'unavailable') return;
      const locator = locatorLine.exec(line);
      if (locator) {
        const [, source, result] = locator;
        if (source === 'startup' && !['init','asset','window'].includes(result)) return;
        // These are local playback receipts. They need no pet focus update
        // or native notification, including when the animation ends.
        publish({cursorLocator:{source,result,at:Date.now()}}, {uiOnly:true});
        return;
      }
      const elevated = platform === 'windows' && elevatedEdgeLine.exec(line);
      const display = /^\[display-check\] (requested|lit|unconfirmed|failed)$/.exec(line);
      if (display) {
        if (snapshot.connection === 'online') publish({displayCheck:{at:Date.now(),reason:display[1]}},{uiOnly:true});
        return;
      }
      const check = elevated || handoffCheckLine.exec(line) || handoffRefusalLine.exec(line);
      if (line==='[input-state] clear') { publish({inputHeld:false}); return; }
      if (check) {
        const reason = check[1], entry = {reason,at:Math.max(Date.now(),lastCheckAt)};
        if (reason === 'local-state-repaired' || reason === 'local-button-repaired' || reason === 'input-resumed') {
          if (reason === 'input-resumed') inputNotice = undefined;
          // Only the adapter's explicit clear can prove that ALL keys are up.
          publish({handoffRecovery:entry}, {uiOnly:true});
          return;
        }
        // Two diagnostics can be parsed from the same stderr chunk. Never
        // attach a delayed paint result to another cause in the same ms.
        entry.at = lastCheckAt = Math.max(entry.at,lastCheckAt + 1);
        const notice = elevated ? 'elevated-input' : reason;
        if (elevated) entry.elevated = true;
        if (displayDenials.has(notice) && canNotifyInput()) {
          entry.hint = 'unconfirmed';
          const reacted = currentInputNotice()?.reason === notice && inputNotice.reacted;
          inputNotice = {reason:notice,at:entry.at,until:performance.now()+3500,reacted};
        } else if (platform === 'windows' && inputNoticeReasons.has(notice) && canNotifyInput()) {
          const now = performance.now();
          // The adapter already coalesces repeated pushes. Each new blocked
          // attempt refreshes the same bubble, even after a generic error.
          if (notice === 'elevated-input' || (now >= nextGenericNotice && currentInputNotice()?.reason !== 'elevated-input')) {
            entry.hint = 'unconfirmed';
            // Repeated pushes refresh one visible bubble, not the expression.
            const reacted = currentInputNotice()?.reacted === true;
            inputNotice = {reason:notice,at:entry.at,until:now + 3500,reacted};
            if (notice !== 'elevated-input') nextGenericNotice = now + 12000;
          }
        } else if (platform === 'windows' && notice === 'elevated-input' && snapshot.connection === 'online' &&
            !snapshot.paused && !snapshot.peerPaused) {
          entry.hint = 'busy';
        }
        const held = ['edge-key-held','edge-button-held','local-input-held'].includes(reason);
        if (snapshot.handoffCheck) {
          pastHandoffs.unshift(snapshot.handoffCheck);
          if (pastHandoffs.length > 9) pastHandoffs.pop();
        }
        publish({handoffCheck:entry, ...(held && {inputHeld:true})},{uiOnly:!displayDenials.has(notice)});
        return;
      }
      const handoff = /^\[native-handoff\] (landed|first-motion|source-left|returned) (\d{1,8})$/.exec(line);
      if (handoff) {
        const [, event, elapsed] = handoff;
        const previous = snapshot.handoff;
        if (event === 'landed') publish({ handoff: { landedAt: Date.now() } });
        else if (previous) {
          const details = event === 'first-motion' ? { firstMotionMs: Number(elapsed) } : { endedBy: event, endedAfterMs: Number(elapsed) };
          publish({ handoff: { ...previous, ...details } });
        }
        return;
      }
      if (line === typingLine && snapshot.connection === 'online' && snapshot.focus === 'local') {
        if (!snapshot.typing) publish({ typing: true });
        clearTimeout(quietTimer);
        quietTimer = setTimeout(() => publish({ typing: false }), 800).unref();
        return;
      }
      const focus = focusLine.exec(line);
      if (!focus) return;
      const [, state, locked, paused, peerPaused] = focus;
      if ((state==='remote' || state==='receiving') && nativeFocus!==state)crossings++;
      nativeFocus=state;
      if (state === 'offline' || state === 'remote') clearTimeout(quietTimer);
      if (state === 'offline') {
        const connectedBefore = ['online', 'disconnected'].includes(snapshot.connection);
        publish({ connection: connectedBefore ? 'disconnected' : 'waiting', focus: 'local', switching: false,
          typing: false, locked: false, paused: paused === 'true', peerPaused: false });
        return;
      }
      publish({ connection: 'online', focus: state === 'remote' ? 'peer' : 'local',
        switching: state === 'offering' || state === 'accepting', typing: state !== 'remote' && snapshot.typing,
        locked: locked === 'true', paused: paused === 'true', peerPaused: peerPaused === 'true' });
    },
    petInput(line) { pet.input(line); },
    petActivity(tookOver = false) {
      // Concurrent local mice keep claiming focus even when no key or
      // gaze changes. Do not park a frame across those activity samples.
      pet.activity();
      if (petFocus.activity(tookOver)) updatePet();
    },
    peerPetActivity() {
      if (!snapshot.switching) pet.activity();
      if (!snapshot.switching && petFocus.peer()) updatePet();
    },
    resetPetFocus() { petFocus.reset(); updatePet(); },
    close() {
      petFocus.reset();
      pet.close();
      clearTimeout(dragTimer);
      forgetHint();
      clearTimeout(pasteTimer);
      clearInterval(heartbeat);
      stopped();
      for (const response of subscribers) response.end();
      server.close();
      server.closeAllConnections();
    },
  };
}
