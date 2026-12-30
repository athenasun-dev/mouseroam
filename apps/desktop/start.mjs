// SPDX-License-Identifier: MPL-2.0
import { deviceShortcuts } from './device-shortcuts.mjs';
import { notePointerMotion } from './file-channel.mjs';
import { desktopGroup } from './desktop-group.mjs';
import { createInputRecovery } from './input-recovery.mjs';
import { spawn, execFileSync as readHardware } from 'node:child_process';
import { once } from 'node:events';
import { isAbsolute, join, resolve } from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { homedir } from 'node:os';
import { openStatusServer } from './status-server.mjs';
import { createFileJobs } from './file-jobs.mjs';
import { createFileRelay } from './file-relay.mjs';
import { createAttachmentCache } from './attachment-cache.mjs';
import { createTextClipboard } from './clipboard-text.mjs';
import { createImageClipboard } from './clipboard-image.mjs';
import { createDiagnostics } from './diagnostics.mjs';
import { inputPolicy, openPreferences, preferencesPath } from './preferences.mjs';
import { createLayout, isEdge, isOffset, layoutProfileId } from './layout.mjs';
import { createController } from './controller.mjs';
import { createClipboardHistory } from './clipboard-history.mjs';
import { defaultBinding, historyCommand } from './ui/history-shortcut.mjs';
import { displayInfo, nativeScreenSpans, screenSeams, validScreens } from './ui/layout-geometry.mjs';
import { announceHost, discoveryFingerprint, isLocalIPv4, isServicePort, locateHost } from './discovery.mjs';
import { existsSync, lstatSync, readFileSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import { createPairing, deviceName, invalidPairGuard, saveManagedPair } from './pairing.mjs';

const [role, pair, address, port, adapter, ...adapterArgs] = process.argv.slice(2);
if (!['host', 'guest'].includes(role) || !pair || !address || !port || !adapter
    || (role === 'host' && address === 'auto')) {
  console.error('Usage: node start.mjs host|guest PAIR_JSON|- IPV4 PORT NATIVE_ADAPTER [ARGS] (guest can use auto)');
  process.exit(2);
}

const relay = fileURLToPath(new URL('../../prototypes/dual-device-native/relay/peer.mjs', import.meta.url));
const suffix = process.platform === 'win32' ? '.exe' : '';
const brandedSession = 'MouseRoamSession' + suffix;
const binary = existsSync(new URL(`./target/debug/${brandedSession}`, import.meta.url))
  ? brandedSession : 'crossscreen-session' + suffix;
const session = process.env.CROSSSCREEN_SESSION_BIN || fileURLToPath(new URL(`./target/debug/${binary}`, import.meta.url));
const platform = { darwin: 'mac', win32: 'windows' }[process.platform] ?? 'desktop';
const edge = isEdge(adapterArgs[0]) ? adapterArgs[0] : null;
const auto = role === 'guest' && address === 'auto';
const initialPort = Number(port);
const settingsFile = process.env.CROSSSCREEN_SETTINGS_FILE || preferencesPath();
const attachmentCache = createAttachmentCache(settingsFile);
void attachmentCache.prune();
setInterval(()=>void attachmentCache.prune(),60*60*1000).unref();
const managed = pair === '-';
let loginOnly = managed && process.env.CROSSSCREEN_LOGIN_ITEM === '1';
const pairPath = managed ? `${settingsFile}.pair-${role}.json` : resolve(pair);
let status;
const configuredDirectory = process.env.CROSSSCREEN_RECEIVE_DIR;
if (configuredDirectory && !isAbsolute(configuredDirectory)) {
  console.error('[desktop] 收件目录需要绝对路径');
  process.exit(2);
}
let child;
let group;
let jobs;
function dualJobs() { return jobs; }
const receivedLocations = new Map();
let imageClipboard;
let stopping = false;
let replacing = false;
let relayOnline = false, peerDesk;
let discoveryAbort;
let rediscoveryTimer;
let relayEndpoint;
let beacon;
const downloads = join(homedir(), 'Downloads');
let keyboardForm;
const defaultSharing=process.env.CROSSSCREEN_SPACE_DEFAULT!=='0';
let peerOnline=false;
function reportConnection(value){
  peerOnline=Boolean(value);
  if(process.connected)process.send({type:'desktop:connected',value},()=>{});
}
const preferences = await openPreferences({
  path: settingsFile, platform,
  activeShortcuts:()=>shortcuts.read().keys,
  defaults: { receiveDirectory: configuredDirectory === undefined && existsSync(downloads) ? downloads : configuredDirectory || null,
    textClipboard: defaultSharing, imageClipboard: defaultSharing, fileClipboard: defaultSharing && process.env.CROSSSCREEN_FILE_CLIPBOARD !== '0',
    petSkin: 'black', petReducedMotion: false, petScale: 100, cursorLocator: true,
    clipboardHistoryCapacity: 10, historyBinding: defaultBinding(platform),
    ...Object.fromEntries(['text', 'image', 'file'].flatMap((kind) => ['Send', 'Receive', 'History']
      .map((mode) => [`${kind}Clipboard${mode}`, true]))) },
  apply(key, value) {
    if (key==='deviceShortcuts' || key==='historyBinding') shortcuts.update();
    if (key==='deskName') {
      if(group?.active())group.geometry();
      else {sendDisplays();refreshDesk();}
    }
    if (['edgePolicy','convertEditing','blockFullscreen','excludedApps'].includes(key)) applyInputPolicy();
    if (key === 'cursorLocator' || key === 'petVisible' || key === 'petSkin') applyCursorLocator();
    if (key === 'macLockBinding') applyLockControl();
    if (group?.active() && (key.includes('Clipboard') || key==='clipboardHistoryCapacity' || key==='receiveDirectory')) group.settings();
    if (/^(?:text|image|file)Clipboard$/.test(key)) {
      announcedClipboardFilters();
      clipboardHistory.refresh();
    }
    if (key === 'textClipboard') textClipboard.setting(value);
    else if (key === 'imageClipboard') imageClipboard?.setting(value);
    else if (key === 'fileClipboard') jobs?.setClipboard(value);
    else if (key === 'clipboardHistoryCapacity') clipboardHistory.setCapacity(value);
    else if (key === 'historyBinding') sendAdapter(historyCommand(value,keyboardForm));
    else if (/Clipboard(?:Send|Receive|History)$/.test(key)) {
      if (key==='fileClipboardSend' || key==='fileClipboardReceive') jobs?.refreshClipboardAccess();
      announcedClipboardFilters();
      clipboardHistory.refresh();
    } else if (key === 'receiveDirectory') {
      diagnostics.setDirectory(value);
      jobs?.setReceiveDirectory(value);
    }
  },
});
const initial = preferences.read();
const layout = edge ? createLayout({ role, initialEdge: edge, savedHostEdge: initial.hostPlacement?.edge ?? initial.hostEdge,
  savedOffset: initial.hostPlacement?.offset,
  async store(edge, offset) {
    if (!managed) return preferences.set('hostEdge', edge);
    const id = currentProfile();
    if (!id) return preferences.set('hostPlacement', {edge,offset});
    const others = (preferences.read().layoutProfiles ?? []).filter(p => p.id !== id);
    await preferences.set('layoutProfiles', [{id,edge,offset}, ...others.slice(0,31)]);
    restoredProfile = id;
  },
  native(line) {
    if (line === 'layout-block') { jobs?.resetDragPreview(); effectiveEdge = undefined; }
    if (line.startsWith('layout-edge ')) lastScreenCommand = undefined;
    if (child?.connected) child.send({ type: 'layout:local', line }, () => {});
  },
  send(command, id, fields) {
    if (child?.connected) child.send({ type: 'file:send', line: `file ${JSON.stringify({ command, id, ...fields })}` }, () => {});
  },
  publish(state) {
    status?.publishLayout(state);
    if (state.phase === 'ready') { effectiveEdge = state.edge; effectiveOffset = state.offset; restoreProfile(); synchronizeInputGeometry(); }
  },
}) : null;
const diagnostics = createDiagnostics({ role, address: auto ? null : address, receiveDirectory: initial.receiveDirectory,
  isConnected:()=>peerOnline,
  async discoverPeer(signal) {
    if (trustPhase!=='trusted' || !fingerprint || stopping) return 'unavailable';
    if (peerOnline) return 'connected';
    if (role==='host') return beacon ? 'advertising' : 'unavailable';
    return (await locateHost({fingerprint,signal})) ? 'found' : 'not-found';
  },
});
let credentials, lockedPair=false, pairRecovery, confirmingRecovery=false;
import { decodePair, inheritPairStore, pairOptions, servePairs } from './pair-store.mjs';
inheritPairStore();
import { createHash as pairHash, createPrivateKey, X509Certificate } from 'node:crypto';
const trustKey = pair => pair?.groupMember ? pairHash('sha256').update(pair.token).digest('hex') : discoveryFingerprint(pair.cert);
// Only an absent managed record may start fresh pairing. An unreadable or
// incomplete record must survive restart, even if its JSON is syntactically valid.
let fingerprint = null;
try {
  const record = managed ? lstatSync(pairPath, {throwIfNoEntry:false}) : undefined;
  if (!managed || record) {
    if (managed && !record.isFile()) throw Error('Invalid pairing file');
    const bytes = readFileSync(pairPath);
    const saved = await decodePair(bytes.toString('utf8'), {quiet:loginOnly}).catch(error => {
      if (error.code === 'pair-invalid' && managed && record.nlink === 1 && preferences.canPersist() &&
          process.env.CROSSSCREEN_PROTECT_PAIR === '1' && isServicePort(initialPort)) {
        pairRecovery = invalidPairGuard(pairPath, record, bytes);
      }
      throw error;
    });
    const id = typeof saved?.cert === 'string' && discoveryFingerprint(saved.cert);
    if (!id || typeof saved.token !== 'string' || !/^[a-f0-9]{64}$/.test(saved.token)
        || (role === 'host' && (typeof saved.key !== 'string'
            || !new X509Certificate(saved.cert).checkPrivateKey(createPrivateKey(saved.key))))) {
      throw Error('Invalid pairing record');
    }
    credentials = saved;
    fingerprint = id;
  }
} catch {
  lockedPair = true;
  diagnostics.record('pairing','invalid');
}
if (auto && !fingerprint && !managed) diagnostics.record('pairing', 'invalid');
const fileRelay = createFileRelay(attachmentCache, () => !stopping && !replacing && trustPhase === 'trusted');
setInterval(fileRelay.sweep, 1000).unref();
let trustPhase = fingerprint ? await preferences.trust(trustKey(credentials)) : lockedPair ? "unavailable" : null;
const trustState = (remote) => ({
  phase: credentials?.pending && !relayOnline && trustPhase === 'trusted' ? null : trustPhase, remote,
  ...(lockedPair && pairRecovery && !loginOnly && { recoverable:true }),
  ...(managed && trustPhase === 'trusted' && (!credentials?.pending || relayOnline) && {
    peerName: deviceName(credentials?.peerName),
  }),
});
const controller = managed ? createController({
  role,
  pet: {
    allowed: () => trustedDual() && peerDesk !== undefined && sameDesk() && dualAllowed('control'),
    peer: () => status?.peerPetActivity(),
  },
  isBusy: () => jobs?.transferring() === true,
  readOwner() {
    const saved = preferences.read().controller;
    return saved?.fingerprint === fingerprint ? saved.owner : 'host';
  },
  readFree() {
    const saved=preferences.read().controller;
    return saved?.fingerprint!==fingerprint || saved.free!==false;
  },
  persistOwner(owner,free) { return preferences.set('controller', { fingerprint, owner, free }); },
  send(frame) {
    if (child?.connected) child.send({ type: 'file:send', line: `file ${JSON.stringify(frame)}` }, () => {});
  },
  publish(state) {
    status?.publishController(state);
    if(child?.connected && !group?.active())shortcuts.update();
    clipboardHistory.setSession(relayOnline, state.owner);
    if (state.phase === 'handing-off') jobs?.resetDragPreview();
    if (child?.connected) child.send({ type: 'input:local',
      line: `primary-control ${state.active ? (state.free?'free':state.owner) : 'none'}` }, () => {});
  },
}) : null;
function requireLayoutAccess() {
  if (!controller) return;
  const value = controller.state();
  if (!value.active || (!value.free && value.owner !== 'local') || group?.active()) throw connectionError('controller-unavailable');
}
const editableLayout = layout && {
  request(value, offset) { requireLayoutAccess(); return layout.request(value, offset); },
};
let peerClipboardFilters = {};
const defaultPeer=role==='host'?'first':'hub';
function permissions(id=defaultPeer){
  const saved=preferences.read().peerAccess;
  const mask=credentials && saved?.binding===trustKey(credentials)?saved.rules[id]??7:7;
  return {control:!!(mask&1),text:!!(mask&2),files:!!(mask&4)};
}
permissions.blockedControl=()=>{
  const saved=preferences.read().peerAccess;
  return saved?.binding===trustKey(credentials)?Object.keys(saved.rules).filter(id=>!permissions(id).control):[];
};
const dualAllowed=kind=>permissions()[kind] && peerClipboardFilters.access?.[kind]!==false;
const shortcuts=deviceShortcuts({
  preferences, send:sendAdapter,
  binding:()=>managed && trustPhase==='trusted' && credentials && !credentials.pending ? trustKey(credentials):null,
  member:id=>group?.active()?group.hasMember(id):id===defaultPeer,
  enabled:id=>{
    if(group?.active())return group.canJump(id);
    const state=controller?.state();
    return trustedDual() && state?.active && (state.free || state.owner==='local') && dualAllowed('control') && sameDesk();
  },
  jump:id=>{
    if(group?.active())void group.request({action:'jump',to:id}).catch(()=>{});
    else if(trustedDual())sendAdapter('jump-local');
  }
});
function refreshAccess(){
  shortcuts.update();
  if(group?.active())return group.settings();
  if(child?.connected)child.send({type:'access:control',enabled:dualAllowed('control')},()=>{});
  if(!dualAllowed('control')) status?.resetPetFocus();
  jobs?.refreshClipboardAccess();
  if(!dualAllowed('files')){jobs?.resetDragPreview();jobs?.clearIncomingClipboard();}
  if(!dualAllowed('text')){
    textClipboard.clearIncoming();textClipboard.revokeOutgoing();
    imageClipboard?.clearIncoming();imageClipboard?.revokeOutgoing();
  }
  clipboardHistory.refresh();
}
let accessWriting=false;
async function access({id,rule}={}){
  if(!managed || trustPhase!=='trusted' || !credentials || credentials.pending
     || (group?.active()?!group.hasMember(id):id!==defaultPeer))throw connectionError('offline');
  if(rule===undefined)return permissions(id);
  if(!Number.isInteger(rule)||rule<0||rule>7)throw connectionError('invalid-setting');
  if(accessWriting || group?.isolated())throw connectionError('busy');
  accessWriting=true;
  try{
    const saved=preferences.read().peerAccess;
    const binding=trustKey(credentials);
    const rules=saved?.binding===binding?{...saved.rules}:{};
    if(rule===7)delete rules[id];else rules[id]=rule;
    if(group?.active())for(const old of Object.keys(rules))if(!group.hasMember(old))delete rules[old];
    await preferences.set('peerAccess',{binding,rules});
    refreshAccess();
    if(!group?.active())announcedClipboardFilters();
    return permissions(id);
  }finally{accessWriting=false;}
}
let clipboardMode = 'shared';
function changeClipboardMode(mode) {
  if (!['shared', 'private-once', 'paused'].includes(mode)) throw connectionError('invalid-setting');
  clipboardMode = mode;
  if (mode === 'paused') {
    textClipboard.clearIncoming();
    textClipboard.revokeOutgoing();
    imageClipboard?.clearIncoming();
    imageClipboard?.revokeOutgoing();
    jobs?.refreshClipboardAccess();
  }
  if (group?.active()) group.settings();
  announcedClipboardFilters();
  clipboardHistory.refresh();
  status?.publishClipboardMode(mode);
  return { mode };
}
function suppressCopy() {
  if (clipboardMode === 'shared') return false;
  if (clipboardMode === 'private-once') changeClipboardMode('shared');
  return true;
}
function sameDesk() {
  return group?.active() || (preferences.read().deskName??'')===(peerDesk??'');
}
function refreshDesk(){
  status?.resetPetFocus();
  jobs?.refreshClipboardAccess();
  shortcuts.update();
  synchronizeInputGeometry();
  announcedClipboardFilters();
  clipboardHistory.refresh();
}
function clipboardFilters(kind) {
  const values = preferences.read();
  return Object.fromEntries(['send', 'receive', 'history'].map((key) => [
    key, (group?.active() || dualAllowed(kind==='file'?'files':'text')) && sameDesk() && values[`${kind}Clipboard${key[0].toUpperCase()}${key.slice(1)}`] !== false
      && (clipboardMode !== 'paused' || key === 'history') && values[`${kind}Clipboard`] === true,
  ]));
}

let sourcePlatform;
function applyInputPolicy(source=sourcePlatform) {
  sourcePlatform=['mac','windows'].includes(source) ? source : undefined;
  if(child?.connected)child.send({type:'group:native',line:inputPolicy(preferences.read(),platform,sourcePlatform)},()=>{});
}

function sendAdapter(line) {
  if (child?.connected) child.send({ type: 'input:local', line }, () => {});
}

// Local opt-in belongs to this workspace and pairing. The transport still
// authorizes each sender and enforces its control permission independently.
function lockBinding() {
  return platform === 'mac' && managed && !stopping && !replacing && trustPhase === 'trusted'
    && credentials && !credentials.pending ? trustKey(credentials) : null;
}
function lockControlState() {
  const binding = lockBinding();
  return { available: !!binding, enabled: !!binding && preferences.read().macLockBinding === binding };
}
function applyLockControl() {
  if (platform === 'mac') sendAdapter('mac-lock-control ' + Number(lockControlState().enabled));
}
async function setLockControl(enabled) {
  const binding = lockBinding();
  if (enabled && (!binding || await preferences.trust(binding) !== 'trusted' || binding !== lockBinding()))
    throw connectionError('trust-restricted');
  return preferences.set('macLockBinding', enabled ? binding : null);
}

function applyCursorLocator() {
  const { cursorLocator, petVisible, petSkin } = preferences.read();
  if (cursorLocator === false) return sendAdapter('cursor-locator 0');
  // Only the local preference counts. Focus changes hide the pet temporarily.
  const style = petVisible === false ? 'ring' : petSkin;
  sendAdapter(style === 'black' ? 'cursor-locator 1' : 'cursor-locator 1 ' + style);
}

function trustedDual() {
  return child?.connected && relayOnline && !group?.active() && trustPhase==='trusted'
    && !credentials?.pending && !stopping && !replacing;
}
const recovery = createInputRecovery({
  connected: () => child?.connected && !stopping && !replacing && trustPhase==='trusted',
  partner: () => group?.active() ? group.recoveryPartner() : trustedDual() ? child : null,
  native: sendAdapter,
  resetPreview: () => (group?.active() ? group.jobs() : jobs)?.resetDragPreview(),
  publish: state => status?.publishRecovery(state),
  send(peer,frame) {
    if (trustPhase!=='trusted' || stopping || replacing) return;
    if (group?.active()) group.sendRecovery(peer,frame);
    else if (trustedDual() && peer===child)
      child.send({type:'file:send',line:'file '+JSON.stringify(frame)},()=>{});
  }
});

function sendDesktopFrame(frame) {
  if (child?.connected) child.send({ type: 'file:send', line: `file ${JSON.stringify(frame)}` }, () => {});
}

function announcedClipboardFilters() {
  if (!relayOnline) return;
  sendDesktopFrame({ command: 'clipboard-history-filters', richText: true, access:permissions(),
    receive: Object.fromEntries(['text', 'image', 'file'].map((kind) => [kind, clipboardFilters(kind).receive])) });
}

function clipboardOptions(kind) {
  return {
    allowSend: () => clipboardFilters(kind).send && peerClipboardFilters[kind] !== false,
    allowReceive: () => clipboardFilters(kind).receive,
    onCopy: (item) => clipboardHistory.remember(kind, 'local', item),
    onHistory: (item) => clipboardHistory.receiveMedia(kind, item),
    onReceive: (item) => {
      clipboardHistory.remember(kind, 'peer', item);
      jobs?.clearIncomingClipboard();
    },
  };
}

const clipboardHistory = createClipboardHistory({
  filters: clipboardFilters,
  groupFile:()=>group?.active()?group:null,
  savedFiles: () => preferences.read().clipboardFileRefs,
  saveFiles: (value) => preferences.set('clipboardFileRefs', value),
  saveCapacity: (value) => { void preferences.set('clipboardHistoryCapacity', value).catch(() => {}); },
  shareMedia: (kind, id, body) => (kind === 'text' ? textClipboard : imageClipboard)?.copy(body, id),
  send: sendDesktopFrame,
  publish: (history) => status?.publishClipboardHistory(history),
  shareFile: (paths) => jobs?.copyClipboardBatch(paths, true),
  activateRemoteFile: (id) => jobs?.clipboardState().file?.id === id,
});
clipboardHistory.setCapacity(initial.clipboardHistoryCapacity);
const availabilityPoll = setInterval(() => void clipboardHistory.refreshAvailability(), 2200).unref();

let peerWithdrewTrust = false;
const textClipboard = createTextClipboard({
  enabled: initial.textClipboard,
  supportsRich: () => peerClipboardFilters.richText === true,
  ...clipboardOptions('text'),
  send(line) { if (child?.connected) child.send({ type: 'clipboard:send', line }, () => {}); },
  onIncoming() { imageClipboard?.clearIncoming(); },
});
function createEndpoints(address) {
  if (credentials) {
    const current = preferences.read();
    imageClipboard = createImageClipboard({ role, address, pair: credentials, enabled: current.imageClipboard,
      send(line) { if (child?.connected) child.send({ type: 'file:send', line }, () => {}); },
      onIncoming() { textClipboard.clearIncoming(); },
      ...clipboardOptions('image'),
    });
    jobs = createFileJobs({ allowFiles:()=>dualAllowed('files'), role, address, receiveDirectory: current.receiveDirectory, pair: credentials,
      clipboardEnabled: current.fileClipboard,
      allowClipboardSend: () => clipboardFilters('file').send && peerClipboardFilters.file !== false,
      allowClipboardReceive: () => clipboardFilters('file').receive,
      onCopyFailure() { textClipboard.clearIncoming(); imageClipboard?.clearIncoming(); },
      onClipboard(direction, item) {
        if (direction === 'peer') { textClipboard.clearIncoming(); imageClipboard?.clearIncoming(); }
        clipboardHistory.remember('file', direction, item);
      },
      sendFrame(line) { if (child?.connected) child.send({ type: 'file:send', line }, () => {}); },
      nativeControl(line) { if (child?.connected) child.send({ type: 'drag:local', line }, () => {}); },
      publish(transfer, directory) {
        if (directory && transfer.state === 'completed') {
          receivedLocations.set(transfer.id, directory);
          if (receivedLocations.size > 100) receivedLocations.delete(receivedLocations.keys().next().value);
        }
        status?.publishTransfer({ ...transfer, canReveal: Boolean(directory && platform !== 'desktop') });
        if (controller) queueMicrotask(controller.workChanged);
      },
    });
  }
}

function connectionError(reason) {
  return Object.assign(new Error('Connection setup failed'), { reason });
}

function disconnectRevoked(notify) {
  // Member-to-member TLS channels live in this process, independently of the relay.
  group?.stop();
  clearTimeout(rediscoveryTimer);
  rediscoveryTimer = undefined;
  discoveryAbort?.abort();
  beacon?.close();
  beacon = undefined;
  controller?.setOnline(false);
  clipboardHistory.clear();
  jobs?.stop();
  layout?.setOnline(false);
  textClipboard.setOnline(false);
  imageClipboard?.setOnline(false);
  relayOnline = false;
  status?.stopped();
  const worker = child;
  if (!worker?.pid) {
    if (trustPhase === 'revoked') void pairing?.enable();
    return;
  }
  const fallback = setTimeout(() => worker.kill(), 1200).unref();
  worker.once('close', () => clearTimeout(fallback));
  if (worker.connected) worker.send({ type: 'trust:disconnect', notify }, (error) => { if (error) worker.kill(); });
  else worker.kill();
}

async function revokeTrust(remote = false) {
  if (!fingerprint || trustPhase === 'unavailable') throw connectionError('settings-unavailable');
  if (trustPhase === 'revoked') return {};
  peerWithdrewTrust ||= remote;
  if (trustPhase === 'revoking') {
    if (remote) disconnectRevoked(false);
    throw connectionError('busy');
  }
  trustPhase = 'revoking';
  applyLockControl();
  status?.publishTrust(trustState(remote));
  if (remote) disconnectRevoked(false);
  try {
    await preferences.revoke(trustKey(credentials));
  } catch (error) {
    const persisted = await preferences.trust(trustKey(credentials));
    trustPhase = peerWithdrewTrust || persisted !== 'trusted' ? 'unavailable' : 'trusted';
    applyLockControl();
    status?.publishTrust(trustState(peerWithdrewTrust));
    if (trustPhase === 'unavailable') disconnectRevoked(false);
    throw error;
  }
  trustPhase = 'revoked';
  status?.publishTrust(trustState(remote));
  if (!remote) disconnectRevoked(true);
  else if (!child) void pairing?.enable();
  return {};
}

async function connectTo(endpoint, scanController) {
  if (!fingerprint) throw connectionError('pair-needed');
  if (trustPhase !== 'trusted') throw connectionError('trust-restricted');
  if (relayOnline || replacing || jobs?.transferring() || group?.transferring()) throw connectionError('busy');
  if (!isLocalIPv4(endpoint.address, true) || !isServicePort(endpoint.port)) throw connectionError('invalid-endpoint');
  if (discoveryAbort !== scanController) discoveryAbort?.abort();
  replacing = true;
  try {
    if (child) {
      const ended = once(child, 'close');
      child.kill();
      await ended;
    }
  } finally {
    replacing = false;
  }
  // Only the old relay is being retired. The new adapter reads the current
  // pairing's lock policy synchronously at launch, before its first offer.
  if (stopping || trustPhase !== 'trusted') return;
  process.exitCode = 0;
  diagnostics.setEndpoint(endpoint.address);
  status?.publishJoin('connecting');
  launchRelay(endpoint.address, String(endpoint.port));
  rediscoverAfterDisconnect();
}

async function discover(recovering = false) {
  if (!fingerprint) {
    status?.publishJoin('pair-needed');
    return;
  }
  if (trustPhase !== 'trusted') return;
  discoveryAbort?.abort();
  const controller = new AbortController();
  discoveryAbort = controller;
  if (!recovering) status?.publishJoin('scanning');
  try {
    const endpoint = await locateHost({ fingerprint, signal: controller.signal });
    if (controller.signal.aborted || stopping || relayOnline) return;
    if (!endpoint) {
      if (!recovering) status?.publishJoin('not-found');
    } else if (!recovering || !child || endpoint.address !== relayEndpoint?.address || endpoint.port !== relayEndpoint?.port) {
      await connectTo(endpoint, controller);
    }
  } catch (error) {
    if (!recovering && !controller.signal.aborted && !stopping) {
      status?.publishJoin(error.reason === 'busy' ? 'connecting' : 'unavailable');
    }
  } finally {
    if (discoveryAbort === controller) discoveryAbort = undefined;
  }
}

function rediscoverAfterDisconnect() {
  if (!auto || !managed || rediscoveryTimer || stopping || relayOnline || trustPhase !== 'trusted') return;
  rediscoveryTimer = setTimeout(async () => {
    rediscoveryTimer = undefined;
    if (stopping || relayOnline || trustPhase !== 'trusted') return;
    if (!discoveryAbort && !replacing && !jobs?.transferring() && !group?.transferring()) await discover(true);
    rediscoverAfterDisconnect();
  }, 6000).unref();
}

const joinSession = auto ? {
  async request(payload) {
    if (trustPhase && trustPhase !== 'trusted') throw connectionError('trust-restricted');
    if (payload?.action === 'scan') {
      if (relayOnline || replacing || jobs?.transferring() || group?.transferring()) throw connectionError('busy');
      void discover();
    } else if (payload?.action === 'connect') {
      await connectTo({ address: payload.address, port: managed && isServicePort(credentials?.port) ? credentials.port : initialPort });
    } else throw connectionError('invalid-endpoint');
    return {};
  },
} : null;

async function recoverPair() {
  if (confirmingRecovery || !lockedPair || !pairRecovery || !pairing || trustPhase !== 'unavailable' ||
      credentials || fingerprint || loginOnly || stopping || child || relayOnline) throw connectionError('busy');
  confirmingRecovery = true;
  try {
    try { await pairRecovery.verify(); } catch { throw connectionError('settings-unavailable'); }
    if (stopping || loginOnly) throw connectionError('busy');
    // Only arm enrollment. Until a new authenticated offer is ready there is
    // no persistent change, even if the user closes the app or mistypes a code.
    lockedPair = false;
    trustPhase = null;
    status.publishTrust(trustState());
    if (auto) status.publishJoin('pair-needed');
    void pairing.enable();
    return {};
  } finally { confirmingRecovery = false; }
}

async function storeEnrollment(next) {
  await saveManagedPair(pairPath, next, pairRecovery);
  pairRecovery = undefined;
}

const trust = fingerprint || managed ? { initial: trustState(), revoke: () => revokeTrust(), recover:recoverPair } : null;
const pairing = managed && isServicePort(initialPort) ? createPairing({
  role, address, port: initialPort,
  active: () => Boolean(stopping || loginOnly || lockedPair || replacing || relayOnline || (child && trustPhase === 'revoked')
    || (fingerprint && trustPhase !== 'revoked' && (!credentials?.pending || trustPhase !== 'trusted'))),
  publish(state) { status?.publishPairing(state); },
  async prepare(next) {
    const id = discoveryFingerprint(next.cert);
    if (!id || await preferences.trust(trustKey(next)) !== 'trusted' || relayOnline || stopping) {
      throw connectionError('trust-restricted');
    }
    if (credentials?.pending && child) {
      replacing = true;
      try {
        const ended = once(child, 'close');
        child.kill();
        await ended;
      } finally { replacing = false; }
    }
    if (stopping || relayOnline) throw connectionError('busy');
    await storeEnrollment({ ...next, pending: true });
  },
  async commit(next) {
    const id = discoveryFingerprint(next.cert);
    if (!id || await preferences.trust(trustKey(next)) !== 'trusted') throw connectionError('trust-restricted');
    if (stopping) throw connectionError('busy');
    if (role === 'host') {
      // A new certificate cannot match the old geometry profile. Keep only
      // the last local placement as a fallback, never the previous trust.
      const last = preferences.read().layoutProfiles?.[0];
      if ((pairRecovery || trustPhase === 'revoked') && last)
        next = { ...next, layoutHint:{edge:last.edge,offset:last.offset} };
      await storeEnrollment(next);
    }
    if (stopping) return;
    credentials = role === 'guest' ? { ...next, pending: true } : next;
    fingerprint = id;
    trustPhase = 'trusted';
    peerWithdrewTrust = false;
    status?.publishTrust(trustState());
    if (role === 'guest') await connectTo({ address: next.address, port: next.port });
    else launchRelay(address, port);
  },
}) : null;

try {
  const defaultPort = edge && platform !== 'desktop' ? 43872 : 0;
  status = await openStatusServer({ access, shortcuts, platform, role, edge, port: Number(process.env.CROSSSCREEN_STATUS_PORT ?? defaultPort),
    lockControl: platform === 'mac' && managed ? {read:lockControlState, set:setLockControl} : undefined,
    textClipboard, clipboardHistory, changeClipboardMode, suppressCopy, group:()=>group, readImageClipboard: () => group?.active() ? group.images : imageClipboard, diagnostics, preferences, layout: editableLayout, joinSession, trust, pairing, controller,
    recordBinding: active => sendAdapter(historyCommand(preferences.read().historyBinding,keyboardForm,active)),
    openPermission: platform === 'mac' ? async (category) => {
      const pane = category === 'accessibility' ? 'Privacy_Accessibility' : 'Privacy_ListenEvent';
      const opener = spawn('/usr/bin/open', [`x-apple.systempreferences:com.apple.preference.security?${pane}`], { stdio: 'ignore' });
      const [code] = await once(opener, 'close');
      if (code !== 0) throw connectionError('permission');
    } : undefined,
    readRelay(presses) { return presses ? fileRelay.presses() : fileRelay.states(); },
    readDrag() { return (group?.active()?group.jobs():jobs)?.nativePreview() ?? null; },
    readClipboard() { if (group?.active()) return group.files(); return jobs?.clipboardState() ?? { enabled: false, file: null }; },
    fileCommand(route, payload, signal) {
      const targetJobs = () => group?.active()?group.jobs(route,payload?.id):dualJobs();
      if (route === '/cancel-relay') return fileRelay.cancel(payload.id);
      if (['/relay-press','/relay-clipboard','/relay-drag'].includes(route)) {
        if (controller?.isPrepared()) throw connectionError('busy');
        if (route === '/relay-press') return fileRelay.press(payload, targetJobs());
        const source = targetJobs();
        if (route === '/relay-drag' && platform === 'mac') {
          // Check again at admission. A cancellation can race the native
          // target check. A retry of a previously reserved batch has no preview.
          const preview = source?.nativePreview();
          if (preview?.id === payload.id && preview.handoff &&
              !['physical','remote'].includes(preview.release)) throw connectionError('source');
        }
        return fileRelay.prepare(payload.id, route === '/relay-drag' ? 'drag' : 'clipboard', source, signal);
      }
      const jobs = targetJobs();
      if (route === '/reveal-received') {
        const directory = receivedLocations.get(payload?.id);
        if (!directory || platform === 'desktop') throw connectionError('destination');
        return stat(directory).then(async (entry) => {
          if (!entry.isDirectory()) throw connectionError('destination');
          const fileManager = platform === 'mac' ? '/usr/bin/open' : join(process.env.SystemRoot ?? 'C:\\Windows', 'explorer.exe');
          const opener = spawn(fileManager, [directory], { stdio: 'ignore' });
          if (platform === 'mac') {
            const [code] = await once(opener, 'close');
            if (code !== 0) throw connectionError('destination');
          } else await once(opener, 'spawn');
          return {};
        });
      }
      if (route === '/paste-history-local') {
        const pid = payload?.pid;
        const id = payload?.id;
        if (platform !== 'mac' || !Number.isSafeInteger(pid) || pid < 1 || pid > 2147483647
          || (id !== undefined && (typeof id !== 'string' || !/^[a-f0-9]{32}$/.test(id))) || !child?.connected) {
          throw connectionError('offline');
        }
        sendAdapter(`history-paste ${pid}${id ? ` ${id}` : ''}`);
        return {};
      }
      if (route === '/input-control') {
        if (payload?.action==='recover' || payload?.action==='restart') return recovery.request(payload.action);
        if (!['pause', 'resume', 'return'].includes(payload?.action)) throw new Error('invalid input action');
        if (!child?.connected) throw Object.assign(new Error('input adapter unavailable'), { reason: 'offline' });
        return new Promise((resolve, reject) => {
          child.send({ type: 'input:local', line: `input-control ${payload.action}` }, (error) => {
            if (error) reject(error);
            else resolve({});
          });
        });
      }
      if (group?.active() && route === '/copy-file-clipboard') {
        return group.copyFiles(payload.paths ?? (payload.path ? [payload.path] : null), payload.failure);
      }
      if (!jobs) throw Object.assign(new Error('pairing material unavailable'), { reason: 'offline' });
      if (controller?.isPrepared() && ['/transfer/retry', '/paste-file-clipboard', '/paste-attachment-clipboard', '/send-file',
        '/preview-drag', '/preview-edge-drag'].includes(route)) throw connectionError('busy');
      if (route === '/transfer/retry') return jobs.retry(payload?.id, payload?.directory, payload?.retryReceipt);
      if (route === '/file-clipboard-setting') return preferences.set('fileClipboard', payload?.enabled).then(() => ({ enabled: payload.enabled }));
      if (route === '/copy-file-clipboard') {
        return payload?.paths === undefined ? jobs.copyClipboard(payload?.path)
          : jobs.copyClipboardBatch(payload.paths, false, undefined, payload.failure);
      }
      if (route === '/paste-file-clipboard')
        return jobs.pasteClipboard(payload?.id, payload?.directory, undefined, { waitForCompletion:true });
      if (route === '/paste-attachment-clipboard') {
        return jobs.prepareAttachment(payload.id, attachmentCache, signal,
          () => !stopping && !replacing && trustPhase==='trusted' && targetJobs()===jobs);
      }
      if (route === '/send-file') return payload?.paths === undefined ? jobs.submit(payload?.path) : jobs.submitBatch(payload.paths);
      if (route === '/preview-drag' || route === '/preview-edge-drag') {
        const handoff = route === '/preview-edge-drag';
        return payload?.paths === undefined ? jobs.previewFile(payload?.path, handoff) : jobs.previewBatch(payload.paths, handoff);
      }
      if (route === '/commit-drag' || route === '/stage-shell-drop') {
        const shell = route === '/stage-shell-drop';
        return payload?.index === undefined ? jobs.commitDrag(payload?.id, payload?.path, shell)
          : jobs.commitDragItem(payload.id, payload.index, payload.path, shell);
      }
      if (route === '/cancel-drag') jobs.cancelDrag(payload?.id);
      else if (route === '/finish-shell-drop' || route === '/fail-shell-drop') {
        jobs.reportShellDrop(payload?.id, route === '/finish-shell-drop');
      }
      else if (route === '/arm-drag') jobs.armIncoming(payload?.id);
      else if (route === '/leave-drag-edge') jobs.leaveEdge(payload?.id);
      else jobs.cancel(payload?.id);
      return {};
    },
  });
  console.error(`[desktop] ${status.url}`);
  if (process.connected) process.send({ type: 'desktop:ready', url: status.url });
} catch (error) {
  console.error(`[desktop] 状态界面启动失败 (${error.code ?? error.name})`);
}
// Exchange only a coarse illustration category, never a model identifier or serial.
const form = (() => {
  if (platform === 'windows') return process.env.CROSSSCREEN_FORM === 'laptop' ? 'laptop' : 'tower';
  if (platform !== 'mac') return undefined;
  try {
    return /InternalBattery/.test(readHardware('/usr/bin/pmset', ['-g','batt'], {timeout:1000,encoding:'utf8'})) ? 'book' : 'mini';
  } catch { return undefined; }
})();
let displays = { localForm:form };
let peerDisplaysReported = false;
let effectiveEdge;
let effectiveOffset;
let lastScreenCommand;
let restoredProfile;
const displayIds={};
function currentProfile(legacy = false, geometryOnly=false) {
  if (!managed || role !== 'host' || !fingerprint || !peerDisplaysReported || !displays.local) return;
  return layoutProfileId(['local','peer'].map(side=>({
    id:(side==='local'?'local':fingerprint)+
      (!legacy && !geometryOnly && displayIds[side]?'/'+displayIds[side]:''),screens:displays[side],
    info:legacy ? undefined : displays[side+'Info'],
  })));
}
function restoreProfile() {
  const id = currentProfile();
  if (!id || id === restoredProfile || !effectiveEdge) return;
  const profiles = preferences.read().layoutProfiles ?? [];
  const legacy = currentProfile(true);
  const saved = profiles.find(p => p.id === id) ?? profiles.find(p => p.id===currentProfile(false,true)) ?? profiles.find(p => p.id === legacy);
  const hint = credentials?.layoutHint;
  const fallback = isEdge(hint?.edge) && isOffset(hint.offset) ? hint : undefined;
  const edge = saved?.edge ?? fallback?.edge ?? effectiveEdge;
  const offset = saved?.offset ?? fallback?.offset ?? (restoredProfile ? 0 : effectiveOffset);
  const fits = screenSeams(displays.local,displays.peer,edge,offset,displays.centerContact).length;
  if (layout?.restore({edge,offset:fits ? offset : 0})) restoredProfile = id;
}
function synchronizeInputGeometry() {
  if (!child?.connected || !relayOnline || !effectiveEdge || !displays.local || !peerDisplaysReported) return;
  const line = !sameDesk() ? 'layout-spans '+effectiveEdge+' 0 0' : nativeScreenSpans(displays.local, displays.peer, effectiveEdge, effectiveOffset, displays.centerContact);
  if (line === lastScreenCommand) return;
  lastScreenCommand = line;
  child.send({ type: 'layout:local', line }, () => {});
}

function updateKeyboardForm(next) {
  if (keyboardForm === next) return;
  keyboardForm = next;
  sendAdapter(historyCommand(preferences.read().historyBinding,keyboardForm));
}

function reportedDisplays(source, screens, centerContact = false, peerForm, metadata, remoteId) {
  if (!validScreens(screens)) return;
  const info = displayInfo(screens,metadata);
  const ids=metadata?.ids;
  const identifier=source==='local'
    ? (Array.isArray(ids) && ids.length===screens.length && new Set(ids).size===ids.length
      && ids.every(id=>typeof id==='string' && /^[0-9a-f]{32}$/.test(id)) ? pairHash('sha256').update(ids.join('/')).digest('hex') : null)
    : (typeof remoteId==='string' && /^[0-9a-f]{32}$/.test(remoteId) ? remoteId : null);
  const sameIdentity=displayIds[source]===identifier;
  displayIds[source]=identifier;
  const sameScreens = sameIdentity && JSON.stringify(displays[source]) === JSON.stringify(screens)
    && JSON.stringify(displays[source+'Info']) === JSON.stringify(info);
  if (source === 'local' && platform==='windows' && info?.builtin>=0) displays.localForm='laptop';
  if (source === 'local' && sameScreens) return;
  if (source === 'peer') {
    if (!['tower','laptop','book','mini'].includes(peerForm)) peerForm = undefined;
    if (peerDisplaysReported && sameScreens && displays.peerForm===peerForm && displays.centerContact === centerContact) return;
    peerDisplaysReported = true;
    if (!group?.active()) updateKeyboardForm(peerForm);
  }
  displays = { ...displays, [source]: screens, [source+"Info"]:info, ...(source === 'peer' && { centerContact, peerForm }) };
  status?.publishScreens(displays);
  restoreProfile();
  synchronizeInputGeometry();
  if (source === 'local') { if(group?.active()) group.geometry(); else sendDisplays(); }
}

function sendDisplays() {
  if (!relayOnline || !child?.connected || !displays.local) return;
  const frame={command:'layout-screens',platform,screens:displays.local,desk:preferences.read().deskName??'',
    form:displays.localForm, info:displays.localInfo, alignment:'contact-center'};
  if(displayIds.local && fingerprint){
    frame.displayId=pairHash('sha256').update(fingerprint+displayIds.local).digest('hex').slice(0,32);
    if(Buffer.byteLength(JSON.stringify(frame))>507)delete frame.displayId;
  }
  sendDesktopFrame(frame);
}

let announcementEpoch = 0;
function refreshAnnouncement() {
  const epoch = ++announcementEpoch;
  beacon?.close();
  beacon = undefined;
  const worker = child;
  if (!worker || stopping || role !== 'host' || !fingerprint || trustPhase !== 'trusted'
      || !isLocalIPv4(relayEndpoint.address)) return;
  void announceHost({ ...relayEndpoint, fingerprint }).then(announcement => {
    if (epoch === announcementEpoch && child === worker && !stopping && trustPhase === 'trusted') beacon = announcement;
    else announcement.close();
  }).catch(() => { console.error('[desktop] 局域网发现不可用，可使用手动 IP'); });
}

function launchRelay(hostAddress, servicePort) {
  relayEndpoint = { address: hostAddress, port: Number(servicePort) };
  createEndpoints(hostAddress);
  const worker = spawn(process.execPath, [relay, role, pairPath, hostAddress, servicePort, session,
    resolve(adapter), ...adapterArgs], pairOptions({
      stdio: ['inherit', 'inherit', 'pipe', 'ipc'],
      env: { ...process.env, CROSSSCREEN_INPUT_ACTIVITY: status && edge ? '1' : '0',
        CROSSSCREEN_MANAGED_LAYOUT: status && layout ? '1' : '0',
        CROSSSCREEN_MANAGED_CONTROL: controller ? '1' : '0',
        CROSSSCREEN_NATIVE_STATUS_PORT: platform === 'mac' && edge && status ? new URL(status.url).port : '' },
  }));
  servePairs(worker, () => true);
  child = worker;
  if (managed) group=desktopGroup({role,permissions,platform,refreshShortcuts:()=>shortcuts.update(),applyInputPolicy,address:hostAddress,port:Number(servicePort),pair:credentials,
    onRecovery: (link,frame) => recovery.receive(link,frame),
    preferences,status,initialEdge:()=>effectiveEdge ?? initial.hostPlacement?.edge ?? initial.hostEdge,
    history:clipboardHistory,
    reportConnection,
    onRoster(msg) {
      updateKeyboardForm(msg.devices.find(device => device.id === msg.owner)?.form);
      clipboardHistory.setSession(!msg.paused,'local');
    },filters:clipboardFilters,localDisplays:()=>({
      ...displays,
      displayId:displayIds.local ? pairHash('sha256').update('group-display/'+credentials.token+'/'+displayIds.local).digest('hex').slice(0,32) : undefined,
    }),
    initialOwner:preferences.read().controller?.fingerprint===fingerprint && preferences.read().controller.owner==='guest'?'first':'hub',
    canStart:()=>!jobs?.transferring() && !controller?.isPrepared(),
    ipc:msg=>{if(worker.connected && child===worker) worker.send(msg,()=>{});},
    removeLocal:()=>revokeTrust(true).catch(()=>{}),
    activate() {
      controller?.setOnline(false);
      layout?.setOnline(false);
      jobs?.setOnline(false);
      imageClipboard?.setOnline(false);
      textClipboard.setOnline(false);
      clipboardHistory.setSession(true,'local');
    },
    onText(item,direction) {
      if (!item) { textClipboard.clearIncoming(); return; }
      if (direction==='peer') textClipboard.receiveGroup(item);
      clipboardHistory.remember('text',direction,item);
    },
    onImage(item) { clipboardHistory.remember('image','peer',item); },
    onTransfer(t,dir) {
      if (dir && t.state==='completed') receivedLocations.set(t.id,dir);
      status.publishTransfer({...t,canReveal:Boolean(dir)});
    },
  });
  applyInputPolicy(null);
  applyCursorLocator();
  applyLockControl();
  worker.send({type:'access:control',enabled:permissions().control},()=>{});
  sendAdapter(historyCommand(preferences.read().historyBinding,keyboardForm));
  shortcuts.update(true);
  worker.stderr.pipe(process.stderr, { end: false });
  // The relay's initial ready means the adapter can receive commands. It
  // can race the native permission report on the separate stderr pipe.
  let restrictedInput = false;
  if (status) {
    readline.createInterface({ input: worker.stderr }).on('line', (line) => {
      if (line.startsWith('[native-locator]') && (child!==worker || stopping || replacing)) return;
      const notice = /^\[native-attachment\] ([a-z]{1,16})(?: (\d{1,16}))?$/.exec(line);
      if (notice && child===worker && !stopping && !replacing) {
        status.publishAttachment(notice[1],notice[2] === undefined ? undefined : Number(notice[2]));
        return;
      }
      if (line.startsWith('[native-display] ')) {
        try {
          const report = JSON.parse(line.slice(17));
          reportedDisplays('local',Array.isArray(report) ? report : report?.screens,false,undefined,report);
        } catch { /* Ignore invalid display data. */ }
        return;
      }
      const drag = /^\[desktop-session\] drag-(captured|abandoned) ([a-f0-9]{32})$/.exec(line);
      const rejectedDrop = /^\[native-drag\] rejected ([a-f0-9]{32})$/.exec(line);
      const nativeDiagnostic = /^\[native-diagnostic\] adapter (input-monitoring|accessibility|permission|missing|failed|ready)$/.exec(line);
      if (nativeDiagnostic) {
        if (child !== worker || stopping || replacing) return;
        const result = nativeDiagnostic[1];
        if (platform === 'mac' && ['input-monitoring','accessibility','permission','ready'].includes(result)) {
          restrictedInput = result !== 'ready';
          if (restrictedInput) (group?.active() ? group.jobs() : jobs)?.resetDragPreview();
        }
        status.publishAdapter(result);
      }
      else if (drag?.[1] === 'captured') (group?.active()?group.jobs():jobs)?.captureOutgoing(drag[2]);
      else if (drag?.[1] === 'abandoned') (group?.active()?group.jobs():jobs)?.abandonDrag(drag[2]);
      else if (rejectedDrop) (group?.active()?group.jobs():jobs)?.abandonDrag(rejectedDrop[1]);
      else status.observe(line);
    });
  }
  worker.on('message', (message) => {
    if (child!==worker) return;
    if (message?.type === 'pointer:link') {
      if (child === worker && trustPhase === 'trusted' && !stopping && !replacing) status?.recordPointerLink(message);
      return;
    }
    if (message?.type === 'pointer:active') {
      if (trustPhase === 'trusted' && !stopping && !replacing && !restrictedInput) notePointerMotion();
      return;
    }
    if (message?.type === 'pointer:stats') {
      if (trustPhase === 'trusted' && !stopping && !replacing && !restrictedInput) status?.recordMotion(message);
      return;
    }
    if (message?.type === 'input:release') {
      if (platform === 'mac' && trustPhase === 'trusted' && !stopping && !replacing && !restrictedInput) {
        (group?.active() ? group.jobs(undefined, message.id) : jobs)?.noteDragRelease(message);
      }
      return;
    }
    if (message?.type==='input:result') {
      recovery.result(message.id,message.state);
      return;
    }
    if (message?.type==='jump:local') {
      if (worker===child && trustPhase==='trusted')shortcuts.trigger(message.handle);
      return;
    }
    // The relay verifies the original socket even in group mode, where
    // file:online can be consumed by the group before relayOnline is set.
    if (message?.type==='trust:withdrawn') {
      if (credentials && !credentials.groupMember) void revokeTrust(true).catch(()=>{});
      return;
    }
    if (group && trustPhase==='trusted' && group.handle(message)) return;
    if (message?.type === 'pet:activity') {
      if (trustPhase === 'trusted' && !stopping && !replacing) status?.petActivity(message.takeover);
      return;
    }
    if (message?.type === 'pet:input') {
      if (child === worker) status?.petInput(message.line);
      return;
    }
    if (message?.type === 'diagnostic') {
      if (message.check === 'adapter') {
        if (!restrictedInput || message.result !== 'ready') status?.publishAdapter(message.result);
        return;
      }
      diagnostics.record(message.check, message.result);
      if (auto && !replacing && !relayOnline) {
        if (message.check === 'transport' && ['not-listening', 'timed-out', 'unreachable', 'permission'].includes(message.result)) {
          status?.publishJoin('failed', message.result);
        }
        if (message.check === 'pairing' && ['invalid', 'untrusted', 'rejected', 'expired', 'not-yet-valid'].includes(message.result)) {
          status?.publishJoin('failed', message.result);
        }
      }
      if (role === 'host' && message.check === 'transport' && message.result === 'listening') refreshAnnouncement();
    }
    if (message?.type === 'clipboard:history-open') clipboardHistory.open();
    if (message?.type === 'layout:applied') layout?.applied(message.edge, message.id);
    if (trustPhase === 'revoked' || trustPhase === 'unavailable') return;
    if (message?.type === 'file:online' || message?.type === 'file:offline') {
      if (child !== worker) return;
      const online = message.type === 'file:online';
      if (!online) recovery.disconnected();
      if (online && replacing && credentials?.pending) return;
      const wasOnline = relayOnline;
      relayOnline = online;
      if(!group?.active())reportConnection(online);
      peerDesk=undefined;
      applyInputPolicy(null);
      peerDisplaysReported = false;
      restoredProfile = undefined;
      effectiveEdge = undefined;
      lastScreenCommand = undefined;
      const localIP = message.local?.replace(/^::ffff:/, '');
      const peerIP = message.peer?.replace(/^::ffff:/, '');
      status?.publishEndpoints(online && isLocalIPv4(localIP, true) && isLocalIPv4(peerIP, true)
        ? { local: localIP, peer: peerIP } : undefined);
      if (online) {
        // Remember only the address from the authenticated session, never a discovery reply.
        if (auto && managed && process.connected && isLocalIPv4(peerIP)) {
          process.send({ type: 'desktop:verified-host', address: peerIP }, () => {});
        }
        clearTimeout(rediscoveryTimer);
        rediscoveryTimer = undefined;
        discoveryAbort?.abort();
        if (credentials?.pending) {
          const { pending, ...confirmed } = credentials;
          credentials = confirmed;
          applyLockControl();
          status?.publishTrust(trustState());
          void saveManagedPair(pairPath, confirmed).catch(() => {
            console.error('[desktop] 无法更新配对记录，已保留可重连的记录');
          });
        }
      } else rediscoverAfterDisconnect();
      if (auto && !replacing) {
        if (online) status?.publishJoin('connected');
        else if (wasOnline) status?.publishJoin('reconnecting');
      }
      peerClipboardFilters = {};
      if(online)refreshAccess(); else shortcuts.update();
      controller?.setOnline(online);
      if (!controller) clipboardHistory.setSession(online, role === 'host' ? 'local' : 'peer');
      if (online) { announcedClipboardFilters(); sendAdapter(historyCommand(preferences.read().historyBinding,keyboardForm)); }
      jobs?.setOnline(online);
      layout?.setOnline(online);
      if (online) sendDisplays();
      textClipboard.setOnline(online);
      imageClipboard?.setOnline(online);
    }
    if (message?.type === 'file:frame') {
      if (message.line.startsWith('file {"command":"input-recover')) {
        if (!trustedDual()) return;
        let frame;
        try { frame=JSON.parse(message.line.slice(5)); } catch { return; }
        recovery.receive(worker,frame);
      } else if (message.line.startsWith('file {"command":"clipboard-history-')) {
        let frame;
        try { frame = JSON.parse(message.line.slice(5)); } catch { return; }
        if (frame.command === 'clipboard-history-filters') {
          peerClipboardFilters = Object.fromEntries(['text', 'image', 'file']
            .filter((kind) => typeof frame.receive?.[kind] === 'boolean').map((kind) => [kind, frame.receive[kind]]));
          peerClipboardFilters.richText = frame.richText === true;
          peerClipboardFilters.access=frame.access;
          refreshAccess();
        } else void clipboardHistory.receive(frame);
      } else if (message.line.startsWith('file {"command":"controller-')) {
        let frame;
        try { frame = JSON.parse(message.line.slice(5)); } catch { return; }
        void controller?.receive(frame);
      } else if (message.line.startsWith('file {"command":"layout-')) {
        let frame;
        try { frame = JSON.parse(message.line.slice(5)); } catch { return; }
        if (frame.command === 'layout-screens') {
          if(!validScreens(frame.screens))return;
          const before=sameDesk();
          applyInputPolicy(frame.platform??null);
          peerDesk=typeof frame.desk==='string' && frame.desk.length<=32 ? frame.desk:'';
          reportedDisplays('peer', frame.screens, frame.alignment === 'contact-center', frame.form, frame.info, frame.displayId);
          if(before!==sameDesk())refreshDesk();
          return;
        }
        if (frame.command !== 'layout-request' || !controller || (controller.state().active && (controller.state().free || controller.state().owner === 'peer'))) {
          layout?.receive(frame);
        }
      } else if (message.line.startsWith('file {"command":"clipboard-image-')) {
        let frame;
        try { frame = JSON.parse(message.line.slice(5)); } catch { return; }
        imageClipboard?.onFrame(frame);
      } else jobs?.onFrame(message.line);
    }
    if (message?.type === 'clipboard:frame') textClipboard.onFrame(message.line);
  });
  worker.on('error', (error) => {
    diagnostics.record('adapter', error.code === 'ENOENT' ? 'missing' : 'failed');
    console.error(`[desktop] 无法启动后台 (${error.code ?? 'error'})`);
  });
  worker.on('close', (code) => {
    recovery.stop();
    group?.stop(); group=undefined;
    child = undefined;
    relayOnline = false;
    reportConnection(false);
    controller?.setOnline(false);
    clipboardHistory.setSession(false, null);
    beacon?.close();
    beacon = undefined;
    jobs?.stop();
    jobs = undefined;
    layout?.setOnline(false);
    textClipboard.setOnline(false);
    imageClipboard?.setOnline(false);
    imageClipboard = undefined;
    if (stopping) status?.close();
    else if (trustPhase === 'revoked') void pairing?.enable();
    else if (!replacing && trustPhase !== 'revoked' && trustPhase !== 'unavailable' && trustPhase !== 'revoking') {
      diagnostics.record('adapter', 'stopped');
      status?.stopped();
      if (auto) status?.publishJoin('unavailable');
      else process.exitCode = code ?? 1;
    }
  });
}

function shutdown(signal = 'SIGTERM') {
    if (stopping) return;
    stopping = true;
    clearTimeout(rediscoveryTimer);
    group?.stop();
    pairing?.close();
    discoveryAbort?.abort();
    beacon?.close();
    if (child?.pid && child.exitCode === null && child.signalCode === null) child.kill(signal);
    else status?.close();
}
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => shutdown(signal));
if (process.connected) {
  process.on('message', (message) => {
    if (message?.type === 'desktop:show') {
      if (loginOnly && !stopping) {
        loginOnly = false;
        delete process.env.CROSSSCREEN_LOGIN_ITEM;
        // The Keychain may have locked between the silent checks in the
        // launcher and this worker. Only an explicit show can offer retry.
        if (lockedPair && pairRecovery) {
          status?.publishTrust(trustState());
          return;
        }
        if (lockedPair && process.platform === 'darwin' && process.connected) {
          process.send({type:'desktop:pair-locked'}, () => {});
          return;
        }
        if (!child && (!fingerprint || trustPhase === 'revoked' || credentials?.pending)) void pairing?.enable();
      }
      return;
    }
    if (message?.type === 'desktop:network' && managed && trustPhase === 'trusted' && !stopping) {
      if (loginOnly && credentials?.pending) return;
      if (role === 'host') refreshAnnouncement();
      else if (auto && Array.isArray(message.addresses)) {
        if (child?.connected) child.send({ type: 'network:interfaces', addresses: message.addresses }, () => {});
        if (message.addresses.length && !relayOnline && !replacing && !discoveryAbort && !jobs?.transferring() && !group?.transferring()) {
          void discover(true);
        }
      }
      return;
    }
    if(message?.type==='desktop:leave-space'){
      if(jobs?.transferring() || group?.transferring() || replacing || controller?.isPrepared()){
        if(process.connected)process.send({type:'desktop:busy'},()=>{});
        return;
      }
      sendAdapter('input-control return');
    }else if(message?.type !== 'desktop:stop')return;
    shutdown();
    if (process.connected) process.disconnect();
  });
  process.on('disconnect', () => shutdown());
}
if (loginOnly && (trustPhase !== 'trusted' || !fingerprint || credentials?.pending)) {
  // A record can change between the launcher's check and this worker's read.
  status?.stopped();
} else if (trustPhase && trustPhase !== 'trusted') {
  status?.stopped();
  if (trustPhase === 'revoked') void pairing?.enable();
} else if (managed && !fingerprint) {
  if (auto) status?.publishJoin('pair-needed');
  void pairing?.enable();
} else if (managed && role === 'guest' && isLocalIPv4(credentials?.address, true) && isServicePort(credentials?.port)) {
  const cached = process.env.CROSSSCREEN_LAST_HOST;
  const preferred = !credentials.pending && isLocalIPv4(cached) ? cached : credentials.address;
  void connectTo({ address: preferred, port: credentials.port });
} else if (auto) {
  if (status && isServicePort(initialPort)) void discover();
  else {
    status?.publishJoin('unavailable');
    diagnostics.record('transport', isServicePort(initialPort) ? 'failed' : 'invalid-port');
  }
} else launchRelay(address, port);
