// SPDX-License-Identifier: MPL-2.0
import { mountFirstUse } from '/first-use.mjs';
import { t, locale, localize } from './i18n.mjs';
import { mountWorkspaces, workspaceHeaders, pollVisible } from '/workspaces.mjs';
import { copyDiagnosticText, mountLoginItem, restoreSetupDestination, revealContent } from '/launch-ready.mjs';
import { bindingError, jumpError, defaultBinding, bindingLabels, recordedBinding } from '/history-shortcut.mjs';
import { workstation, snapOrigin, dragOffset, previewScreens, screenSeams, screenBounds, screenPlacement, validScreens } from '/layout-geometry.mjs';

const fetch = (url,options={}) => globalThis.fetch(url,{...options,mode:'same-origin',redirect:'error',
  headers:{...workspaceHeaders(),...options.headers,...(globalThis.crossScreenSession && {'X-CrossScreen-Session':globalThis.crossScreenSession})}});
mountWorkspaces(fetch);
const get = (id) => document.getElementById(id);
if (globalThis.mouseRoamNativeCaption) get('devices-title').textContent = t('设备');
const local = get('local-device');
const peer = get('peer-device');

const names = { mac: 'Mac', windows: 'Windows', desktop: t('本机') };
const knownForms = new Set(['book','mini','tower','laptop','monitor']);
const connections = {
  starting: t('正在读取状态'), waiting: t('等待对端连接'), online: t('已连接'),
  disconnected: t('设备连接已断开'), stopped: t('后台已离线'),
};

function write(id, value) {
  const element = get(id);
  if (element.textContent !== value) element.textContent = value;
}

function showKeys(id, keys) {
  const container = get(id);
  if (container.textContent === keys.join('')) return;
  container.replaceChildren(...keys.map((key) => {
    const item = document.createElement('kbd');
    item.textContent = key;
    return item;
  }));
}

const drawGuide=mountFirstUse(get,()=>snapshot);
let snapshot = { platform: 'desktop', connection: 'starting', focus: null, switching: false };

function render({ platform, role, connection, focus, switching, locked, paused, peerPaused, edge: direction,
  endpoints, transfer, transferHistory, layout, join, trust, controller, screens, clipboardHistory, pairing, trial }) {
  const other = { mac: 'windows', windows: 'mac' }[platform] ?? 'desktop';
  const localName = names[platform] ?? names.desktop;
  const peerName = trust?.peerName || (connection !== 'online' || other === 'desktop' ? t('对侧设备') : names[other]);
  const restricted = ['revoking', 'revoked', 'unavailable'].includes(trust?.phase);
  const online = connection === 'online' && !restricted;
  const enrolling = pairing?.phase && !trust?.phase && !online && !snapshot.group;
  peer.hidden = restricted || (!online && connection !== 'disconnected' && trust?.phase !== 'trusted');
  peer.dataset.offline = String(!online);
  for (const side of ['local', 'peer']) {
    const ip = online ? endpoints?.[side] : null;
    get(`${side}-address`).hidden = !ip;
    write(`${side}-address`, ip ?? '');
  }
  get('connection').dataset.state = connection;
  write('connection', trust?.phase === 'revoked' ? t('已解除信任') : trust?.phase === 'unavailable' ? t('离线')
    : enrolling ? (['connecting','saving','paired'].includes(pairing.phase) ? t('正在连接') : t('等待配对'))
    : online ? t('2 台在线') : connections[connection] ?? connections.starting);
  write('local-name', localName);
  write('peer-name', peerName);

  local.dataset.active = String(focus === 'local' && !paused && !peerPaused);
  peer.dataset.active = String(online && focus === 'peer');
  const focusLabel = switching ? t('正在交接键鼠') : locked ? (focus === 'peer' ? t("已锁定到 {0}",peerName) : t('已锁定本机屏幕')) : {
    local: t('键鼠在本机'), peer: t("键鼠在 {0}",peerName),
  }[focus] ?? t('当前控制位置不可用');
  write('focus-summary', restricted || enrolling ? t('键鼠在本机') : paused ? t('已暂停共享') : peerPaused ? t('对侧已暂停键鼠共享') : focusLabel);
  const primary = controller ? controller.owner : role === 'host' ? 'local' : 'peer';
  const localRole = !controller?.free && primary === 'local' ? t('主控 · 本机') : t('本机');
  const peerRole = !controller?.free && primary === 'peer' ? t('主控') : '';
  write('local-status', focus === 'local' && !paused && !peerPaused ? t("{0} · 当前控制",localRole) : localRole);
  peer.dataset.online = String(online);
  write('peer-status', [peerRole, !online ? t('离线') : focus === 'peer' ? t('当前控制')
    : paused || peerPaused ? t('可传文件') : t('在线')].filter(Boolean).join(' · '));
  const guidance = {
    starting: t('正在连接本机后台。'),
    waiting: role === 'guest' ? t('请在对侧设备启动共享，本机会自动尝试连接。') : t('请在对侧设备启动共享并连接本机。'),
    online: layout && ['syncing', 'waiting'].includes(layout.phase) ? t('等待双端确认屏幕方向，文件传输仍可使用。')
      : paused || peerPaused ? t('键鼠留在本机。已连接设备仍可传文件。')
        : locked ? t('已暂停屏幕间切换，仍可一键回到本机。') : '',
    disconnected: t('共享已中断，键鼠已回到本机。'),
    stopped: t('本机后台不可用。重新启动MouseRoam后，状态会自动更新。'),
  }[connection] ?? '';
  get('guidance').hidden = restricted || enrolling || !guidance;
  get('offline-management').hidden = online || !pairing || snapshot.group || trust?.phase !== 'trusted';
  write('guidance', guidance);
  drawGuide();

  const modifiers = platform === 'mac' ? ['Control', 'Option'] : platform === 'windows' ? ['Ctrl', 'Alt'] : [];
  const controls = get('controls');
  controls.hidden = modifiers.length === 0;
  if (!controls.hidden) {
    get('return-shortcut').hidden = Boolean(controller);
    get('switch-shortcut').hidden = Boolean(paused || peerPaused);
    get('lock-shortcut').hidden = Boolean(paused || peerPaused);
    showKeys('keys', [...modifiers, 'Esc']);
    showKeys('switch-keys', [...modifiers, 'Shift', 'F7']);
    showKeys('lock-keys', [...modifiers, 'Shift', 'F8']);
    showKeys('pause-keys', [...modifiers, 'Shift', 'F6']);
    write('lock-label', locked ? t('解除锁定') : t('锁定屏幕'));
    write('pause-label', paused ? t('恢复共享') : t('暂停共享'));
  }
  const sourceName=snapshot.group?.devices.find(d=>d.id===snapshot.group.self)?.name ?? localName;
  renderTransfer(transfer, transferHistory, sourceName, transfer?.peerName ?? peerName, connection);
  renderParallel(snapshot.activeTransfers ?? [],transfer?.id,sourceName,connection);
  renderLayout(restricted ? null : layout, connection, direction, focus, localName, peerName, peer.hidden,
    !controller || (controller.active && (controller.free || primary === 'local')), screens);
  renderController(restricted ? null : controller, connection, peerName);
  renderClipboardHistory(restricted ? null : clipboardHistory, controller);
  renderJoin(restricted || (snapshot.pairing && trust?.phase !== 'trusted') ? null : join);
  renderTrust(trust, pairing);
  renderPairing(pairing, role, trust);
  updateDiagnosticActions();
  updateDeviceArt();
  renderGroup(snapshot.group);
  renderAccess();
  renderJumpTargets();
  get('handoff-link').hidden=!!(snapshot.group?.free || controller?.free) || (snapshot.group ? get('group-actions').hidden : handoffButton.hidden);
  renderInputPermission(platform, trial?.input);
  get('controls').hidden=false;
  get('win-history').hidden=platform!=='windows';
  if (get('history-keys').dataset.platform !== platform) {
    get('history-keys').dataset.platform=platform;
    drawBinding();
  }
  
  get('jump-help').hidden=!snapshot.group;
  if(snapshot.group) write('jump-help',(platform==='mac'?'Control + Option':'Ctrl + Alt')+t(' + Shift + 1–8 直达设备，9 返回上一台。'));
  get('controls').querySelector('.controls').hidden=!modifiers.length;
  get('management-note').hidden=!snapshot.group && (!!controller || !trustActions.hidden);
}



const pairingPanel = get('pairing');
const pairingAddress = get('pairing-address');
const pairingInput = get('pairing-input');
let pairingDetails;
let codeRefresh;
let loadingPairingDetails = false;
let joiningPairing = false;

const typeNames = { text:t('文字与富文本'), image:t('图片'), file:t('文件信息') };
const typeSeparator = /^(zh|ja)/.test(locale) ? '、' : ', ';
function sharingNotice({clipboardScope:scope,clipboardMode:mode}) {
  if (!scope) return t('未能读取共享范围，请先检查剪贴板设置。');
  if (mode === 'paused') return t('本机已暂停收发剪贴板。') + ' ' + t('重启后按已保存的设置共享。');
  const {send,receive} = scope;
  if (!send.length && !receive.length) return t('此空间已关闭剪贴板自动共享。');
  const list = kinds => kinds.length ? kinds.map(kind=>typeNames[kind]).join(typeSeparator) : t('无');
  const description = send.length === receive.length && send.every((kind,i)=>kind===receive[i])
    ? t('本机可与同桌已授权设备自动共享{0}，与指针位置无关。',list(send))
    : t('与同桌已授权设备自动同步，指针位置不影响共享。本机可发 {0}，可收 {1}。',list(send),list(receive));
  const parts = [description];
  if (send.includes('file') || receive.includes('file')) parts.push(t('粘贴时才传输文件内容。'));
  if (mode === 'private-once') parts.push(t('下一次可共享的复制仅保留在本机，随后自动恢复共享。'), t('重启后按已保存的设置共享。'));
  return parts.join(' ');
}

function renderPairing(state, role, trust) {
  const phase = state?.phase;
  const host = role === 'host';
  const trusted = trust?.phase === 'trusted';
  pairingPanel.hidden = !phase || trusted || trust?.phase === 'unavailable';
  if (phase !== 'listening' || pairingPanel.hidden) {
    clearTimeout(codeRefresh);
    pairingDetails = undefined;
    write('pairing-host-address', '');
    write('pairing-code', '');
  }
  if (pairingPanel.hidden) return;
  write('pairing-scope',sharingNotice(snapshot));
  if (host && phase === 'listening' && !pairingDetails && !loadingPairingDetails) void loadPairingDetails();
  get('pairing-share').hidden = !host || phase !== 'listening' || !pairingDetails;
  get('pairing-retry').hidden = !host || phase !== 'failed';
  get('pairing-join').hidden = host || phase === 'paired';
  const connecting = phase === 'connecting' || phase === 'saving' || joiningPairing;
  get('pairing-cancel').hidden = !connecting || phase === 'saving';
  pairingAddress.disabled = connecting;
  pairingInput.disabled = connecting;
  get('pairing-connect').disabled = connecting;
  write('pairing-message', {
    idle: host ? t('正在准备配对。') : t('输入另一台电脑显示的 IP 和连接码。'),
    starting: t('正在准备配对。'),
    listening: t('在另一台电脑输入以下 IP 和连接码。在本机重启 MouseRoam 后会换码。'),
    connecting: t('正在验证连接码。'),
    saving: t('正在保存设备信任。'),
    paired: t('配对完成，正在建立共享连接。'),
    cancelled: t('连接已取消，可以再试。'),
    failed: host ? t('无法开始配对，请检查网络后重试。') : t('连接未完成，可以重试。'),
  }[phase] ?? '');
}

function refreshPairing() {
  renderPairing(snapshot.pairing, snapshot.role, snapshot.trust);
}

async function requestPairing(payload) {
  const response = await fetch('/pairing', { method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-CrossScreen-Pairing': '1' }, body: JSON.stringify(payload) });
  const result = await response.json();
  if (!response.ok) throw Object.assign(new Error('Pairing request failed'), { reason: result.reason });
  return result;
}

function pairingError(error) {
  write('pairing-error', {
    'invalid-code': t('连接码错误，请核对配对端显示的 6 位数字。'),
    'invalid-endpoint': t('请输入有效的局域网 IPv4 地址。'),
    unreachable: t('无法连接配对端，请核对 IP，并确认对端应用已启动。'),
    timeout: t('连接超时，请检查两台设备的局域网连接后重试。'),
    'rate-limited': t('尝试次数过多，请等 30 秒再试。'),
    'untrusted': t('设备身份校验失败，请检查 IP 后重试。'),
    storage: t('未能保存设备信任，请检查本机存储后重试。'),
    busy: t('当前设备已在连接或已有可信对端。'),
    cancelled: '',
  }[error.reason] ?? t('操作未完成，请稍后重试。'));
}

async function loadPairingDetails(action = "details") {
  if (loadingPairingDetails) return;
  loadingPairingDetails = true;
  write('pairing-error', '');
  try {
    const details = await requestPairing({ action });
    if (pairingPanel.hidden || snapshot.pairing?.phase !== 'listening') return;
    pairingDetails = details;
    clearTimeout(codeRefresh);
    if (Number.isFinite(details.validForMs)) codeRefresh = setTimeout(() => {
      pairingDetails = undefined;
      write('pairing-code', '');
      void loadPairingDetails();
    }, details.validForMs + 50);
    write('pairing-host-address', pairingDetails.address);
    write('pairing-code', pairingDetails.code);
    refreshPairing();
  } catch (error) { pairingError(error); }
  finally { loadingPairingDetails = false; }
}

get('pairing-refresh').addEventListener('click', () => void loadPairingDetails('refresh'));
get('pairing-retry').addEventListener('click', () => void loadPairingDetails());
get('pairing-join').addEventListener('submit', async (event) => {
  event.preventDefault();
  if (joiningPairing) return;
  const address = pairingAddress.value.trim();
  const code = pairingInput.value;
  joiningPairing = true;
  write('pairing-error', '');
  refreshPairing();
  try {
    await requestPairing({ action: 'join', address, code });
    pairingInput.value = '';
  } catch (error) { pairingError(error); }
  finally { joiningPairing = false; refreshPairing(); }
});
get('pairing-cancel').addEventListener('click', async () => {
  try { await requestPairing({ action: 'cancel' }); }
  catch (error) { if (error.reason !== 'busy') pairingError(error); }
});

const trustNotice = get('trust-notice');
const trustActions = get('trust-actions');
const revokeDialog = get('revoke-dialog');
const revokeButton = get('revoke-trust');
const recoveryPanel = get('pair-recovery');
const recoverDialog = get('recover-dialog');
let sendingRevoke = false;
let sendingRecovery = false;

function renderTrust(trust, pairing) {
  write('revoke-trust', t('解除信任…'));
  trustActions.hidden = trust?.phase !== 'trusted' && trust?.phase !== 'revoking';
  if (trustActions.hidden) write('revoke-error', '');
  revokeButton.disabled = sendingRevoke || trust?.phase === 'revoking';
  const remove = get('layout-remove');
  remove.hidden = !!snapshot.group || trust?.phase !== 'trusted' || layoutPeer.hidden;
  remove.disabled = revokeButton.disabled;
  remove.title = t("解除与「{0}」的配对",get('peer-name').textContent);
  remove.setAttribute('aria-label',remove.title);
  if (revokeDialog.open && (trust?.phase !== 'trusted' || snapshot.group ||
      revokeDialog.dataset.peer !== get('peer-name').textContent ||
      (revokeDialog.dataset.layout === 'true' && remove.hidden))) revokeDialog.close();
  // A disconnected event stream omits pairing. Never act on a stale failure.
  recoveryPanel.hidden = !pairing || !!snapshot.group || trust?.phase !== 'unavailable' || trust.recoverable !== true;
  if (recoveryPanel.hidden && recoverDialog.open) recoverDialog.close();
  const message = trust?.phase === 'revoked' && !pairing
    ? (trust.remote ? t('对侧已解除信任。请使用新的配对材料重新连接。') : t('已解除对侧设备的信任。请使用新的配对材料重新连接。'))
    : trust?.phase === 'unavailable' && recoveryPanel.hidden ? t('无法验证本机的信任设置。请检查本机设置后重新启动。') : '';
  trustNotice.hidden = !message;
  trustNotice.textContent = message;
}

async function postTrust(path) {
  const response = await fetch(path, { method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-CrossScreen-Trust': '1' }, body: JSON.stringify({ confirmed: true }) });
  if (!response.ok) throw new Error();
}

get('recover-pair').addEventListener('click', () => {
  if (recoveryPanel.hidden || sendingRecovery) return;
  write('recover-error', '');
  write('recover-instructions', t('如果另一台电脑仍保留旧配对，请先在那台电脑的「{0} → {1}」中解除信任。', t('我的'), t('设备管理')));
  recoverDialog.showModal();
});
get('recover-cancel').addEventListener('click', () => recoverDialog.close());
recoverDialog.addEventListener('cancel', event => { if (sendingRecovery) event.preventDefault(); });
get('recover-confirm').addEventListener('click', async () => {
  if (!recoverDialog.open || recoveryPanel.hidden || sendingRecovery) return;
  sendingRecovery = true;
  write('recover-error', '');
  get('recover-cancel').disabled = get('recover-confirm').disabled = get('recover-pair').disabled = true;
  try {
    // The desktop host rejects a stale workspace generation. Don't submit
    // before the current workspace has been identified, even on first launch.
    if (!workspaceHeaders()['X-MR-Generation']) throw new Error();
    await postTrust('/trust/recover');
    recoverDialog.close();
  } catch {
    write('recover-error', t('未能开始重新配对，请重新打开 MouseRoam 后重试。'));
  } finally {
    sendingRecovery = false;
    get('recover-cancel').disabled = get('recover-confirm').disabled = get('recover-pair').disabled = false;
  }
});

function confirmRevoke(fromLayout) {
  if (snapshot.trust?.phase !== 'trusted' || snapshot.group || sendingRevoke) return;
  write('revoke-error', '');
  const name = get('peer-name').textContent;
  revokeDialog.dataset.peer = name;
  revokeDialog.dataset.layout = String(fromLayout);
  write('revoke-title',t("解除与「{0}」的配对？",name));
  revokeDialog.showModal();
}
revokeButton.addEventListener('click', () => confirmRevoke(false));
get('layout-remove').onclick = () => confirmRevoke(true);
get('revoke-cancel').addEventListener('click', () => revokeDialog.close());
get('revoke-confirm').addEventListener('click', async () => {
  if (!revokeDialog.open || sendingRevoke || snapshot.trust?.phase !== 'trusted' || snapshot.group) return;
  revokeDialog.close();
  sendingRevoke = true;
  revokeButton.disabled = true;
  try {
    await postTrust('/trust/revoke');
    settingsFeedback('');
    collapseGrid();
    location.hash = 'devices';
  } catch {
    if (revokeDialog.dataset.layout === 'true') write('layout-help',t('未能解除配对，请检查本机后台后重试。'));
    else write('revoke-error', t('未能解除信任。请检查本机后台和设置文件后重试。'));
  } finally {
    sendingRevoke = false;
    renderTrust(snapshot.trust, snapshot.pairing);
  }
});

const joinPanel = get('join');
const joinActions = get('join-actions');
const joinScan = get('join-scan');
const joinForm = get('join-form');
let sendingJoin = false;

function renderJoin(join) {
  joinPanel.hidden = !join || join.phase === 'connected';
  if (!join || joinPanel.hidden) return;
  joinActions.hidden = join.phase === 'pair-needed';
  const details = {
    'not-listening': t('对端未响应，正在自动重连。请确认对端已联网并启动共享。若 IP 已变化，可直接输入新 IP。'),
    'timed-out': t('连接超时，正在自动重连。请确认两台设备的网络互通，或手动输入对端的新 IP。'),
    unreachable: t('暂时无法访问对端，正在自动重连。若对端 IP 已变化，可手动输入新 IP，无需重新配对。'),
    permission: t('系统限制了局域网访问。请检查当前应用的网络权限。'),
    untrusted: t('证书与本次配对不匹配。请检查主机 IP 和配对材料。'),
    rejected: t('主机拒绝了配对。请确认两端使用同一套配对材料。'),
    invalid: t('无法读取配对材料。请确认本机使用接入端的配对文件。'),
    expired: t('配对证书已过期。请更新这套配对材料。'),
    'not-yet-valid': t('配对证书尚未生效。请核对两台设备的系统时间。'),
  };
  write('join-message', {
    starting: t('正在准备查找设备。'),
    scanning: t('正在同一局域网查找已配对的主机。'),
    connecting: t('正在连接主机并验证配对。'),
    reconnecting: t('连接中断，正在重新连接。'),
    'not-found': t('未发现已配对主机。可以重新查找，或手动输入主机 IP。'),
    unavailable: t('自动查找暂不可用。可以手动输入主机 IP。'),
    'pair-needed': t('请使用接入端配对文件启动MouseRoam，再查找主机。'),
    failed: details[join.reason] ?? t('连接未完成，请核对主机和配对材料。'),
  }[join.phase] ?? '');
  joinScan.disabled = sendingJoin || join.phase === 'scanning';
  joinForm.querySelector('button').disabled = sendingJoin;
}

async function joinRequest(payload) {
  sendingJoin = true;
  write('join-feedback', '');
  renderJoin(snapshot.join);
  try {
    const response = await fetch('/join', { method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-CrossScreen-Join': '1' }, body: JSON.stringify(payload) });
    if (!response.ok) {
      const { reason } = await response.json();
      write('join-feedback', reason === 'invalid-endpoint' ? t('请输入主机的局域网 IPv4 地址。')
        : reason === 'busy' ? t('已有连接或传输正在处理中。请稍后再试。') : t('无法启动连接，请检查本机后台。'));
    }
  } catch {
    write('join-feedback', t('无法访问本机后台。'));
  } finally {
    sendingJoin = false;
    renderJoin(snapshot.join);
  }
}

joinScan.addEventListener('click', () => void joinRequest({ action: 'scan' }));
joinForm.addEventListener('submit', (event) => {
  event.preventDefault();
  void joinRequest({ action: 'connect', address: get('join-address').value.trim() });
});

const layoutHelp = get('layout-help');
const layoutPreview = get('layout-preview');
const layoutLocal = get('layout-local');
const layoutPeer = get('layout-peer');
const layoutArrows = new Map([
  ['ArrowLeft', 'left'], ['ArrowRight', 'right'], ['ArrowUp', 'up'], ['ArrowDown', 'down'],
]);
let applyingLayout = false;
let layoutRequestFailed = false;
let layoutDrag;

function renderLayout(layout, connection, direction, focus, localName, peerName, peerHidden, canEdit, screens) {
  const editable = Boolean(canEdit && layout && direction && !peerHidden && !applyingLayout && connection === 'online'
    && ['ready', 'failed'].includes(layout.phase));
  if (!editable) finishLayoutDrag();
  layoutPreview.hidden = !layout || !direction;
  get('layout-empty').hidden = !layoutPreview.hidden;
  get('layout-hint').hidden = !layout || peerHidden;
  write('layout-hint', editable ? t('拖动换边，展开微调') : !canEdit && !snapshot.controller?.free ? t('由固定主控调整') : '');
  layoutPeer.setAttribute('aria-disabled', String(!editable));
  layoutPeer.hidden = peerHidden;
  layoutPeer.dataset.offline = String(connection !== 'online');
  layoutPeer.dataset.active = String(connection === 'online' && focus === 'peer');
  layoutPreview.dataset.focus = focus ?? '';
  if (direction) layoutPreview.dataset.side = direction;
  write('layout-local-name', t("{0} 本机",localName));
  write('layout-peer-name', connection === 'online' ? peerName : t("{0} · 离线",peerName));
  renderScreenGroups(screens, direction, peerHidden, layout?.offset);

  layoutHelp.dataset.error = String(layoutRequestFailed || layout?.phase === 'failed');
  const message = applyingLayout ? t('正在同步屏幕布局…')
    : layoutRequestFailed ? t('无法应用布局。请检查两端连接后重试。') : {
      waiting: t('对侧连接后可调整布局。'),
      requesting: t('正在同步布局。'),
      syncing: t('正在同步屏幕布局，键鼠暂留本机。'),
      failed: layout?.reason === 'layout-timeout' ? t('对侧未确认布局，请重试。') : t('布局未更新，请重试。'),
    }[layout?.phase] ?? '';
  write('layout-help', message);
}

let lastLayoutGeometry;
let screenScale = 0;
function renderScreenGroups(screens, direction, peerHidden, offset = 0) {
  let { local, peer, centerContact } = screens ?? {};
  // A trusted peer can be offline at launch, before it has reported any displays.
  // Keep the same cards, but never invent rectangles for input or alignment.
  if (!validScreens(local)) local = [];
  if (peerHidden || !validScreens(peer)) peer = [];
  const measured = local.length > 0 && (peerHidden || peer.length > 0);
  const canvasWidth = layoutPreview.clientWidth;
  const canvasHeight = layoutPreview.clientHeight;
  layoutPreview.dataset.screens = String(!!direction);
  const enlarged = !!layoutPreview.closest('.enlarged');
  const expanded = measured && enlarged;
  const owner=snapshot.controller?.free ? null : snapshot.controller?.owner ?? (snapshot.role==='host'?'local':'peer');
  const signature = JSON.stringify([direction, offset, screens, peerHidden, enlarged, owner, get('local-name').textContent, layoutPeer.dataset.offline, get("peer-name").textContent, canvasWidth, canvasHeight]);
  if (signature === lastLayoutGeometry) return;
  lastLayoutGeometry = signature;
  if (!direction || !canvasWidth || !canvasHeight) { screenScale = 0; return; }

  if (expanded && !peerHidden) [local, peer] = previewScreens(local, peer, direction, offset, centerContact);
  const [dx, dy] = !measured || peerHidden ? [0, 0] : screenPlacement(local, peer, direction, offset, centerContact);
  const peerPosition = peer.map(([x, y, w, h]) => [x + dx, y + dy, w, h]);
  const all = [...local, ...peerPosition];
  const bounds = measured && screenBounds(all);
  const scale = measured ? Math.max(0, Math.min((canvasWidth - 32) / bounds.width,
    (canvasHeight - 24) / bounds.height, canvasHeight * .65 / Math.max(...all.map(r=>r[3])))) : 0;
  screenScale = scale;
  const horizontal=direction==='left'||direction==='right';
  const compact=!measured || (!expanded && !peerHidden);
  const stacked = !horizontal && !peerHidden;
  const cardW = Math.min(enlarged ? 332 : 244, (canvasWidth-24)/(horizontal && !peerHidden ? 2 : 1),
    (canvasHeight-12)*(stacked ? .95 : 1.36));
  const cardH = Math.min(cardW*.79,(canvasHeight-12)/(stacked ? 2 : 1));
  const sign = peerHidden ? 0 : direction==='left'||direction==='up' ? -1 : 1;
  const seams=expanded && !peerHidden && layoutPeer.dataset.offline!=='true' ?
    screenSeams(local,peer,direction,offset,centerContact):[];
  for (const [element, screens] of [[layoutLocal, local], [layoutPeer, peerPosition]]) {
    const item = element.querySelector('.screen-tiles');
    if (element === layoutPeer && peerHidden) { item.replaceChildren(); continue; }
    const group = !compact && screenBounds(screens);
    const side=element===layoutPeer?'peer':'local';
    const device={name:get(side+'-name').textContent,form:snapshot.screens?.[side+'Form'],
      info:snapshot.screens?.[side+'Info'],resolutions:snapshot.screens?.[side],screens,owner:side===owner,
      offline:side==='peer' && layoutPeer.dataset.offline==='true'};
    if (compact) {
      const order=side==='peer'?sign:-sign;
      const left=(canvasWidth-cardW+(horizontal?order*cardW:0))/2;
      const top=(canvasHeight-cardH+(horizontal?0:order*cardH))/2;
      Object.assign(element.style,{left:left+'px',top:top+'px',width:cardW+'px',height:cardH+'px'});
    } else {
      const marginX = (canvasWidth - bounds.width * scale) / 2;
      const marginY = (canvasHeight - bounds.height * scale) / 2;
      element.style.left = `${marginX + (group.left - bounds.left) * scale}px`;
      element.style.top = `${marginY + (group.top - bounds.top) * scale}px`;
      element.style.width = `${group.width * scale}px`;
      element.style.height = `${group.height * scale}px`;
    }
    drawWorkstation(item,device,expanded,scale);
    if (side==='peer') positionRemoval(get('layout-remove'),element);
    if (side==='local') for (const {source,start,end} of seams) {
      const edge=document.createElement('i');
      edge.className='seam';
      const border=horizontal?source[0]+(sign>0?source[2]:0):source[1]+(sign>0?source[3]:0);
      edge.style.left=((horizontal?border:start)-group.left)*scale+'px';
      edge.style.top=((horizontal?start:border)-group.top)*scale+'px';
      edge.style[horizontal?'height':'width']=(end-start)*scale+'px';
      item.append(edge);
    }
  }
}

new ResizeObserver(() => renderScreenGroups(snapshot.screens, snapshot.edge, layoutPeer.hidden, snapshot.layout?.offset)).observe(layoutPreview);

function positionRemoval(control, device) {
  const tile = device.querySelector('.station-screen,.station-card') ?? device;
  const box = tile.getBoundingClientRect(), canvas = device.parentElement.getBoundingClientRect();
  control.style.left = Math.max(1,Math.min(canvas.width-24,box.right-canvas.left-19))+'px';
  control.style.top = Math.max(1,box.top-canvas.top-5)+'px';
}

function finishLayoutDrag() {
  if (!layoutDrag) return;
  const { pointerId } = layoutDrag;
  layoutDrag = undefined;
  layoutPeer.style.removeProperty('transform');
  layoutLocal.style.removeProperty('transform');
  delete layoutPeer.dataset.drop;
  delete layoutPeer.dataset.dragging;
  if (layoutPeer.hasPointerCapture(pointerId)) layoutPeer.releasePointerCapture(pointerId);
}

layoutPeer.addEventListener('pointerdown', (event) => {
  if (event.button !== 0 || !event.isPrimary || layoutDrag || layoutPeer.getAttribute('aria-disabled') === 'true') return;
  const bounds = layoutPeer.getBoundingClientRect();
  layoutDrag = { base:layoutLocal.getBoundingClientRect(), pointerId: event.pointerId, x: event.clientX, y: event.clientY,
    centerX: bounds.left + bounds.width / 2, centerY: bounds.top + bounds.height / 2 };
  layoutPeer.setPointerCapture(event.pointerId);
});

layoutPeer.addEventListener('pointermove', (event) => {
  if (event.pointerId !== layoutDrag?.pointerId) return;
  const x = event.clientX - layoutDrag.x;
  const y = event.clientY - layoutDrag.y;
  if (Math.hypot(x, y) < 5 && !layoutPeer.dataset.dragging) return;
  layoutPeer.dataset.dragging = 'true';
  const placement=dropPreview(event);
  layoutPeer.dataset.drop=placement?'ready':'invalid';
  if (!placement) {
    layoutLocal.style.removeProperty('transform');
    layoutPeer.style.transform='translate('+x+'px,'+y+'px)';
    return;
  }
  const {targetX,targetY,dx,dy,zoom=1}=placement;
  layoutLocal.style.transform='translate('+dx+'px,'+dy+'px) scale('+zoom+')';
  layoutPeer.style.transform='translate('+targetX+'px,'+targetY+'px) scale('+zoom+')';
});

function dropPreview(event) {
  const { x,y,centerX,centerY,base }=layoutDrag;
  const canvas=layoutPreview.getBoundingClientRect();
  if (event.clientX<canvas.left || event.clientX>canvas.right || event.clientY<canvas.top || event.clientY>canvas.bottom) return;
  // Anchor to the canvas centre while dragging so the opposite side stays reachable.
  const cx=canvas.left+canvas.width/2,cy=canvas.top+canvas.height/2;
  const u=centerX+event.clientX-x-cx, v=centerY+event.clientY-y-cy;
  if(Math.hypot(u,v)<9) return;
  const horizontal=Math.abs(u)/base.width>Math.abs(v)/base.height;
  const direction=horizontal?(u<0?'left':'right'):(v<0?'up':'down');
  const {local:a,peer:b,centerContact}=snapshot.screens??{};
  if(!screenScale || !validScreens(a) || !validScreens(b)) return {direction,offset:0,targetX:event.clientX-x,targetY:event.clientY-y,dx:0,dy:0};
  if (!layoutPreview.closest('.enlarged') && validScreens(b)) {
    const dx=horizontal?Math.sign(u)*base.width:0,dy=horizontal?0:Math.sign(v)*base.height;
    const zoom=Math.min(1,(canvas.width-12)/(base.width+Math.abs(dx)),(canvas.height-12)/(base.height+Math.abs(dy)));
    return {direction,offset:0,zoom,dx:cx-dx*zoom/2-base.left-base.width/2,dy:cy-dy*zoom/2-base.top-base.height/2,
      targetX:cx+dx*zoom/2-centerX,targetY:cy+dy*zoom/2-centerY};
  }
  const offset=dragOffset(direction,snapshot.edge,snapshot.layout?.offset??0,event.clientX-x,event.clientY-y,screenScale);
  if(Math.abs(offset)>32768 || !screenSeams(a,b,direction,offset,centerContact).length) return;
  const [pa,pb]=previewScreens(a,b,direction,offset,centerContact);
  const [sx,sy]=screenPlacement(pa,pb,direction,offset,centerContact);
  const m=screenBounds(pa),n=screenBounds(pb);
  const deltaX=(sx+n.left-m.left+(n.width-m.width)/2)*screenScale;
  const deltaY=(sy+n.top-m.top+(n.height-m.height)/2)*screenScale;
  const zoom=Math.min(1,(canvas.width-12)/(Math.abs(deltaX)+Math.max(m.width,n.width)*screenScale),
    (canvas.height-12)/(Math.abs(deltaY)+Math.max(m.height,n.height)*screenScale));
  const lx=cx-deltaX*zoom/2, ly=cy-deltaY*zoom/2;
  return {direction,offset,zoom,dx:lx-base.left-base.width/2,dy:ly-base.top-base.height/2,
    targetX:lx+deltaX*zoom-centerX,targetY:ly+deltaY*zoom-centerY};
}

layoutPeer.addEventListener('pointerup', (event) => {
  if (event.pointerId !== layoutDrag?.pointerId) return;
  const placement=layoutPeer.dataset.dragging && dropPreview(event);
  finishLayoutDrag();
  if(!placement) return;
  const {direction,offset}=placement;
  void applyLayout(direction, offset);
});
for (const event of ['pointercancel', 'lostpointercapture']) {
  layoutPeer.addEventListener(event, ({ pointerId }) => {
    if (pointerId === layoutDrag?.pointerId) finishLayoutDrag();
  });
}

layoutPeer.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && layoutDrag) {
    finishLayoutDrag();
    return;
  }
  const direction = layoutArrows.get(event.key);
  if (!direction || layoutDrag || layoutPeer.getAttribute('aria-disabled') === 'true') return;
  event.preventDefault();
  void applyLayout(direction);
});

async function applyLayout(direction, offset = 0) {
  if ((direction === snapshot.edge && offset === (snapshot.layout?.offset ?? 0)) || layoutPeer.getAttribute('aria-disabled') === 'true') return;
  applyingLayout = true;
  layoutRequestFailed = false;
  render(snapshot);
  try {
    const response = await fetch('/layout', { method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-CrossScreen-Layout': '1' }, body: JSON.stringify({ edge: direction, offset }) });
    layoutRequestFailed = !response.ok;
  } catch {
    layoutRequestFailed = true;
  } finally {
    applyingLayout = false;
    render(snapshot);
  }
}

const handoffButton = get('controller-handoff');
let requestingHandoff = false;
let handoffError = false;

function renderController(controller, connection, peerName) {
  get('controller-settings').hidden = !controller;
  handoffButton.hidden = !!controller?.free || !controller?.canHandoff || connection !== 'online';
  handoffButton.disabled = requestingHandoff;
  get('dual-mode').hidden=snapshot.role!=='host'||!controller?.capable||!controller.active;
  write('dual-mode',controller?.free?(controller.owner==='local'?t('固定本机为主控'):t('固定对侧为主控')):t('启用自由控制'));
  write('controller-handoff', t("交给 {0}",peerName));
  write('controller-state', handoffError ? t('无法发起交接，请确认对侧在线后重试。')
    : controller?.phase === 'waiting' ? t('传输结束后自动交接。')
    : controller?.phase === 'handing-off' ? t('正在交接主控…')
    : controller?.free ? t('自由控制 · 两台设备均可切换和调整屏幕布局。')
    : controller?.owner === 'local' ? t('本机是主控。')
    : controller?.owner === 'peer' ? t("{0} 是主控。",peerName) : t('等待同步主控。'));
}

get('dual-mode').onclick=async()=>{
  const response=await fetch('/controller',{method:'POST',headers:{'Content-Type':'application/json','X-CrossScreen-Controller':'1'},body:JSON.stringify({free:!snapshot.controller.free})});
  if(!response.ok)write('controller-state',t('暂时无法切换控制模式。'));
};
handoffButton.addEventListener('click', async () => {
  requestingHandoff = true;
  handoffError = false;
  render(snapshot);
  try {
    const response = await fetch('/controller', { method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-CrossScreen-Controller': '1' }, body: '{}' });
    handoffError = !response.ok;
  } catch {
    handoffError = true;
  } finally {
    requestingHandoff = false;
    render(snapshot);
  }
});

const cancelTransfer = get('transfer-cancel');
const retryTransfer = get('transfer-retry');
const revealTransfer = get('transfer-reveal');
const transferMessage = get('transfer-message');
const transferProgress = get('transfer-progress');
const transferBytes = get('transfer-bytes');
const byteUnits = ['B', 'KiB', 'MiB', 'GiB'];
const byteNumber = new Intl.NumberFormat(locale, { maximumFractionDigits: 1 });
function formatBytes(value) {
  let unit = 0;
  while (value >= 1024 && unit < byteUnits.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${byteNumber.format(value)} ${byteUnits[unit]}`;
}
let displayedTransfer;
let displayedTransferState;
const activeTransferStates = new Set(['preparing', 'waiting', 'sending', 'receiving', 'placing']);
const transferTask = get('transfer-task');
const historyList = get('transfer-history');
let historyKey;
let retryReceipt, retryTimer;
// Keep the one-off path out of task history, saved settings and parallel task clones.
const retryForm = document.createElement('form');
retryForm.className = 'retry-destination';
retryForm.hidden = true;
const retryPath = document.createElement('input');
retryPath.type = 'text';
retryPath.autocomplete = 'off';
retryPath.spellcheck = false;
retryPath.required = true;
retryPath.maxLength = 4096;
retryPath.id = 'retry-folder';
retryPath.placeholder = t('请输入本机目录的完整路径。');
const retryLabel = document.createElement('label');
retryLabel.htmlFor = retryPath.id;
retryLabel.textContent = t('输入本机的完整目录路径，按原文件名接收全部项目。');
const confirmReceive = document.createElement('button');
confirmReceive.type = 'submit';
confirmReceive.textContent = t('确认接收');
const closeRetry = document.createElement('button');
closeRetry.type = 'button';
closeRetry.textContent = t('取消');
const retryActions = document.createElement('div');
retryActions.className = 'folder-actions';
retryActions.append(retryPath, confirmReceive, closeRetry);
retryForm.append(retryLabel, retryActions);
get('latest-result').insertAdjacentElement('afterend', retryForm);

function hideRetryForm() {
  retryPath.value = '';
  retryForm.hidden = true;
  retryTransfer.setAttribute('aria-expanded', 'false');
}

function showRetryOption(task, connection) {
  const receipt = task?.retryReceipt;
  const available = task?.canRetry && connection === 'online' && (!receipt || task.retryUntil > Date.now());
  if (!available || retryReceipt !== receipt) hideRetryForm();
  clearTimeout(retryTimer);
  retryReceipt = receipt;
  retryTransfer.hidden = !available;
  retryTransfer.textContent = receipt ? t('重试接收') : t('重试发送');
  if (!receipt) retryTransfer.removeAttribute('aria-expanded');
  if (available && receipt) {
    retryTimer = setTimeout(() => {
      hideRetryForm();
      retryTransfer.hidden = true;
      write('transfer-message', t('无法重试，请重新拖放或复制文件。'));
    }, task.retryUntil - Date.now());
  }
}

function transferName(task) {
  return task.fileCount > 1 ? t("{0} 个文件",task.fileCount) : task.name || t('文件传输');
}

function transferDirection(task, localName, peerName) {
  return task.direction === 'incoming' ? `${peerName} → ${localName}` : `${localName} → ${peerName}`;
}

function renderHistory(history, latestId, localName, peerName) {
  const key = JSON.stringify([history, latestId, localName, peerName]);
  if (key === historyKey) return;
  historyKey = key;
  historyList.replaceChildren(...history.filter((entry) => entry.id !== latestId).map((entry) => {
    const row = document.createElement('li');
    row.className = 'history-row';
    row.dataset.ext=extension(entry.name);
    row.dataset.state = entry.state;
    const icon = transferTask.querySelector('.icon').cloneNode(true);
    const copy = document.createElement('div');
    const label = document.createElement('strong');
    label.textContent = transferName(entry);
    const direction = document.createElement('p');
    direction.textContent = transferDirection(entry, localName, entry.peerName || peerName);
    copy.append(label, direction);
    const result = document.createElement('span');
    result.className = 'history-result';
    result.textContent = { completed: t('已完成'), failed: t('失败'), cancelled: t('已取消'), interrupted: t('已中断') }[entry.state];
    if (entry.canReveal) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'history-reveal';
      button.textContent = t('显示位置');
      button.addEventListener('click', async () => {
        button.disabled = true;
        try {
          const response = await fetch('/reveal-received', { method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-CrossScreen-Transfer': '1' }, body: JSON.stringify({ id: entry.id }) });
          if (!response.ok) throw new Error('destination');
        } catch {
          button.textContent = t('位置不可用');
        } finally {
          button.disabled = false;
        }
      });
      result.append(button);
    }
    row.append(icon, copy, result);
    return row;
  }));
}

function renderTransfer(task, history = [], localName, peerName, connection) {
  showRetryOption(task, connection);
  const pending = activeTransferStates.has(task?.state);
  const inProgress = pending && connection !== 'stopped';
  get('transfer-task').dataset.ext=extension(task?.name);
  const destination = get(inProgress ? 'current-transfer' : 'latest-result');
  if (transferTask.parentElement !== destination) destination.append(transferTask);
  transferTask.hidden = !task;
  get('transfer-empty').hidden = inProgress;
  get('history-empty').hidden = history.length > 0 || Boolean(task && !inProgress);
  renderHistory(history, task?.id, localName, peerName);
  const block = transferTask;
  if (!task) {
    delete block.dataset.state;
    displayedTransfer = displayedTransferState = undefined;
    get('transfer-percent').hidden = true;
    transferMessage.textContent = '';
    cancelTransfer.hidden = retryTransfer.hidden = revealTransfer.hidden = true;
    transferProgress.hidden = true;
    transferBytes.hidden = true;
    write('transfer-direction', '');
    write('transfer-state', t('暂无文件传输。'));
    return;
  }
  const state = pending && connection === 'stopped' ? 'interrupted' : task.state;
  const receiver = task.direction === 'incoming';
  block.dataset.state = state;
  if (displayedTransfer !== task.id || displayedTransferState !== state) {
    displayedTransfer = task.id;
    displayedTransferState = state;
    transferMessage.textContent = '';
  }
  cancelTransfer.hidden = !pending || connection === 'stopped';
  revealTransfer.hidden = !receiver || state !== 'completed' || !task.canReveal;
  write('transfer-name', transferName(task));
  write('transfer-direction', transferDirection(task, localName, peerName));
  const label = state !== 'interrupted' && task.recovering ? t('连接中断，正在恢复传输') : {
    preparing: t('正在准备文件'), waiting: t('等待接收确认'), sending: t('正在发送'), receiving: t('正在接收'), placing: t('等待资源管理器完成保存'),
    completed: receiver ? t('文件已保存') : t('文件已送达'), cancelled: t('传输已取消'),
    interrupted: task.reason === 'cancelled' ? t('传输已取消') : t('传输已中断，请检查收件目录。'),
    failed: task.sourceStall ? t('读取源文件超时，请确认本机能打开该文件后重试。') : { busy: t('对侧正在处理另一个文件'), offline: t('设备离线'), 'receive-disabled': t('对侧未开启文件接收'),
      full:t('收件磁盘空间不足，请释放空间或选择其他目录'), 'capacity-unknown':t('无法确认剩余空间，请检查磁盘或重选目录'),
      destination: t('接收目录不可写'), limit:t('文件数量或大小超限'), source: t('无法读取或接收该文件') }[task.reason] ?? t('文件未确认送达，请检查连接后重试。'),
  }[state];
  const count = task.fileCount ? t(" · 已{0} {1}/{2} 个",task.awaitingShell ? t('准备') : t('确认'),task.filesCompleted,task.fileCount) : '';
  const uncertain = state === 'failed' && (task.filesCompleted > 0 || (!task.canRetry && !task.retryAtReceiver &&
    (task.reason === 'transfer' || task.reason === 'destination' || task.reason === 'offline')));
  write('transfer-state', (task.retryAtReceiver ? t('未保存。请在接收端重试。') :
    uncertain ? t('请先检查目标目录，避免重复接收。') : label) + count);
  transferProgress.hidden = !inProgress;
  const hasSize = Number.isSafeInteger(task.total) && task.total >= 0 && Number.isSafeInteger(task.bytes) && task.bytes >= 0;
  const determinate = hasSize && task.total > 0 && ['sending', 'receiving'].includes(state);
  transferBytes.hidden = !hasSize || state === 'preparing' || state === 'cancelled';
  const byteLabel = hasSize ? `${formatBytes(Math.min(task.bytes, task.total))} / ${formatBytes(task.total)}` : '';
  write('transfer-bytes', byteLabel + rateLabel(task));
  get('transfer-percent').hidden = !determinate;
  write('transfer-percent', determinate ? `${Math.floor(Math.min(task.bytes, task.total) * 100 / task.total)}%` : '');
  if (determinate) {
    transferProgress.max = task.total;
    transferProgress.value = Math.min(task.bytes, task.total);
    transferProgress.setAttribute('aria-valuetext', byteLabel);
  } else {
    transferProgress.removeAttribute('value');
    transferProgress.removeAttribute('aria-valuetext');
  }
}

const historyPopup = globalThis.mouseRoamHistoryPopup;
if (historyPopup) document.documentElement.classList.add('history-popup');
const historyDialog = get('clipboard-history-dialog');
const clipboardHistoryList = get('clipboard-history-list');
let historySignature;
let selectingHistory = false;

let clearingHistory = false;
async function clipboardAction(payload) {
  const clearing = payload.action === 'clear';
  const retry = payload.action === 'retry-file-refs';
  if (clearing) {
    if (clearingHistory) return;
    clearingHistory = true;
    get('clear-history').disabled = true;
  }
  if (retry) get('retry-history-storage').disabled = true;
  if (clearing || retry) settingsFeedback(t('正在保存…'));
  try {
    const response = await fetch('/clipboard-history', { method:'POST',
      headers:{ 'Content-Type':'application/json', 'X-CrossScreen-History':'1' }, body:JSON.stringify(payload) });
    if (!response.ok) throw new Error((await response.json()).reason);
    settingsFeedback(clearing ? t('本机历史已清空，已发出同步请求。')
      : retry ? t('本机历史中的文件路径已更新。') : t('已更新本机共享方式。'));
  } catch (error) {
    settingsFeedback(error.message === 'settings-unavailable' || retry
      ? t('本机历史中的文件路径未能更新，旧路径可能仍保留。请检查存储后重试。')
      : clearing ? t('未确认清空结果，请检查连接后重试。') : t('操作未生效，请检查连接和主控状态。'), true);
  } finally {
    if (retry) get('retry-history-storage').disabled = false;
    if (clearing) {
      clearingHistory = false;
      get('clear-history').disabled = !snapshot.clipboardHistory?.online || snapshot.controller?.owner === 'peer';
    }
  }
}
get('retry-history-storage').addEventListener('click', () => void clipboardAction({action:'retry-file-refs'}));
get('private-copy').addEventListener('click', () => void clipboardAction({ action:'mode',
  mode:snapshot.clipboardMode === 'private-once' ? 'shared' : 'private-once' }));
get('pause-clipboard').addEventListener('click', () => void clipboardAction({ action:'mode',
  mode:snapshot.clipboardMode === 'paused' ? 'shared' : 'paused' }));
const clearHistoryDialog = get('clear-history-dialog');
get('clear-history').addEventListener('click', () => {
  clearHistoryDialog.returnValue = '';
  clearHistoryDialog.showModal();
});
clearHistoryDialog.addEventListener('close', () => {
  if (clearHistoryDialog.returnValue === 'clear') void clipboardAction({action:'clear'});
});
function renderClipboardHistory(history, controller) {
  const paused = snapshot.clipboardMode === 'paused';
  const once = snapshot.clipboardMode === 'private-once';
  get('private-copy').disabled = paused || !history?.online;
  get('clear-history').disabled = clearingHistory || !history?.online || controller?.owner === 'peer';
  get('history-storage').hidden = !history?.fileRefsError;
  write('private-copy', once ? t('取消私密复制') : t('下一次仅本机'));
  write('pause-clipboard', paused ? t('恢复共享') : t('暂停共享'));
  write('clipboard-mode', paused ? t('本机已暂停收发剪贴板。') : once
    ? t('下一次可共享的复制仅保留在本机，随后自动恢复共享。') : t('当前按下方设置共享。'));
  const capacity = get('clipboard-history-capacity');
  capacity.disabled = Boolean(controller && controller.owner !== 'local');
  get('open-clipboard-history').disabled = !history;
  const key = JSON.stringify(history);
  if (key === historySignature) return;
  historySignature = key;
  clipHistory = history;
  if (historyDialog.open) drawClips();
}

const clipQuery = get('clip-query');
let clipHistory;
const clipIcons = {
  text: [t('文字'), 'M4 7V4h16v3M12 4v16M8 20h8'],
  link: [t('链接'), 'M10 14l4-4M8 11l-2 2a4 4 0 0 0 6 6l3-3M16 13l2-2a4 4 0 0 0-6-6L9 8'],
  image: [t('图片'), 'M6 4h12q2 0 2 2v12q0 2-2 2H6q-2 0-2-2V6q0-2 2-2ZM4 16l5-5 4 4 3-3 4 4M15 8a1 1 0 1 0 2 0 1 1 0 0 0-2 0'],
  file: [t('文件'), 'M6 3h8l5 5v12q0 1-1 1H6q-1 0-1-1V4q0-1 1-1ZM14 3v6h5M9 13h6M9 17h4'],
  batch: [t('多个文件'), 'M8 4h12v13H8zM4 8v13h12'],
  archive: [t('压缩包'), 'M3 4h18v4H3zM5 8v12h14V8M10 12h4'],
  pdf: [t('PDF 文档'), 'M6 3h8l5 5v13H5V3ZM14 3v5h5M8 17q5-9 3-8t5 7q-3-3-8 1Z'],
};
function clipType({kind, label, count}) {
  if (kind === 'image') return 'image';
  if (kind === 'text') return /^https?:\/\/\S+$/i.test(label.trim()) ? 'link' : 'text';
  if (count>1) return 'batch';
  if (/\.pdf$/i.test(label)) return 'pdf';
  if (/\.(zip|7z|rar|tar|gz|xz|bz2)$/i.test(label)) return 'archive';
  return 'file';
}

function drawClips() {
  const entries = clipHistory?.entries ?? [];
  const query = clipQuery.value.trim().toLowerCase();
  const activeId = document.activeElement?.dataset.historyId;
  const rows = [];
  for (const entry of entries) {
    const type = clipType(entry);
    const [category, path] = clipIcons[type];
    const title = type==='image'?category:type==='batch'?t('{0} 个文件',entry.count):entry.label.replace(/\s+/g, ' ').trim() || category;
    const keywords = [title, category, entry.kind === 'file' ? t('文件') : entry.kind === 'text' ? t('文字') : t('图片')];
    if (!keywords.some(word => word.toLowerCase().includes(query))) continue;
    const row = document.createElement('li');
    const button = document.createElement('button');
    button.type = 'button';
    button.dataset.historyId = entry.id;
    button.dataset.type = type;
    button.disabled = !clipHistory.online || !entry.available;
    const glyph = document.createElement('span');
    glyph.className = 'clip-glyph';
    const svg = document.createElementNS('http://www.w3.org/2000/svg','svg');
    svg.setAttribute('viewBox','0 0 24 24');
    svg.setAttribute('aria-hidden','true');
    const shape = document.createElementNS(svg.namespaceURI,'path');
    shape.setAttribute('d',path);
    svg.append(shape);
    glyph.append(svg);
    const label = document.createElement('span');
    label.className = 'clip-label';
    const extension = entry.kind === 'file' && title.match(/^(.*\S)(\.[a-z0-9]{1,10})$/i);
    const stem = document.createElement('bdi');
    stem.textContent = extension ? extension[1] : title;
    label.append(stem);
    if (extension) {
      const suffix = document.createElement('span');
      suffix.className = 'clip-extension';
      suffix.textContent = extension[2];
      label.append(suffix);
    }
    const action = document.createElement('span');
    action.className = 'clip-action';
    action.textContent = button.disabled ? t('不可用') : t('粘贴 ↵');
    button.title = title;
    button.setAttribute('aria-label', [category, title, button.disabled ? t('不可用') : t('粘贴')].join('，'));
    button.append(glyph, label, action);
    row.append(button);
    rows.push(row);
  }
  clipboardHistoryList.replaceChildren(...rows);
  clipboardHistoryList.querySelector('button:enabled')?.setAttribute('data-default', '');
  write('clip-count', query ? rows.length + ' / ' + entries.length : t('共 {0} 条',entries.length));
  write('clipboard-history-message', !entries.length ? t('还没有历史记录，复制后会显示在这里。')
    : !rows.length ? t('没有匹配的记录，换个关键词试试。')
    : !clipHistory.online ? t('设备已断开，重连后可继续粘贴。') : '');
  if (activeId) {
    const current = rows.find(row => row.firstChild.dataset.historyId === activeId)?.firstChild;
    (current && !current.disabled ? current : clipQuery).focus({preventScroll:true});
  }
}

function openClipHistory() {
  clipQuery.value = '';
  drawClips();
  historyDialog.showModal();
  clipboardHistoryList.scrollTop = 0;
  clipQuery.focus();
}
clipQuery.addEventListener('input', () => {
  drawClips();
  clipboardHistoryList.scrollTop = 0;
});
historyDialog.addEventListener('keydown', event => {
  if (event.isComposing || event.altKey || event.ctrlKey || event.metaKey || selectingHistory) return;
  if (event.target !== clipQuery && !clipboardHistoryList.contains(event.target)) return;
  const items = [...clipboardHistoryList.querySelectorAll('button:enabled')];
  if (!items.length) return;
  if (event.key === 'Enter' && event.target === clipQuery && !event.repeat) {
    event.preventDefault();
    items[0].click();
  } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
    event.preventDefault();
    const i = items.indexOf(event.target);
    const next = event.key === 'ArrowDown' ? items[Math.min(i + 1, items.length - 1)]
      : i < 0 ? items.at(-1) : items[i-1] ?? clipQuery;
    next.focus();
  }
});
get('open-clipboard-history').addEventListener('click', async () => {
  if (!globalThis.mouseRoamNativeCaption && !globalThis.mouseRoamMacHistory) return openClipHistory();
  try {
    const response = await fetch('/clipboard-history', {method:'POST',headers:{
      'Content-Type':'application/json','X-CrossScreen-History':'1'},body:JSON.stringify({action:'open'})});
    if (!response.ok) throw Error();
  } catch { settingsFeedback(t('无法打开剪贴板历史。'),true); }
});
historyDialog.addEventListener('pointerdown',event=>{
  if (event.target !== historyDialog) return;
  const r=historyDialog.getBoundingClientRect();
  if(event.clientX<r.left || event.clientX>=r.right || event.clientY<r.top || event.clientY>=r.bottom) historyDialog.close();
});
document.addEventListener('keydown',event=>{
  if (historyDialog.open && event.key==='Escape' && !event.isComposing) {
    event.preventDefault();
    event.stopImmediatePropagation();
    historyDialog.close();
  }
},true);
historyDialog.addEventListener('close', () => {
  clipQuery.value = '';
  clipboardHistoryList.replaceChildren();
  if (historyPopup) {
    (globalThis.webkit?.messageHandlers?.historyPanel ?? globalThis.chrome?.webview)?.postMessage('history-close');
    return;
  }
  if (location.hash === '#clipboard-history') history.replaceState(null, '', '#mine');
});
clipboardHistoryList.addEventListener('click', async (event) => {
  const id = event.target.closest('button')?.dataset.historyId;
  if (!id || selectingHistory) return;
  selectingHistory = true;
  let submitted = false;
  try {
    const response = await fetch('/clipboard-history', { method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-CrossScreen-History': '1' }, body: JSON.stringify({ id, popup:historyPopup }) });
    if (!response.ok) throw new Error('clipboard-unavailable');
    // The native adapter dismisses the popup once it has the payload.
    if (historyPopup) {
      submitted = true;
      write('clipboard-history-message',t('正在粘贴…'));
      setTimeout(()=>{
        if (historyDialog.open) {
          selectingHistory=false;
          write('clipboard-history-message',t('未能返回原窗口，请重新聚焦输入框后再试。'));
        }
      },3000);
      return;
    }
    historyDialog.close();
  } catch {
    write('clipboard-history-message', t('无法粘贴该条记录，请确认设备和来源文件仍可用。'));
  } finally {
    if (!submitted) selectingHistory = false;
  }
});

// Keep internal navigation out of the web view's URL preview.
for (const button of document.querySelectorAll('button[data-page]')) {
  button.addEventListener('click', () => { location.hash = button.dataset.page; });
}
const pageLinks = [...document.querySelectorAll('.page-nav button[data-page]')];
const pageBySection = new Map([
  ['general','mine'],
  ['about','mine'], ['controls','mine'], ['management','mine'], ['transfer', 'transfer'], ['mine', 'mine'], ['layout', 'mine'], ['pet-settings', 'mine'], ['settings', 'mine'], ['diagnostics', 'mine'], ['clipboard-history', 'mine'],
]);

restoreSetupDestination();
const loginItem = mountLoginItem(t);
window.addEventListener('focus', () => {
  if (get('general').open && !historyPopup) loginItem.read();
});

function showPage(focus = false) {
  const section = location.hash.slice(1);
  const page = pageBySection.get(section) ?? 'devices';
  for (const link of pageLinks) {
    const id = link.dataset.page;
    const selected = page === id;
    get(`page-${id}`).hidden = !selected;
    if (selected) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
  }
  get('desktop-scroll').scrollTop = 0;
  collapseGrid();
  const titles={general:t('常规设置'),about:t('关于 MouseRoam'),'pet-settings':t('桌宠'),settings:t('剪贴板与收件'),diagnostics:t('连接与自检'),controls:t('快捷键设置'),management:t('设备管理')};
  const detail=Object.hasOwn(titles,section);
  const mine=get('page-mine');
  mine.dataset.detail=detail?section:'';
  const heading=mine.querySelector('.detail-heading');
  heading.hidden=!detail;
  heading.querySelector('h2').textContent=detail?titles[section]:'';
  heading.querySelector('label').hidden=section!=='pet-settings';
  for(const key of Object.keys(titles)) {
    const target=get(key);
    target.classList.toggle('selected',key===section);
    if(target.tagName==='DETAILS') target.open=key===section;
  }
  document.querySelector('.page-nav').hidden=detail;
  if(page==='mine' && !detail) refreshGrid();
  if(detail && focus) heading.querySelector('button[data-page]').focus({preventScroll:true});
  // Keep the existing About entry and use the same language picker in General.
  if (section === 'general') {
    get('general').append(get('language-group'));
    if (!historyPopup) { loginItem.read(); void refreshLockControl(); }
  } else if (section === 'about') get('about').querySelector('summary').after(get('language-group'));
  if(section==='controls') {
    get('hotkey-form').querySelector('output').textContent='';
    readSettings().then(data=>{
      displayBinding(data.historyBinding ?? defaultBinding(snapshot.platform));
      displayJumpKeys(data.jumpKeys);
      get('edge-policy').value=String(data.edgePolicy??0);
      if (!policyLoaded) showPolicy(data);
    }).catch(()=>{get('hotkey-form').querySelector('output').textContent=t('读取失败');});
  }
  if (section === 'clipboard-history') {
    if (!historyDialog.open) openClipHistory();
    return;
  }
  if (section === 'join') {
    get('join-manual').open = true;
    get('join-address').focus();
  } else if (focus && !detail) {
    get(`page-${page}`).querySelector('h1').focus({ preventScroll: true });
  }
}

window.addEventListener('hashchange', () => showPage(true));

cancelTransfer.addEventListener('click', async () => {
  const id = displayedTransfer;
  cancelTransfer.disabled = true;
  transferMessage.textContent = '';
  try {
    const response = await fetch('/transfer/cancel', { method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-CrossScreen-Transfer': '1' }, body: JSON.stringify({ id }) });
    if (!response.ok) throw new Error();
  } catch {
    if (displayedTransfer === id && !cancelTransfer.hidden) transferMessage.textContent = t('未能取消。请查看当前任务状态。');
  } finally {
    cancelTransfer.disabled = false;
  }
});

revealTransfer.addEventListener('click', async () => {
  const id = displayedTransfer;
  revealTransfer.disabled = true;
  transferMessage.textContent = '';
  try {
    const response = await fetch('/reveal-received', { method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-CrossScreen-Transfer': '1' }, body: JSON.stringify({ id }) });
    if (!response.ok) throw new Error();
  } catch {
    if (displayedTransfer === id) write('transfer-message', t('无法打开保存位置，请检查目录是否仍存在。'));
  } finally { revealTransfer.disabled = false; }
});

closeRetry.addEventListener('click', () => {
  hideRetryForm();
  retryTransfer.focus();
});
retryForm.addEventListener('keydown', event => {
  if (event.key === 'Escape') {
    event.preventDefault();
    closeRetry.click();
  }
});
retryForm.addEventListener('submit', event => {
  event.preventDefault();
  if (retryReceipt && !retryForm.hidden) void requestRetry({retryReceipt, directory:retryPath.value});
});
retryTransfer.addEventListener('click', () => {
  if (!retryReceipt) return void requestRetry();
  if (!retryForm.hidden) return hideRetryForm();
  retryForm.hidden = false;
  retryTransfer.setAttribute('aria-expanded', 'true');
  retryPath.focus();
});
async function requestRetry(destination = {}) {
  if (retryTransfer.disabled || retryTransfer.hidden) return;
  const id = displayedTransfer;
  retryTransfer.disabled = confirmReceive.disabled = closeRetry.disabled = retryPath.disabled = true;
  write('transfer-message', '');
  try {
    const response = await fetch('/transfer/retry', { method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-CrossScreen-Transfer': '1' }, body: JSON.stringify({ id, ...destination }) });
    if (!response.ok) throw await response.json();
    if (displayedTransfer === id) hideRetryForm();
  } catch (error) {
    if (displayedTransfer !== id) return;
    let message = t('暂时无法重试，请确认设备仍在线。');
    if (destination.retryReceipt) {
      if (error?.reason === 'destination') message = t('核对收件路径或重新选择目标目录。');
      else if (error?.reason === 'full') message = t('收件磁盘空间不足，请释放空间或选择其他目录');
      else if (error?.reason === 'capacity-unknown') message = t('无法确认剩余空间，请检查磁盘或重选目录');
      else if (error?.reason === 'busy') message = t('对侧正在处理另一个文件');
      else {
        message = error?.reason ? t('无法重试，请重新拖放或复制文件。') : t('请先检查目标目录，避免重复接收。');
        hideRetryForm();
      }
    }
    write('transfer-message', message);
  } finally {
    retryTransfer.disabled = confirmReceive.disabled = closeRetry.disabled = retryPath.disabled = false;
  }
}

async function listen() {
  try {
    const response=await fetch('/events');
    if (!response.ok) throw Error();
    const reader=response.body.getReader(), decoder=new TextDecoder();
    let pending='';
    while (true) {
      const {done,value}=await reader.read();
      if (done) break;
      pending+=decoder.decode(value,{stream:true});
      const events=pending.split('\n\n');
      pending=events.pop();
      for (const frame of events) if (frame.startsWith('data:')) feed.onmessage({data:frame.slice(5)});
    }
  } catch {}
  await feed.onerror();
  setTimeout(listen,1000);
}
let announcedContent = false;
const feed = globalThis.crossScreenSession ? {} : new EventSource('/events');
if (globalThis.crossScreenSession) queueMicrotask(listen);
feed.onmessage = ({ data }) => {
  const previousDrag = snapshot.dragCheck;
  const previousPaste = snapshot.pasteCheck;
  const previousLocator = snapshot.cursorLocator;
  snapshot = JSON.parse(data);
  if (historyPopup) { renderClipboardHistory(snapshot.clipboardHistory,snapshot.controller); return; }
  if (diagnostics.open && (snapshot.connection !== 'online' || snapshot.group)) clearPointerLink();
  if (diagnostics.open && (previousLocator?.at !== snapshot.cursorLocator?.at ||
      previousLocator?.source !== snapshot.cursorLocator?.source ||
      previousLocator?.result !== snapshot.cursorLocator?.result)) renderLocatorCheck();
  if (diagnostics.open && (previousDrag?.at !== snapshot.dragCheck?.at ||
      previousDrag?.reason !== snapshot.dragCheck?.reason || previousPaste?.at !== snapshot.pasteCheck?.at ||
      previousPaste?.reason !== snapshot.pasteCheck?.reason ||
      previousPaste?.hint !== snapshot.pasteCheck?.hint)) {
    renderDragCheck();
    renderPasteCheck();
  }
  renderRecovery(snapshot);
  render(snapshot);
  if (!announcedContent) {
    announcedContent = true;
    void revealContent();
  }
  if (!savingPetOptions && typeof snapshot.petVisible === 'boolean' && petVisible.checked!==snapshot.petVisible) { petVisible.checked = snapshot.petVisible; updatePass(); }
};
feed.onerror = async () => {
  if (historyPopup) return;
  readFailed = true;
  clearPointerLink();
  snapshot.pasteCheck = undefined;
  snapshot.dragCheck = undefined;
  renderDragCheck();
  renderPasteCheck();
  snapshot.cursorLocator = undefined;
  renderLocatorCheck();
  renderRecovery({connection:'stopped'});
  clearInvitation();
  pairingDetails = undefined;
  render({ ...snapshot, pairing: undefined, trial:undefined, connection: 'stopped', focus: null, switching: false,
    locked: false, paused: false, peerPaused: false });
  try {
    const state = await (await fetch('/desktop/status')).json();
    if (state.waitingForHostAddress && !state.launching) location.reload();
  } catch { /* The local supervisor may still be starting. */ }
};

const settings = get('settings');
const settingsFields = get('settings-fields');
const settingsMessage = get('settings-message');
const folder = get('receive-folder');
const folderDisable = get('receive-folder-disable');
const toggles = [...settings.querySelectorAll('[data-setting]')];
let preferences;
let updatingSettings = false;

function settingsFeedback(message, error = false) {
  settingsMessage.dataset.error = String(error);
  settingsMessage.textContent = message;
}

function showPreferences(values, updateFolder = true) {
  preferences = values;
  for (const toggle of toggles) toggle.checked = values[toggle.dataset.setting] ?? true;
  if (document.activeElement !== get('clipboard-history-capacity')) {
    get('clipboard-history-capacity').value = snapshot.clipboardHistory?.capacity ?? values.clipboardHistoryCapacity ?? 10;
  }
  if (updateFolder) folder.value = values.receiveDirectory ?? '';
  folderDisable.disabled = !values.receiveDirectory;
  settingsFields.hidden = false;
}

async function refreshLockControl(failed = false) {
  const row = get('mac-lock-setting'), toggle = get('mac-lock-control');
  const handler = window.webkit?.messageHandlers?.launch;
  if (!handler || toggle.dataset.pending) return;
  const value = await readSettings().then(data => data.macLockControl).catch(() => null);
  if (!value || toggle.dataset.pending) { if (!value) row.hidden = true; return; }
  row.hidden = false;
  toggle.checked = value.enabled === true;
  toggle.disabled = !value.available;
  write('mac-lock-state', !value.available ? t('请先完成设备配对。') : failed ? t('设置未更改，请重试。') : '');
}
get('mac-lock-control').onchange = () => {
  const toggle = get('mac-lock-control');
  const enable = toggle.checked;
  toggle.checked = !enable;
  toggle.disabled = true;
  toggle.dataset.pending = '1';
  const done = event => {
    clearTimeout(timeout);
    window.removeEventListener('mouseroam-lock', done);
    delete toggle.dataset.pending;
    void refreshLockControl(event?.detail !== true);
  };
  const timeout = setTimeout(done, 90000);
  window.addEventListener('mouseroam-lock', done);
  try { window.webkit.messageHandlers.launch.postMessage(enable ? 'mac-lock-on' : 'mac-lock-off'); }
  catch { done(); }
};

async function readSettings() {
  const response = await fetch('/settings', { headers: { 'X-CrossScreen-Settings': '1' } });
  if (!response.ok) throw new Error();
  return response.json();
}

async function saveSetting(key, value) {
  const response = await fetch('/settings', { method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-CrossScreen-Settings': '1' }, body: JSON.stringify({ key, value }) });
  const content = await response.json();
  if (!response.ok) throw new Error(content.reason);
  return content;
}

const petSettings = get('pet-settings');
const petVisible = get('pet-visible');
const petSkin = get('pet-skin');
const petSize = get('pet-size');
const petSizeReset = get('pet-size-reset');
const petSettingsMessage = get('pet-settings-message');
let savedPetSize;
let pendingPetSize;
let savingPetSize = false;
let savingPetOptions = false;
let savedPetSkin = 'black';

function showPetSize(value) {
  petSize.value = value;
  const text = petSize.value + '%';
  get('pet-size-value').textContent = text;
  petSize.setAttribute('aria-valuetext', text);
  petSizeReset.disabled = savedPetSize === undefined || Number(petSize.value) === 100;
}

function petSettingsFeedback(text, error = false) {
  petSettingsMessage.textContent = text;
  petSettingsMessage.dataset.error = String(error);
}

petSettings.addEventListener('toggle', async () => {
  if (!petSettings.open || savedPetSize !== undefined) return;
  try {
    const values = await readSettings();
    savedPetSize = values.petScale ?? 100;
    showPetSize(savedPetSize);
    petVisible.checked = values.petVisible ?? true;
    savedPetSkin = values.petSkin ?? 'black';
    petSkin.value = savedPetSkin;
    petVisible.disabled = petSkin.disabled = petSize.disabled = false;
    get('reduce-motion').disabled=false;
    get('reduce-motion').checked=!!values.petReducedMotion;
    updatePass();
    petSettingsFeedback('');
  } catch {
    petSettingsFeedback(t('暂时无法读取桌宠设置。请确认后台正在运行，再重新打开此项。'), true);
  }
});

async function changePetSize(value) {
  if (savedPetSize === undefined) return;
  pendingPetSize = value;
  showPetSize(value);
  if (savingPetSize) return;
  savingPetSize = true;
  try {
    while (pendingPetSize !== undefined) {
      const next = pendingPetSize;
      pendingPetSize = undefined;
      if (next === savedPetSize) continue;
      try {
        const content = await saveSetting('petScale', next);
        savedPetSize = content.petScale;
        petSettingsFeedback('');
      } catch {
        if (pendingPetSize === undefined && Number(petSize.value) === next) showPetSize(savedPetSize);
        petSettingsFeedback(t('无法保存桌宠大小，请重试。'), true);
      }
    }
  } finally {
    savingPetSize = false;
  }
}

async function changePetOption(key, value) {
  savingPetOptions = true;
  petVisible.disabled = petSkin.disabled = true;
  try {
    const values = await saveSetting(key, value);
    savedPetSkin = values.petSkin ?? 'black';
    petVisible.checked = values.petVisible ?? true;
    petSettingsFeedback('');
  } catch {
    if (key === 'petVisible') petVisible.checked = snapshot.petVisible ?? !value;
    petSettingsFeedback(t('无法保存桌宠设置，请重试。'), true);
  } finally {
    petSkin.value = savedPetSkin;
    petVisible.disabled = petSkin.disabled = false;
    savingPetOptions = false;
    updatePass(key==='petSkin' && savedPetSkin===value);
  }
}

petVisible.addEventListener('change', () => void changePetOption('petVisible', petVisible.checked));
petSkin.addEventListener('change', () => void changePetOption('petSkin', petSkin.value));
petSize.addEventListener('input', () => showPetSize(petSize.value));
petSize.addEventListener('change', () => void changePetSize(Number(petSize.value)));
petSizeReset.addEventListener('click', () => void changePetSize(100));

async function loadSettings() {
  if (updatingSettings) return;
  try {
    showPreferences(await readSettings());
    settingsFeedback('');
  } catch {
    settingsFeedback(t('无法读取本机共享设置。请确认后台正在运行。'), true);
  }
}

async function changeSetting(key, value) {
  if (!preferences || updatingSettings) return;
  updatingSettings = true;
  const controls = [...settingsFields.querySelectorAll('input, button:not([data-page])')].filter((control) => !control.disabled);
  for (const control of controls) control.disabled = true;
  settingsFeedback(key === 'receiveDirectory' && value !== null ? t('正在检测目录能否写入…') : t('正在保存…'));
  try {
    showPreferences(await saveSetting(key, value), key === 'receiveDirectory');
    settingsFeedback(key === 'receiveDirectory' ? (value ? t('已保存收件目录。') : t('已停用默认收件。')) : t('已更新剪贴板设置。'));
  } catch (error) {
    showPreferences(preferences, false);
    settingsFeedback({
      'invalid-setting': t('请输入本机目录的完整路径。'),
      missing: t('找不到此目录。请检查路径。'),
      'not-folder': t('此路径指向文件。请选择目录。'),
      permission: t('此目录不可写。请选择其他目录。'),
      'read-only': t('此位置只读。请选择可写目录。'),
      full: t('此位置空间不足。请选择其他目录。'),
    }[error.message] ?? t('无法保存设置。请检查本机后台后重试。'), true);
  } finally {
    for (const control of controls) control.disabled = false;
    folderDisable.disabled = !preferences.receiveDirectory;
    updatingSettings = false;
    renderClipboardHistory(snapshot.clipboardHistory, snapshot.controller);
  }
}

settings.addEventListener('toggle', async () => {
  if (!settings.open) return;
  await loadSettings();
  if (settings.open && document.activeElement === diagnosticFolder && !settingsFields.hidden) folder.focus();
});
for (const toggle of toggles) toggle.addEventListener('change', () => void changeSetting(toggle.dataset.setting, toggle.checked));
get('clipboard-history-settings').addEventListener('submit', async (event) => {
  event.preventDefault();
  const capacity = get('clipboard-history-capacity');
  const value = Number(capacity.value);
  if (!capacity.disabled && value !== snapshot.clipboardHistory?.capacity) await changeSetting('clipboardHistoryCapacity', value);
});
get('receive-folder-form').addEventListener('submit', (event) => {
  event.preventDefault();
  void changeSetting('receiveDirectory', folder.value);
});
folderDisable.addEventListener('click', () => void changeSetting('receiveDirectory', null));

const diagnostics = get('diagnostics');
const diagnosticCheck = get('diagnostic-check');
const copyLog = get('diagnostic-copy');
// Associate each displayed row with its approved summary. Never export the
// whole DOM, event payload, connection endpoints or clipboard state.
const logRows = new WeakMap();
const handoffHistory = get('handoff-history');
// Keep local clock labels in the UI. Use an unambiguous UTC day and millisecond
// timestamp for every copied event, including events from the previous day.
function utcStamp(ms) {
  if (!Number.isSafeInteger(ms) || ms <= 0 || ms > 8640000000000000) return '';
  return new Date(ms).toISOString().replace('T',' ').replace('Z',' UTC');
}
function logEvent(row, label, at, ...parts) {
  const stamp = utcStamp(at);
  if (stamp) logRows.set(row,[label,stamp,...parts].join(' · '));
}
function localEventTime(ms) {
  const date = new Date(ms);
  return date.toDateString() === new Date().toDateString() ? date.toLocaleTimeString(locale,{hour12:false})
    : date.toLocaleString(locale,{hour12:false});
}
let inputSummary, lastCheck = '', readFailed = false, resetCopyLabel, copying = false;
function diagnosticSummary() {
  const version = document.querySelector('[data-app-version]').textContent;
  const system = snapshot.platform === 'mac' ? 'macOS' : snapshot.platform === 'windows' ? 'Windows' : '';
  const header = ['MouseRoam ' + version, system, utcStamp(Date.now())];
  const lines = [header.filter(Boolean).join(' · '), t('连接与自检'), inputSummary];
  if (readFailed) lines.push(t('暂时无法读取诊断。请核对本机后台。'));
  else {
    for (const row of get('diagnostic-rows').children) lines.push(logRows.get(row));
    lines.push(lastCheck);
  }
  return lines.filter(Boolean).join('\n');
}
copyLog.addEventListener('click', async () => {
  if (copyLog.disabled || copying || !diagnostics.open || location.hash !== '#diagnostics') return;
  clearTimeout(resetCopyLabel);
  copyLog.disabled = copying = true;
  copyLog.textContent = t('复制日志');
  let copied = false;
  try { copied = await copyDiagnosticText(diagnosticSummary()); }
  catch { /* Do not initiate a second write on a missing acknowledgement. */ }
  copyLog.disabled = copying = false;
  copyLog.textContent = copied ? t('已复制') : t('复制失败，请重试');
  resetCopyLabel = setTimeout(() => { copyLog.textContent = t('复制日志'); }, 2200);
});
const recoverButton = get('input-recover');
const restartButton = get('input-restart');
let submittingRecovery = false;
function renderRecovery(state) {
  const result = state.recovery;
  const unavailable = ['starting','stopped'].includes(state.connection);
  const running = Boolean(result?.running || submittingRecovery);
  const problem = state.inputHeld || (result && ['timeout','unavailable'].includes(result.local));
  const label = unavailable ? t('后台不可用') : running ? t('处理中') : state.inputHeld ? t('有按键未松开')
    : problem ? t('待检查') : state.paused || state.peerPaused ? t('已暂停') : state.locked ? t('已锁定')
    : state.connection==='online' ? t('在线') : t('仅本机');
  write('input-health', label);
  get('input-health').dataset.tone = !running && problem ? 'failed' : label===t('在线') ? 'ready' : '';
  recoverButton.disabled = restartButton.disabled = running || unavailable;
  restartButton.hidden = !result || result.running;
  let summary;
  let message = t('恢复时双方回到本机。未放下的拖拽会取消，已开始的传输继续。');
  if (unavailable) message = t('请检查本机后台是否已启动。');
  else if (running) message = result?.action==='restart' ? t('正在重启本机键鼠服务…') : t('正在核对按键和控制状态…');
  else if (state.inputHeld) message = t('请松开键盘和鼠标按键。若仍无法跨屏，可恢复键鼠控制。');
  else if (problem) message = t('本机未能确认恢复。请解锁桌面后重试，或重启本机键鼠服务。');
  else if (result) {
    const local = result.local==='held' ? t('当时有按键按住，已保留按键保护') :
      result.action==='restart' ? t('本机键鼠服务已重启') : t('本机已恢复');
    const peer = {held:t('对端仍有按键按住'),clear:t('对端已恢复'),timeout:t('对端未确认，请在对端自检'),unavailable:t('对端输入暂不可用，请检查对端桌面')};
    const detail = [local,peer[result.peer]].filter(Boolean).join(' · ');
    message = localEventTime(result.at)+' · '+detail;
    summary = utcStamp(result.at)+' · '+detail;
  }
  write('input-result', message);
  inputSummary = [t('键鼠控制'), label, (result || problem) && (summary || message)].filter(Boolean).join(' · ');
}
async function recoverInput(action) {
  if (submittingRecovery || snapshot.recovery?.running) return;
  submittingRecovery = true;
  renderRecovery(snapshot);
  let error;
  try {
    const response = await fetch('/input-control', {method:'POST',
      headers:{'Content-Type':'application/json','X-CrossScreen-Diagnostics':'1'},body:JSON.stringify({action})});
    if (!response.ok) error = response.status===409 ? t('正在恢复，请稍候。') : t('键鼠服务暂不可用，请检查本机后台。');
  } catch { error = t('未能提交恢复请求，请检查本机后台。'); }
  finally {
    submittingRecovery = false;
    renderRecovery(snapshot);
    if (error) write('input-result', error);
  }
}
recoverButton.addEventListener('click', () => recoverInput('recover'));
restartButton.addEventListener('click', () => recoverInput('restart'));
const diagnosticFolder = get('diagnostic-folder');
const diagnosticManual = get('diagnostic-manual');
const diagnosticPermission = get('diagnostic-permission');
const inputPermission = get('input-permission');
const inputPermissionButton = get('input-permission-settings');
let inputPermissionReason;
let receiveNeedsAttention = false;
let permissionNeedsAttention = false;

function renderInputPermission(platform, input) {
  const reason = platform === 'mac' && ['input-monitoring','accessibility','permission'].includes(input)
    ? input : undefined;
  if (reason !== inputPermissionReason) {
    inputPermissionReason = reason;
    write('input-permission-message', '');
    write('diagnostic-permission-message', '');
  }
  inputPermission.hidden = !reason;
  inputPermissionButton.hidden = !reason || reason === 'permission';
  if (!reason) return;
  // A permission failure can arrive before the disconnect or while the
  // transport is still online. It must not invite a new pairing or handoff.
  write('input-permission-detail', reason === 'permission'
    ? t('请检查 Mac 的「输入监控」和「辅助功能」权限，无需重新配对。')
    : t('请为 MouseRoam 开启「{0}」权限，无需重新配对。', reason === 'accessibility' ? t('辅助功能') : t('输入监控')));
  write('focus-summary',t('键鼠在本机'));
  for (const id of ['guidance','offline-management','handoff-link','first-layout','join']) get(id).hidden=true;
}

function updateDiagnosticActions() {
  diagnosticFolder.hidden = !receiveNeedsAttention;
  diagnosticPermission.hidden = snapshot.platform !== 'mac' || !permissionNeedsAttention;
  if (diagnosticPermission.hidden) write('diagnostic-permission-message', '');
  diagnosticManual.hidden = joinPanel.hidden || joinActions.hidden
    || !['not-found', 'unavailable', 'failed'].includes(snapshot.join?.phase);
}

diagnosticFolder.addEventListener('click', async () => {
  diagnosticFolder.focus();
  if (!settings.open) {
    location.hash='settings';
    return;
  }
  if (settingsFields.hidden) await loadSettings();
  if (settings.open && !settingsFields.hidden) folder.focus();
});
diagnosticManual.addEventListener('click', () => { location.hash = 'join'; });
async function openPermissionSettings(button, message) {
  if (button.hidden || button.disabled || snapshot.platform !== 'mac') return;
  const reason = inputPermissionReason;
  button.disabled = true;
  write(message, '');
  try {
    const response = await fetch('/diagnostics/permission', { method: 'POST', headers: { 'X-CrossScreen-Diagnostics': '1' } });
    if (!response.ok) throw new Error();
    if (!button.hidden && inputPermissionReason === reason)
      write(message, t('授权后会自动复查。若仍无法切屏，请重新打开 MouseRoam。'));
  } catch {
    if (!button.hidden && inputPermissionReason === reason)
      write(message, reason === 'accessibility' || reason === 'input-monitoring'
        ? diagnosticRows.adapter[1][reason][1] : t('无法打开设置。请按输入适配器一栏的路径手动检查。'));
  } finally { button.disabled = false; }
}
diagnosticPermission.addEventListener('click', () => openPermissionSettings(diagnosticPermission,'diagnostic-permission-message'));
inputPermissionButton.addEventListener('click', () => openPermissionSettings(inputPermissionButton,'input-permission-message'));
const diagnosticRows = {
  network: [t('局域网'), {
    unchecked:[t('待检测'),t('点击下方按钮检测本机网络。')], 'local-only':[t('仅本机'),t('当前为本机回环连接。')],
    available:[t('已就绪'),t('本机有可用的局域网地址。'),'ready'], permission:[t('访问受限'),t('请检查系统局域网权限。')],
    'no-lan-address':[t('未发现局域网'),t('请检查有线网络或 Wi-Fi。')], unconfirmed:[t('无法确认'),t('请检查本地网络授权与连接。')],
  }],
  discovery: [t('设备发现'), {
    unchecked:[t('待检测'),t('检测已配对设备的响应。')], connected:[t('已连接'),t('已有经过验证的连接。'),'ready'],
    advertising:[t('等待连接'),t('本机已开启发现服务。')],found:[t('收到响应'),t('已找到匹配的设备，连接后仍需核验身份。')],
    'not-found':[t('未发现'),t('请检查设备是否在线，也可手动连接。')],unavailable:[t('暂不可用'),t('请先完成配对并检查网络权限。')],
  }],
  reachability: [t('对端可达性'), {
    unchecked:[t('待检测'),t('等待连接结果。')],connected:[t('已连接'),t('加密会话已建立。'),'ready'],
    responded:[t('已响应'),t('收到网络响应，尚未确认连接。')],refused:[t('连接被拒绝'),t('检查对端应用是否启动。')],
    'timed-out':[t('连接超时'),t('检查两端网络与防火墙。')],unreachable:[t('无法访问'),t('请检查局域网及设备地址。')],
    unconfirmed:[t('无法确认'),t('当前没有足够的连接信息。')],
  }],
  adapter: [t('输入适配器'), {
    starting: [t('正在启动'), t('等待输入适配器回应。')], ready: [t('已就绪'), t('本机输入适配器已回应。'), 'ready'],
    'input-monitoring': [t('缺少输入监控权限'), t('在「系统设置 › 隐私与安全性 › 输入监控」中开启 MouseRoam 的权限。'), 'failed'],
    accessibility: [t('缺少辅助功能权限'), t('在「系统设置 › 隐私与安全性 › 辅助功能」中开启 MouseRoam 的权限。'), 'failed'],
    permission: [t('权限受限'), t('确认适配器在已解锁的用户桌面运行，并核对输入权限。'), 'failed'],
    missing: [t('找不到适配器'), t('请确认 MouseRoam 安装完整。'), 'failed'],
    failed: [t('未能启动或已退出'), t('查看本机后台日志，核对输入权限和桌面会话。'), 'failed'],
    stopped: [t('已停止'), t('修复相关异常后重新启动后台。')],
  }],
  subnet: [t('本机网段'), {
    'awaiting-host': [t('等待选择主机'), t('可以重新查找已配对的主机，也可手动输入 IP。')],
    loopback: [t('本机回环'), t('127.0.0.1 只用于本机联调。双机连接用主机的局域网 IPv4。')],
    'local-address': [t('本机地址匹配'), t('主机配置的 IPv4 属于本机网络接口。'), 'ready'],
    'on-link': [t('同一 IPv4 网段'), t('目标地址落在一个本机接口的子网内。'), 'ready'],
    routed: [t('不同 IPv4 网段'), t('连接可能需要局域网路由。请核对 IP、网段和访客网络隔离。')],
    'address-unavailable': [t('主机地址已变化'), t('配置的 IPv4 当前不属于本机接口。请用本机局域网 IPv4 重新启动。'), 'failed'],
    'no-lan-address': [t('未见局域网 IPv4'), t('核对 Wi-Fi、网线或 VPN 连接。'), 'failed'],
    'invalid-address': [t('地址格式无效'), t('请核对启动参数里的局域网 IPv4。'), 'failed'],
  }],
  transport: [t('服务端口'), {
    waiting: [t('等待启动'), t('输入适配器就绪后才启动局域网连接。')],
    listening: [t('正在监听'), t('等待对侧连接配置的 IPv4 和端口。')],
    connecting: [t('正在连接'), t('正在尝试联系主机。')],
    reached: [t('端口已有连接'), t('请同时查看配对验证结果。'), 'ready'],
    disconnected: [t('连接已中断'), t('对侧可能退出、锁屏或切换网络。等待重连。')],
    'not-listening': [t('连接被拒绝'), t('请核对主机是否运行，IP 和端口是否一致。'), 'failed'],
    'timed-out': [t('没有及时响应'), t('超时可能来自主机休眠、防火墙或网络隔离。请核对主机与网络。'), 'failed'],
    unreachable: [t('目标地址不可达'), t('核对设备是否同网、网段路由和主机 IP。'), 'failed'],
    'invalid-port': [t('端口无效'), t('请使用 1024 至 65535 之间的端口。'), 'failed'],
    'port-in-use': [t('端口被占用'), t('检查已有共享进程，或两端改用同一个空闲端口。'), 'failed'],
    'address-unavailable': [t('地址不可用'), t('核对启动时使用的本机或主机 IPv4。'), 'failed'],
    permission: [t('网络访问受限'), t('检查当前进程的网络权限以及该端口的访问规则。'), 'failed'],
    protocol: [t('会话协议异常'), t('核对两端软件版本和目标端口。'), 'failed'],
    failed: [t('连接未建立'), t('检查目标地址、端口和后台日志。'), 'failed'],
  }],
  pairing: [t('TLS 配对'), {
    waiting: [t('等待验证'), t('建立端口连接后验证配对。')],
    verified: [t('已验证'), t('最近一次配对验证通过。'), 'ready'],
    expired: [t('证书过期'), t('核对系统时间，并重新生成配对材料。'), 'failed'],
    'not-yet-valid': [t('证书尚未生效'), t('核对两台设备的系统时间。'), 'failed'],
    untrusted: [t('证书不匹配'), t('确认使用当前主机为这次配对生成的文件。'), 'failed'],
    rejected: [t('配对被拒绝'), t('确认两端使用同一套配对文件，再重新连接。'), 'failed'],
    invalid: [t('配对文件无法读取'), t('核对配对文件是否存在、完整，且与设备角色一致。'), 'failed'],
    failed: [t('握手未完成'), t('核对主机、端口、两端软件版本和配对文件。'), 'failed'],
  }],
  receive: [t('默认收件目录'), {
    'not-configured': [t('未配置'), t('接收从菜单发来的文件需要配置本机收件目录。拖拽或粘贴可使用明确选中的目录。')],
    unchecked: [t('等待检测'), t('点击下方按钮验证默认目录能否写入。')],
    ready: [t('可写入'), t('已完成临时文件写入，并清理检测文件。'), 'ready'],
    missing: [t('目录不存在'), t('核对收件路径或重新选择目标目录。'), 'failed'],
    'not-folder': [t('路径不是目录'), t('请改用一个已存在的文件夹。'), 'failed'],
    permission: [t('缺少访问权限'), t('请选用当前账号可写的目录，或检查该目录权限。'), 'failed'],
    full: [t('空间不足'), t('请释放空间或改用其他目录。'), 'failed'],
    'read-only': [t('磁盘只读'), t('请改用可写的目录或磁盘。'), 'failed'],
    'cleanup-failed': [t('检测文件未清理'), t('检查收件目录是否允许删除本机创建的临时文件。'), 'failed'],
    failed: [t('写入检查未通过'), t('检查目录、磁盘和当前账号的访问权限。'), 'failed'],
  }],
};

const dragMessages = new Map([
  ['direct', t('目标已直接接收')],
  ['preparing', t('已松手，开始准备文件')],
  ['cancelled', t('已取消拖放')],
  ['no-release', t('未检测到有效松手，未准备文件')],
  ['unknown-target', t('无法确认落点，请改用复制粘贴')],
  ['partial', t('目标已尝试取件，请检查文件是否完整')],
  ['unavailable', t('接力不可用，请检查连接和权限')],
  ['full', t('已保留 10 批，请先取走或移除一批')],
  ['rejected', t('未接收，可换个位置重试')],
  ['accepted', t('目标已接收拖出的文件')],
]);

function renderDragCheck() {
  get('diagnostic-drag')?.remove();
  const check = snapshot.dragCheck;
  const message = dragMessages.get(check?.reason);
  if (!message || !Number.isSafeInteger(check.at)) return;
  const age = Date.now() - check.at;
  if (age < 0 || age >= 600_000) return;
  const row = document.createElement('div');
  const title = document.createElement('dt');
  const info = document.createElement('dd');
  row.id = 'diagnostic-drag';
  title.textContent = t('最近文件拖放');
  info.textContent = [new Date(check.at).toLocaleTimeString(locale,{hour12:false}),message].join(' · ');
  logEvent(row,title.textContent,check.at,message);
  row.append(title,info);
  get('diagnostic-rows').append(row);
}

const pasteMessages = new Map([
  ['preparing', t('正在准备附件…')],
  ['failed', t('附件准备失败，请重新复制普通文件后再试。')],
  ['ready', t('附件已就绪，请在目标位置粘贴。')],
  ['excluded', t('当前应用使用系统粘贴。')],
  ['changed', t('复制内容或连接已变化，已取消准备。')],
  ['source', t('文件不可用，请重新复制')],
  ['limit', t('文件数量或大小超限')],
  ['space', t('收件磁盘空间不足')],
  ['attachment-limit', t('附件最多 16 项，共 1 GiB')],
]);

const pasteHintMessages = new Map([
  ['pet', t('桌宠气泡已显示')],
  ['pointer', t('鼠标旁气泡已显示')],
  ['missed', t('气泡未显示')],
  ['unconfirmed', t('未能确认气泡是否显示')],
]);

const inputHintMessages = new Map([
  ['pet', t('已在桌宠旁绘制提示')],
  ['pointer', t('已在鼠标旁绘制提示')],
  ['missed', t('气泡未显示')],
  ['busy', t('正在处理文件，提示已暂缓')],
  ['covered', t('提示可能被前台窗口遮挡')],
  ['unconfirmed', t('未能确认气泡是否显示')],
]);

const locatorSources = new Map([
  ['local', t('本机扩展屏')],
  ['remote', t('从其他电脑切入')],
  ['return', t('返回本机')],
  ['startup', t('启动时')],
]);
const locatorResults = new Map([
  ['shown', t('动画已开始')],
  ['completed', t('动画已完整播放')],
  ['interrupted', t('动画提前收起')],
  ['recovered', t('恢复后播放完成')],
  ['disabled', t('开关已关闭')],
  ['drag', t('拖动中，已跳过')],
  ['cancelled', t('显示前已取消')],
  ['asset', t('动画资源加载失败')],
  ['window', t('动画窗口不可用')],
  ['layer', t('动画窗口置顶失败')],
  ['draw', t('动画绘制失败')],
  ['position', t('无法确定指针位置')],
  ['timeout', t('显示超时')],
  ['init', t('动画初始化失败')],
]);

function renderLocatorCheck() {
  const row = get('diagnostic-locator');
  const check = snapshot.cursorLocator;
  const source = locatorSources.get(check?.source);
  const result = locatorResults.get(check?.result);
  const date = Number.isSafeInteger(check?.at) && check.at > 0 ? new Date(check.at) : null;
  if (!source || !result || !Number.isFinite(date?.getTime())) {
    write('locator-result', t('暂无记录。请从另一台电脑或另一块屏幕移入鼠标。'));
    logRows.delete(row);
    return;
  }
  const time = date.toLocaleTimeString(locale,{hour12:false});
  write('locator-result', [time, source, result].join(' · '));
  logEvent(row,t('最近跨屏找鼠标'),check.at,source,result);
}

// Only render the local timestamp and a known result, never the raw event.
function renderPasteCheck() {
  get('diagnostic-paste')?.remove();
  const check = snapshot.pasteCheck;
  const message = pasteMessages.get(check?.reason);
  if (!message || !Number.isSafeInteger(check.at)) return;
  const age = Date.now() - check.at;
  if (age < 0 || age >= 10 * 60_000) return;
  const row = document.createElement('div');
  const title = document.createElement('dt');
  const info = document.createElement('dd');
  row.id = 'diagnostic-paste';
  title.textContent = t('最近文件粘贴');
  const parts = [new Date(check.at).toLocaleTimeString(locale,{hour12:false}),message];
  if (pasteHintMessages.has(check.hint)) parts.push(pasteHintMessages.get(check.hint));
  if (Number.isSafeInteger(check.elapsedMs) && check.elapsedMs >= 0 && check.elapsedMs <= 310000)
    parts.push(check.elapsedMs + ' ms');
  info.textContent = parts.join(' · ');
  logEvent(row,title.textContent,check.at,...parts.slice(1));
  row.append(title,info);
  get('diagnostic-rows').append(row);
}

let pointerLinkEpoch = 0;
function clearPointerLink() {
  ++pointerLinkEpoch;
  get('diagnostic-pointer')?.remove();
  get('diagnostic-fallback')?.remove();
}

function fallbackRow({lastFallback, fallbacks}) {
  if (!Number.isSafeInteger(fallbacks) || fallbacks < 1 || !utcStamp(lastFallback?.at)) return;
  const reason = new Map([
    ['timeout',t('UDP 响应超时')], ['blocked',t('UDP 不可用')],
    ['no-reply',t('未及时收到 UDP 探测回复')], ['no-probe',t('未及时收到对端 UDP 探测')]
  ]).get(lastFallback.reason);
  if (!reason) return;
  const row = document.createElement('div');
  row.id = 'diagnostic-fallback';
  const title = document.createElement('dt'), info = document.createElement('dd');
  title.textContent = t('上次回退到 TCP');
  info.textContent = [localEventTime(lastFallback.at),reason].join(' · ');
  logEvent(row,title.textContent,lastFallback.at,reason);
  row.append(title,info);
  return row;
}

function pointerLinkRow({transport,reason,rttMs,jitterMs,fallbacks}) {
  const row = document.createElement('div');
  const title = document.createElement('dt'), info = document.createElement('dd');
  const status = document.createElement('strong');
  row.id = 'diagnostic-pointer';
  title.textContent = t('指针移动通道');
  status.textContent = transport === 'probing' ? t('正在探测 UDP') : transport === 'udp' ? 'UDP' : 'TCP';
  const reasons = {
    blocked:t('UDP 不可用'), timeout:t('UDP 响应超时'),
    legacy:t('双方未协商 UDP'), disabled:t('UDP 已停用'), degraded:t('UDP 连接不稳定'),
  };
  const parts = [];
  if (reasons[reason]) parts.push(reasons[reason]);
  if (rttMs !== undefined) parts.push(t('往返时间 {0} ms',rttMs));
  if (jitterMs !== undefined) parts.push(t('抖动 {0} ms',jitterMs));
  if (fallbacks || transport === 'udp') parts.push(t('回退到 TCP {0} 次',fallbacks));
  const counter = n => n === undefined || (Number.isSafeInteger(n) && n >= 0 && n < 1e10);
  if ([rttMs,jitterMs,fallbacks].every(counter))
    logRows.set(row, [title.textContent,status.textContent,...parts].join(' · '));
  if (rttMs !== undefined || jitterMs !== undefined) parts.push(t('网络探测值不代表端到端输入延迟。'));
  info.append(status,document.createTextNode(parts.join(' · ')));
  row.append(title,info);
  return row;
}

const handoffReasons = {
    'edge-key-held':t('触边时本机检测到键盘按键按住'),
    'edge-button-held':t('触边时本机检测到鼠标键按住，未识别文件拖拽'),
    'edge-policy':t('当前切屏方式、全屏或指定应用限制了推边'),
    'edge-hook-idle':t('已收到鼠标移动，但系统鼠标钩子近期没有响应'),
    'elevated-input':t('管理员窗口限制输入，请按 Alt + Tab 切换窗口后重试'),
    'input-denied':t('未能发送键鼠操作，请重试'),
    'pointer-placement':t('Windows 指针未就位，请重试'),
    'source-reclaimed':t('切屏后检测到本机指针移动，已返回本机'),
    'input-unavailable':t('暂时无法确认键鼠按键状态'),
    'desktop-locked':t('本机已锁屏，未接收控制'),
    'display-dark':t('尚未确认屏幕已亮'),
    'peer-locked':t('对方电脑已锁屏，请先解锁'),
    'peer-dark':t('对方屏幕未亮，请稍后再推一次'),
    'input-resumed':t('已恢复键鼠输入'),
    'local-state-repaired':t('已清除本机残留的按键状态'),
    'local-button-repaired':t('已清除本机残留的鼠标按住状态'),
    'local-input-held':t('本机键鼠仍按住，已拒绝交接'),
    'layout-mismatch':t('两端屏幕方向未对齐或布局同步中'),
    'no-seam':t('落点不在可切换的屏幕接缝内'),
    'drag-not-ready':t('拖拽文件尚未就绪'),
    'takeover-guard':t('本机仍在切屏保护期，请稍后重试'),
    'control-sending':t('本机正在控制另一台电脑'),
    'handoff-pending':t('本机正在切换控制，等待确认'),
    'local-paused':t('本机已暂停键鼠共享'),
    'peer-paused':t('对端已暂停键鼠共享'),
    'control-locked':t('控制已锁定在本机屏幕'),
    'peer-offline':t('对端连接已断开'),
    'control-busy':t('当前控制被占用、锁定或暂停'),
    'source-retreat':t('光标已离开边缘，取消交接'),
    'source-timeout':t('对侧未及时确认交接'),
    'source-input-held':t('交接期间按键状态改变'),
    'source-cancel':t('本机取消了交接'),
    'peer-return':t('对侧未接手，请查看对侧自检')
};
function handoffParts(check) {
  if (!utcStamp(check?.at) || !Object.hasOwn(handoffReasons,check.reason)) return;
  const parts = [handoffReasons[check.reason]];
  if (check.elevated === true) parts.push(t('管理员窗口在前台'));
  if (inputHintMessages.has(check.hint)) parts.push(inputHintMessages.get(check.hint));
  return parts;
}

function renderHandoffRows(rows, history) {
  // The event stream can update the latest reason or its bubble while a
  // diagnostics request is outstanding. Never count the same refusal twice.
  const entries = Array.isArray(history) ? history.slice(0,10) : [];
  const live = snapshot.handoffCheck;
  if (live && (!entries.length || live.at >= entries[0].at)) entries.unshift(live);
  const recent = [];
  for (const check of entries) {
    const parts = handoffParts(check);
    if (parts && !recent.some(item => item.at === check.at)) recent.push({at:check.at,parts});
    if (recent.length === 10) break;
  }
  const [latest,...previous] = recent;
  const list = handoffHistory.querySelector('ol');
  handoffHistory.hidden = !previous.length;
  if (!previous.length) handoffHistory.open = false;
  handoffHistory.querySelector('summary').textContent = t('更早的切屏记录（{0}）',previous.length);
  const earlier = previous.map(({at,parts}) => [localEventTime(at),...parts].join(' · '));
  if (list.children.length !== earlier.length || earlier.some((line,i) => list.children[i].textContent !== line))
    list.replaceChildren(...earlier.map(line => {
      const item = document.createElement('li');
      item.textContent = line;
      return item;
    }));

  function add(label, entry, extra = []) {
    const row = document.createElement('div');
    const title = document.createElement('dt'), info = document.createElement('dd');
    title.textContent = label;
    info.textContent = entry ? [localEventTime(entry.at),...entry.parts].join(' · ') : t('暂无切屏受阻记录');
    const lines = [entry ? [label,utcStamp(entry.at),...entry.parts].join(' · ') : label+' · '+info.textContent];
    if (extra.length) {
      lines.push(t('更早的切屏记录（{0}）',extra.length));
      for (const {at,parts} of extra) lines.push([utcStamp(at),...parts].join(' · '));
    }
    logRows.set(row,lines.join('\n'));
    row.append(title,info);
    rows.push(row);
  }
  if (latest || snapshot.platform === 'windows') add(t('上次切屏诊断'),latest,previous);
  const recovery = snapshot.handoffRecovery;
  const parts = handoffParts(recovery);
  if (parts) add(t('最近输入恢复'),{at:recovery.at,parts});
}

let checking = false;
let requestVersion = 0;
let stopDiagnosticPoll;

async function loadDiagnostics(run = false) {
  const version = ++requestVersion;
  const epoch = pointerLinkEpoch;
  if (run) {
    checking = true;
    diagnosticCheck.disabled = true;
    write('diagnostic-message', t('正在检测…'));
  }
  try {
    const response = await fetch(run ? '/diagnostics/check' : '/diagnostics', run
      ? { method: 'POST', headers: { 'X-CrossScreen-Diagnostics': '1' } } : undefined);
    if (!response.ok) throw new Error('diagnostics unavailable');
    const state = await response.json();
    if (version !== requestVersion) return;
    permissionNeedsAttention = ['accessibility', 'input-monitoring'].includes(state.adapter);
    receiveNeedsAttention = Boolean(state.receive && !['ready', 'unchecked'].includes(state.receive));
    updateDiagnosticActions();
    const rows = Object.entries(diagnosticRows).map(([check, [label, outcomes]]) => {
      const routed = check === 'subnet' && state.subnet === 'routed' &&
        state.reachability === 'connected' && snapshot.connection === 'online' && !snapshot.group;
      const [title, help, tone] = routed ? [t('跨网段已连接'),t('两台电脑位于不同 IPv4 网段，当前可正常通信。'),'ready']
        : outcomes[state[check]] ?? [t('等待状态'), t('没有收到这一项的检测结果。')];
      const row = document.createElement('div');
      const name = document.createElement('dt');
      const summary = document.createElement('dd');
      const status = document.createElement('strong');
      name.textContent = label;
      status.textContent = title;
      if (tone) summary.dataset.tone = tone;
      summary.append(status, document.createTextNode(help));
      logRows.set(row, label + ' · ' + title);
      row.append(name, summary);
      return row;
    });
    if (state.pointerLink && epoch === pointerLinkEpoch && snapshot.connection === 'online' && !snapshot.group) {
      const last = fallbackRow(state.pointerLink);
      if (last) rows.unshift(last);
      rows.unshift(pointerLinkRow(state.pointerLink));
    }
    rows.push(get('diagnostic-locator'));
    if (state.motion && Array.isArray(state.motion.values) && state.motion.values.length === 6 &&
        state.motion.values.every(n => Number.isSafeInteger(n) && n >= 0 && n < 1e10)) {
      const {source,values,at} = state.motion;
      const row = document.createElement('div');
      const title = document.createElement('dt'), info = document.createElement('dd');
      const [a,b,c,d,e,f] = values;
      const ms = us => (us/1000).toFixed(2)+' ms';
      title.textContent = source === 'win' ? 'WinInput' : 'MacInput';
      const measurement = (source === 'win'
        ? 'Raw '+a+' · Hook '+b+' · Fallback '+c+' · Qmax '+d+' · Wait max '+ms(e)+' · Write max '+ms(f)
        : 'N '+a+' · ≥50 ms '+b+' · Gap max '+ms(c)+' · Main max '+ms(d)+' · Post max '+ms(e));
      info.textContent = localEventTime(at)+' · '+measurement;
      logEvent(row,title.textContent,at,measurement);
      row.append(title,info);
      rows.push(row);
    }
    if (snapshot.displayCheck) {
      const {at,reason} = snapshot.displayCheck;
      const row = document.createElement('div');
      const title = document.createElement('dt'), info = document.createElement('dd');
      title.textContent = t('最近本机亮屏');
      const result = {requested:t('已请求亮屏'),lit:t('系统已报告亮屏'),failed:t('亮屏请求失败'),unconfirmed:t('尚未确认屏幕已亮')};
      info.textContent = [localEventTime(at),result[reason]].join(' · ');
      logEvent(row,title.textContent,at,result[reason]);
      row.append(title,info);
      rows.push(row);
    }
    renderHandoffRows(rows,state.handoffHistory);
    get('diagnostic-rows').replaceChildren(...rows);
    renderDragCheck();
    renderPasteCheck();
    const checkedAt = state.checkedAt ? new Date(state.checkedAt) : null;
    lastCheck = checkedAt ? t('上次检测 {0}',utcStamp(checkedAt.getTime())) : '';
    readFailed = false;
    write('diagnostic-message', checkedAt ? t('上次检测 {0}',checkedAt.toLocaleString(locale, {hour12:false})) : '');
  } catch {
    if (version === requestVersion) {
      readFailed = true;
      handoffHistory.hidden = true;
      clearPointerLink();
      write('diagnostic-message', t('暂时无法读取诊断。请核对本机后台。'));
    }
  } finally {
    if (run) {
      checking = false;
      diagnosticCheck.disabled = false;
    }
    if (version === requestVersion && !copying) copyLog.disabled = false;
  }
}

diagnostics.addEventListener('toggle', () => {
  stopDiagnosticPoll?.();
  stopDiagnosticPoll = undefined;
  clearPointerLink();
  if (!diagnostics.open) return;
  copyLog.disabled = true;
  renderLocatorCheck();
  renderDragCheck();
  renderPasteCheck();
  const tick = () => { if (!checking) void loadDiagnostics(); };
  // A tray deep link can open the panel just before WebView becomes visible.
  if (document.hidden) tick();
  stopDiagnosticPoll = pollVisible(tick);
});
diagnosticCheck.addEventListener('click', () => { if (!checking) void loadDiagnostics(true); });

var groupSignature, groupCodeTimer, codeUsed, movingDevice;
function clearInvitation() {
  clearTimeout(groupCodeTimer);
  write('group-code','');
  get('group-sharing').hidden=true;
}
async function groupAction(action,to,origin,layoutRevision) {
  const feedback=['invite','jump'].includes(action)?'group-feedback':'group-message';
  write(feedback,'');
  if (action==='invite') {
    clearInvitation();
    write('group-scope',sharingNotice(snapshot));
    get('group-sharing').hidden=false;
  }
  try {
    const response=await fetch('/group',{method:'POST',headers:{'Content-Type':'application/json','X-CrossScreen-Group':'1'},
      body:JSON.stringify({action,to,origin,layoutRevision})});
    const reply=await response.json();
    if (!response.ok) throw new Error(reply.reason);
    if (action==='invite') {
      if (get('group-sharing').hidden) return;
      write('group-code',reply.address+'  ·  '+reply.code+t('  ·  5 分钟有效'));
      clearTimeout(groupCodeTimer);
      groupCodeTimer=setTimeout(()=>write('group-code',t('连接码已过期，请重新添加。')),reply.validForMs);
    }
    if (action==='target') settingsFeedback(to ? t('下次仅发送到所选设备。') : t('已恢复同桌共享。'));
  } catch(error) {
    const message=error.message==='full'?t('当前在线设备已满，请等有空位后再试。'):error.message==='busy'?t('布局正在更新，请稍后重试。'):t('操作未完成，请检查连接和设备权限。');
    if (action==='target') settingsFeedback(message,true);
    else write(feedback,message);
  }
}
function groupControls() {
  const id=get('group-control').value;
  get('group-handoff').disabled=!snapshot.group?.devices.some(p=>p.id===id && p.online);
  get('group-remove').hidden=snapshot.group?.self!=='hub'||!id||id==='first'||id==='hub';
}
let accessSignature='',accessRevision=0;
const accessFields=['control','text','files'];
async function loadAccess(rule){
  const revision=++accessRevision;
  const id=get('access-device').value;
  const fields=accessFields.map(name=>get('access-'+name));
  const frozen=snapshot.group?.isolated;
  fields.forEach(field=>field.disabled=true);
  write('access-note','');
  try{
    const response=await fetch('/access',{method:'POST',headers:{'Content-Type':'application/json','X-CrossScreen-Settings':'1'},
      body:JSON.stringify({id,rule})});
    if(!response.ok)throw Error();
    const data=await response.json();
    if(revision!==accessRevision)return;
    fields.forEach((field,i)=>{field.checked=data[accessFields[i]];field.disabled=!!frozen;});
    write('access-note',frozen?t('管理员离线，权限暂时只读。'):rule===undefined?'':t('设备权限已更新。'));
  }catch{
    if(revision!==accessRevision)return;
    if(rule!==undefined)await loadAccess();
    write('access-note',t('无法保存权限，请重试。'));
  }
}
function renderAccess(){
  const g=snapshot.group;
  const options=g?g.devices.filter(d=>d.id!==g.self):snapshot.trust?.phase==='trusted'?
    [{id:snapshot.role==='host'?'first':'hub',name:get('peer-name').textContent}]:[];
  get('peer-permissions').hidden=!options.length;
  const signature=JSON.stringify([options.map(d=>[d.id,d.name]),g?.isolated,snapshot.connection]);
  if(signature===accessSignature)return;
  accessSignature=signature;
  accessRevision++;
  const picker=get('access-device'),selected=picker.value;
  picker.replaceChildren(...options.map(d=>new Option(d.name,d.id)));
  if(options.some(d=>d.id===selected))picker.value=selected;
  if(options.length)void loadAccess();
}
get('access-device').onchange=()=>void loadAccess();
for(const name of accessFields)get('access-'+name).onchange=()=>{
  const rule=accessFields.reduce((n,key,i)=>n+(get('access-'+key).checked?1<<i:0),0);
  void loadAccess(rule);
};
function canPlace(g) {
  return !!g && !g.isolated && !g.paused && (g.free || g.self===g.owner);
}
function renderGroup(g) {
  const host=snapshot.role==='host' && snapshot.trust?.phase==='trusted';
  const editable=!!g && g.owner===g.self && !g.paused;
  get('group-enroll').hidden=!host || (!g && snapshot.controller?.owner!=='local');
  get('group-add').disabled=!!g && g.devices.filter(p=>p.online).length>=8;
  get('group-add').textContent=get('group-add').disabled?t('8 台已满，等待空位'):t('＋ 添加设备');
  if (get('group-enroll').hidden || codeUsed!==snapshot.groupCodeUsed) {
    codeUsed=snapshot.groupCodeUsed;
    clearInvitation();
  }
  if (!get('group-sharing').hidden) write('group-scope',sharingNotice(snapshot));
  get('screens').hidden=!!g;
  get('layout').hidden=!!g;
  const layoutPanel=get(g?'group-settings':'layout');
  if(get('spaces').parentElement!==layoutPanel)layoutPanel.append(get('spaces'));
  for (const id of ['group-settings','group-devices','group-copy']) get(id).hidden=!g;
  if (!g) { get('group-actions').hidden=true; groupSignature=''; return; }
  get('controller-settings').hidden=true;
  get('trust-actions').hidden=true;

  get('group-actions').hidden=!editable && g.self!=='hub';
  get('group-handoff').hidden=!editable || g.free;
  get('group-mode').hidden=g.self!=='hub';
  write('group-mode',g.free?t('固定主控'):t('启用自由控制'));
  write('management-note',g.free?t('自由控制下，所有在线成员都可调整布局。仅管理员可移除其他成员。'):editable?t('选择要交接或管理的设备。'):t('仅当前主控可交接。'));
  get('join').hidden=true;
  const count=g.devices.filter(d=>d.online).length;
  const current=g.devices.find(d=>d.id===g.focus);
  write('connection',count+t(' 台在线'));
  write('focus-summary',g.paused?t('主控离线，共享已暂停。'):snapshot.paused?t('已暂停共享'):
    g.focus===g.self?t('键鼠在本机'):t('键鼠在 ')+(current?.name??t('主控')));
  get('guidance').hidden=false;
  write('guidance',g.isolated?(g.authorizedUntil?t('可离线协作至 {0}',new Date(g.authorizedUntil).toLocaleString(locale)):t('管理员离线，授权有效期内可继续协作。')):g.free?t('自由控制 · 点击在线设备切换，目标本机操作优先。'):editable?t('点击在线设备卡片切换控制。'):t('仅当前主控可切换设备。'));
  write('group-layout-help',g.isolated?t('管理员离线，布局暂时只读。'):canPlace(g)?t('拖动设备，自动吸附'):t('布局由当前主控管理。'));
  write('group-message',t(snapshot.groupError) || (g.waiting?t('正在等待传输结束，完成后自动交接。'):''));
  const key=JSON.stringify([g,snapshot.paused]);
  if (key===groupSignature) return;
  groupSignature=key;
  const selected=get('group-control').value;
  get('group-control').replaceChildren();
  get('group-target').replaceChildren(new Option(t('同桌共享'),''));
  const cards=g.devices.map((d,i)=>{
    const label=(d.online ? (g.devices.filter(p=>p.online).indexOf(d)+1)+' · ' : '')+d.name;
    if (d.id!==g.self) {
      get('group-control').add(new Option(label+(d.online?'':t('（离线）')),d.id));
      if (d.online || d.id===g.target) get('group-target').add(new Option(label+(d.online?'':t('（离线）')),d.id));
    }
    const card=document.createElement('button');
    card.className='device';
    card.type='button';
    card.disabled=(!editable && !g.free) || !d.online || g.focus===d.id;
    card.dataset.online=String(d.online);
    card.dataset.offline=String(!d.online);
    card.dataset.active=String(!g.paused && !snapshot.paused && g.focus===d.id);
    card.addEventListener('click',()=>void groupAction('jump',d.id));
    const copy=document.createElement('div');
    copy.className='device-copy';
    for (const [tag,cls,value] of [
      ['h2','',d.name],['span','device-badge',[d.id===g.self?t('本机'):'',d.id==='hub'?t('管理员'):'',d.id===g.coordinator?t('协调节点'):'',!g.free && d.id===g.owner?t('主控'):'',
        !d.online?t('离线'):d.id===g.focus && !g.paused && !snapshot.paused?t('当前控制'):t('在线')].filter(Boolean).join(' · ')],
      ['code','device-address',d.ip??'']]) {
      const item=document.createElement(tag);
      item.className=cls; item.textContent=value; copy.append(item);
    }
    card.append(deviceArt(d.name,d.form),copy);
    return card;
  });
  get('group-devices').replaceChildren(...cards);
  if (g.devices.some(d=>d.id===selected && d.id!==g.self)) get('group-control').value=selected;
  get('group-target').value=g.target??'';
  groupControls();
  drawGroupLayout();
}

function drawGroupLayout() {
  const g=snapshot.group, area=get('group-layout');
  if (!g || !area.clientWidth || movingDevice) return;
  const all=g.devices.flatMap(d=>d.screens.map(([x,y,w,h])=>[x+d.origin[0],y+d.origin[1],w,h]));
  const bounds=screenBounds(all);
  const scale=Math.min((area.clientWidth-24)/bounds.width,(area.clientHeight-20)/bounds.height,area.clientHeight*.68/Math.max(...all.map(r=>r[3])));
  if (scale<=0) return;
  const left=(area.clientWidth-bounds.width*scale)/2-bounds.left*scale;
  const top=(area.clientHeight-bounds.height*scale)/2-bounds.top*scale;
  area.replaceChildren();
  g.devices.forEach((d,i)=>{
    const button=document.createElement('button'), rect=screenBounds(d.screens);
    button.type='button';
    button.className=!d.online?'offline':d.id===g.focus?'active':'';
    button.title=(i+1)+' · '+d.name;
    button.setAttribute('aria-label', d.online ? button.title : t('{0} · 离线', button.title));
    button.disabled=!canPlace(g);
    button.style.left=left+(d.origin[0]+rect.left)*scale+'px';
    button.style.top=top+(d.origin[1]+rect.top)*scale+'px';
    button.style.width=rect.width*scale+'px';
    button.style.height=rect.height*scale+'px';
    const intersects=g.devices.some(other=>{
      if (other===d) return false;
      const box=screenBounds(other.screens);
      const [x,y]=other.origin.map((n,i)=>n-d.origin[i]);
      return box.left+x<rect.right && box.right+x>rect.left && box.top+y<rect.bottom && box.bottom+y>rect.top;
    });
    drawWorkstation(button,{...d,offline:!d.online,owner:!g.free && g.owner===d.id},!!area.closest('.enlarged')||intersects,scale);
    button.onpointerdown=e=>{
      if (button.disabled || movingDevice || e.button!==0 || !e.isPrimary) return;
      movingDevice=button;
      button.setPointerCapture(e.pointerId);
      let next=d.origin;
      button.onpointermove=event=>{
        const dx=Math.round((event.clientX-e.clientX)/scale),dy=Math.round((event.clientY-e.clientY)/scale);
        if(event.pointerId!==e.pointerId) return;
        const raw=[d.origin[0]+dx,d.origin[1]+dy];
        next=snapOrigin(d,g.devices,raw,scale);
        button.classList.toggle('invalid',!next);
        button.classList.toggle('snapped',!!next && next!==raw);
        const point=next??raw;
        button.style.transform='translate('+(point[0]-d.origin[0])*scale+'px,'+(point[1]-d.origin[1])*scale+'px)';
      };
      button.onlostpointercapture=()=>{
        movingDevice=null;
        button.onpointermove=null;
        drawGroupLayout();
      };
      button.onpointerup=event=>{
        const box=area.getBoundingClientRect();
        if(event.pointerId!==e.pointerId || event.clientX<box.left || event.clientX>box.right ||
          event.clientY<box.top || event.clientY>box.bottom || movingDevice!==button) return;
        if(next && next.some((v,i)=>v!==d.origin[i]) && g.owner===snapshot.group?.owner && canPlace(snapshot.group))
          void groupAction('place',d.id,next,g.layoutRevision);
      };
    };
    area.append(button);
    if (canRemoveMember(g,d.id)) {
      const remove=document.createElement('button');
      remove.className='layout-remove';
      remove.type='button';
      remove.textContent='−';
      remove.title=t('移除「{0}」',d.name);
      remove.setAttribute('aria-label',remove.title);
      remove.onclick=()=>confirmMemberRemoval(d.id);
      area.append(remove);
      positionRemoval(remove,button);
    }
  });
}
new ResizeObserver(drawGroupLayout).observe(get('group-layout'));
get('group-add').onclick=()=>void groupAction('invite');
get('group-control').onchange=groupControls;
get('group-mode').onclick=()=>void groupAction(snapshot.group.free?'fixed':'free');
get('group-handoff').onclick=()=>void groupAction('handoff',get('group-control').value);
get('group-target').onchange=e=>void groupAction('target',e.target.value);
function canRemoveMember(g,id) {
  return g?.self==='hub' && id!==g.owner && id!=='first' && id!=='hub' && g.devices.some(d=>d.id===id);
}
function confirmMemberRemoval(id) {
  const g=snapshot.group;
  if(!canRemoveMember(g,id)) return;
  const dialog=get('remove-member');
  dialog.dataset.id=id;
  dialog.querySelector('h2').textContent=t('移除「{0}」？',g.devices.find(d=>d.id===id).name);
  dialog.returnValue='';
  dialog.showModal();
}
get('group-remove').onclick=()=>confirmMemberRemoval(get('group-control').value);
get('remove-member').onclose=e=>{
  const id=e.target.dataset.id;
  if (e.target.returnValue==='remove' && canRemoveMember(snapshot.group,id)) void groupAction('remove',id);
};
const policyFields={'edge-policy':'edgePolicy','cursor-locator':'cursorLocator','convert-editing':'convertEditing','block-fullscreen':'blockFullscreen'};
let policyLoaded = false;
function showPolicy(data){
  policyLoaded = true;
  get('edge-policy').value=String(data.edgePolicy??0);
  get('cursor-locator').checked=data.cursorLocator!==false;
  get('cursor-locator').disabled=false;
  get('convert-editing').checked=data.convertEditing!==false;
  get('block-fullscreen').checked=!!data.blockFullscreen;
  get('excluded-apps').value=(data.excludedApps??[]).join('，');
}
for (const [id,key] of Object.entries(policyFields)) {
  const field=get(id);
  field.onchange=async()=>{
    field.disabled=true;
    try {
      await saveSetting(key,id==='edge-policy'?Number(field.value):field.checked);
      write('policy-message',t('已保存到本机。'));
    } catch {
      await readSettings().then(showPolicy).catch(()=>{});
      write('policy-message',t('保存失败，请检查本机连接。'));
    } finally {field.disabled=false;}
  };
}
get('save-exclusions').onclick=async()=>{
  const apps=[...new Set(get('excluded-apps').value.split(/[,，]/).map(v=>v.trim()).filter(Boolean))];
  try{
    await saveSetting('excludedApps',apps);
    get('excluded-apps').value=apps.join('，');
    write('policy-message',apps.length?t('已保存应用名单。'):t('已清空应用名单。'));
  }catch{write('policy-message',t('保存失败，请使用简短的应用名，不要输入路径。'));}
};
get('save-desk').onclick=async()=>{
  try{
    await saveSetting('deskName',get('desk-name').value.trim());
    write('desk-note',t('已保存。跨桌面关闭推边与自动复制。'));
  }catch{write('desk-note',t('保存失败，请检查桌面名称。'));}
};
// A delayed initial response must not overwrite a newer local switch selection.
readSettings().then(data=>{get('desk-name').value=data.deskName??'';if (!policyLoaded) showPolicy(data);}).catch(()=>{});

function deviceArt(name, form) {
  const art=document.createElement('i');
  art.className='hardware';
  art.setAttribute('aria-hidden','true');
  art.dataset.form=knownForms.has(form) ? form :
    /mini|mac studio/i.test(name) ? 'mini' : /macbook|mac/i.test(name) ? 'book' :
    /laptop|surface|thinkpad|notebook|笔记本/i.test(name) ? 'laptop' : 'tower';
  return art;
}

function drawWorkstation(container,device,expanded,scale) {
  const {screens,name,offline,owner,info}=device;
  const form = knownForms.has(device.form) ? device.form :
    !screens.length || offline ? 'monitor' : deviceArt(name).dataset.form;
  const {tiles,mode,closed}=screens.length ? workstation(screens,form,info) : {tiles:[]};
  const bounds=screens.length && screenBounds(screens);
  const summary=[name,mode,offline?t('离线'):owner?t('主控'):''].filter(Boolean).join(' · ');
  container.replaceChildren();
  const make=(tag,style,parent)=>{
    const el=document.createElement(tag);
    el.className=style;
    parent.append(el);
    return el;
  };
  const addTitle=(parent,label,badge)=>{
    const header=make('strong','station-title',parent);
    make('b','station-name',header).textContent=label;
    if (badge) make('small',offline?'station-offline':'station-mode',header).textContent=badge;
  };
  const card=expanded?null:make('span','station-card',container);
  if(card) {
    card.title=summary;
    addTitle(card,name,offline?t('离线'):[mode,owner?t('主控'):''].filter(Boolean).join(' · '));
  }
  const stage=card && make('div','station-stage',card);
  if (!tiles.length) {
    const art=make('div','station-art',stage);
    art.append(deviceArt(name,form));
    return;
  }
  for (const [i,part] of tiles.entries()) {
    const tile=make(expanded?'span':'div',expanded?'station-screen':'station-part',stage??container);
    const label=part.art==='book'||part.art==='laptop'?t('内建屏'):t('显示器 ')+(i+1);
    const [, , width, height] = (device.resolutions ?? screens)[i];
    const resolution = width+' × '+height;
    tile.title=summary+' · '+label+' · '+resolution;
    const px=(n,axis)=>expanded?n*scale+'px':100*n/bounds[axis]+'%';
    Object.assign(tile.style,{left:px(part.x-bounds.left,'width'),top:px(part.y-bounds.top,'height'),
      width:px(part.w,'width'),height:px(part.h,'height')});
    if(expanded) addTitle(tile,i===0?name:label,offline?t('离线'):i===0?(owner?t('主控'):mode):'');
    const art=make('div','station-art',tile);
    if(part.mirror) {
      art.classList.add('mirrored');
      art.append(deviceArt(name,'monitor'));
    }
    art.append(deviceArt(name,part.art));
    if(closed && i===0) { art.classList.add('external-only'); make('i','closed-book',art); }
    if(expanded) make('small','resolution',tile).textContent=resolution;
  }
}

function updateDeviceArt() {
  for (const [el,side] of [[local,'local'],[peer,'peer']]) {
    const form=snapshot.screens?.[side+'Form'];
    const title=get(side+'-name').textContent;
    const key=JSON.stringify([form,title]);
    if (el.dataset.art!==key) {
      el.querySelector('svg,.hardware').replaceWith(deviceArt(title,form));
      el.dataset.art=key;
    }
  }
}

function refreshGrid() {
  if(snapshot.group) drawGroupLayout();
  else renderScreenGroups(snapshot.screens,snapshot.edge,layoutPeer.hidden,snapshot.layout?.offset);
}

function collapseGrid() {
  for (const panel of document.querySelectorAll('.enlarged')) {
    panel.classList.remove('enlarged');
    panel.querySelector('.expand-grid').textContent=t('展开');
    panel.querySelector('.expand-grid').setAttribute('aria-expanded','false');
  }
}
for(const button of document.querySelectorAll('.expand-grid')) {
  button.onclick=()=>{
    const expanded=button.closest('section').classList.toggle('enlarged');
    button.textContent=expanded?t('收起'):t('展开');
    button.setAttribute('aria-expanded',String(expanded));
    refreshGrid();
  };
}
document.addEventListener('keydown',e=>{
  if(e.key==='Escape' && !document.querySelector('dialog[open]')) {
    if(movingDevice) movingDevice.onlostpointercapture();
    else {collapseGrid(); refreshGrid();}
  }
});

const employees=[
  ['Mo','Chief Mouse Officer'],['Toast','Office Operations'],['Ash','Tech Lead'],
  ['Bean','Account Manager'],['Lumi','Design Director'],['Oreo','Intern'],
  ['Mochi','Office Manager'],['Dash','Transfer Specialist'],['Tiger','Security Lead']
];
function portraitPosition(element,i) {
  element.style.backgroundPosition=(i%3*50)+'% '+(Math.floor(i/3)*50)+'%';
}
function updatePass(animate=false) {
  const i=Math.max(0,petSkin.selectedIndex);
  for (const field of ['pet-name','staff-name']) write(field,employees[i][0]);
  for (const field of ['duty','staff-duty']) {
    write(field,petVisible.checked?t('值班中'):t('休息中'));
    get(field).classList.toggle('resting',!petVisible.checked);
  }
  write('pet-job',employees[i][1]);
  write('staff-id','MR-00'+(i+1));
  for (const el of document.querySelectorAll('.portrait')) {
    if(animate && el.closest('.pass') && !get('reduce-motion').checked && !matchMedia('(prefers-reduced-motion: reduce)').matches) {
      const old=el.cloneNode();
      old.classList.add('leaving');
      el.before(old);
      const movement=old.animate([{transform:'translateX(0)'},{transform:'translateX(-22%)',offset:.35},
        {transform:'translateX(-22%)',offset:.64},{transform:'translateX(-80%)',opacity:0}],{duration:820});
      movement.onfinish=()=>old.remove();
      el.animate([{transform:'translateX(88%)',opacity:0},{transform:'translateX(25%)',offset:.35,opacity:1},
        {transform:'translateX(25%)',offset:.64},{transform:'translateX(0)'}],{duration:820});
    }
    if(!el.classList.contains('leaving')) portraitPosition(el,i);
  }
  for (const [n,button] of [...get('coats').children].entries()) {
    button.setAttribute('aria-pressed',String(i===n));
    button.disabled=petSkin.disabled;
  }
}
let jumpData, editingTarget='', jumpSignature='', stopJump=()=>{};
function renderJumpTargets(){
  const select=get('jump-device');
  const peers=[...get('access-device').options];
  const signature=JSON.stringify(peers.map(o=>[o.text,o.value]));
  if(signature===jumpSignature)return;
  jumpSignature=signature;
  stopJump();
  const previous=select.value;
  select.replaceChildren(...peers.map(o=>new Option(o.text,o.value)));
  if(peers.some(o=>o.value===previous))select.value=previous;
  get('jump-fields').hidden=!peers.length;
  if(location.hash==='#controls')readSettings().then(data=>displayJumpKeys(data.jumpKeys)).catch(()=>{get('jump-fields').disabled=true;});
}
function displayJumpKeys(data=jumpData){
  jumpData=data;
  get('jump-fields').disabled=!data?.scope;
  const entry=data?.keys.find(row=>row.id===get('jump-device').value);
  write('jump-binding',editingTarget?t('请按下组合键…'):entry?bindingLabels(entry,snapshot.platform).join(' + '):t('未设置'));
  write('jump-edit',editingTarget?t('取消'):t('修改'));
  get('jump-edit').setAttribute('aria-pressed',String(!!editingTarget));
  get('jump-clear').hidden=!!editingTarget || !entry;
  get('jump-device').disabled=!!editingTarget;
}
let currentBinding = defaultBinding();
let recording = false, recordingTimer;
let recordingRequest = Promise.resolve();
function drawBinding() {
  const keys=get('history-keys');
  keys.replaceChildren();
  if (recording && !editingTarget) { keys.textContent=t('请按下组合键…'); return; }
  for (const label of bindingLabels(currentBinding,snapshot.platform)) {
    if (keys.childElementCount) keys.append(' + ');
    const key=document.createElement('kbd');
    key.textContent=label;
    keys.append(key);
  }
}
function displayBinding(binding) {
  currentBinding=binding;
  drawBinding();
  get('take-win-v').checked=binding.winV;
  get('history-fields').disabled=false;
  get('default-binding').hidden=binding.mask===4 && binding.key===25;
}

function initializeMine() {
  get('management').append(get('controller-settings'),get('trust-actions'));
  get('controls').append(get('edge-settings'));
  const shortcuts=document.createElement('form');
  shortcuts.id='hotkey-form';
  shortcuts.innerHTML=`<fieldset id="history-fields" disabled>
    <legend>剪贴板历史</legend>
    <div class="history-chord">
      <span>打开剪贴板历史</span>
      <span id="history-keys" aria-live="polite"></span>
      <button type="button" id="edit-binding" aria-pressed="false">修改</button>
      <button type="button" id="default-binding" hidden>恢复默认</button>
    </div>
    <output role="status"></output>
    <div id="win-history" hidden>
      <label>使用 MouseRoam 替代系统剪贴板历史<input type="checkbox" role="switch" id="take-win-v"></label>
      <p class="supporting-copy">开启后，Win + V 也可打开 MouseRoam 历史。关闭后交还系统，不更改 Windows 设置。</p>
    </div>
  </fieldset>`;
  get('controls').append(shortcuts);
  localize(shortcuts);
  const message=shortcuts.querySelector('output');
  const edit=get('edit-binding');
  const jumpEdit=get('jump-edit');
  function record(active,target='') {
    if (recording===active) return;
    recording=active;
    editingTarget=active?target:'';
    displayJumpKeys();
    write('jump-note','');
    clearTimeout(recordingTimer);
    edit.textContent=active && !editingTarget?t('取消'):t('修改');
    edit.setAttribute('aria-pressed',String(active && !editingTarget));
    get('take-win-v').disabled=active;
    get('default-binding').hidden=active || (currentBinding.mask===4 && currentBinding.key===25);
    message.textContent='';
    if(active)(editingTarget?get('jump-note'):message).textContent=t('请按下修饰键和字母、数字或 F1–F12，按 Esc 取消。');
    drawBinding();
    if(active) recordingTimer=setTimeout(()=>record(false),14000);
    // Serialize start/stop so a quick keypress cannot leave the native shortcut suspended.
    recordingRequest=recordingRequest.then(async()=>{
      const response=await fetch('/clipboard-history',{method:'POST',
        headers:{'Content-Type':'application/json','X-CrossScreen-History':'1'},
        body:JSON.stringify({action:'record',active})});
      if(!response.ok) throw Error();
    }).catch(()=>{
      if(active && recording) {
        record(false);
        message.textContent=t('无法开始录入，请重试。');
      }
    });
  }
  async function setJump(chord) {
    const value={id:editingTarget||get('jump-device').value,scope:jumpData.scope,chord};
    record(false);
    get('jump-fields').disabled=true;
    write('jump-note',t('正在保存…'));
    try {
      await recordingRequest;
      const data=await saveSetting('jumpKeys',value);
      displayJumpKeys(data.jumpKeys);
      write('jump-note',t('已保存'));
    } catch {
      displayJumpKeys();
      write('jump-note',t('保存失败，请重试。'));
    }
  }
  stopJump=()=>{if(editingTarget)record(false);};
  get('jump-device').onchange=()=>{displayJumpKeys();write('jump-note','');};
  jumpEdit.onclick=()=>record(!recording,get('jump-device').value);
  get('jump-clear').onclick=()=>void setJump(null);
  async function commit(value) {
    record(false);
    if(jumpData?.keys.some(row=>row.key===value.key && row.mask===value.mask)){
      message.textContent=t('与其他设备的快捷键冲突');return;
    }
    get('history-fields').disabled=true;
    message.textContent=t('正在保存…');
    try {
      await recordingRequest;
      const data=await saveSetting('historyBinding',value);
      displayBinding(data.historyBinding);
      message.textContent=t('已保存');
    } catch {
      displayBinding(currentBinding);
      message.textContent=t('保存失败，请重试。');
    }
  }
  edit.onclick=()=>record(!recording);
  get('default-binding').onclick=()=>void commit({...defaultBinding(),winV:currentBinding.winV});
  get('take-win-v').onchange=event=>void commit({...currentBinding,winV:event.target.checked});
  shortcuts.onsubmit=event=>event.preventDefault();
  window.addEventListener('blur',()=>record(false));
  window.addEventListener('hashchange',()=>record(false));
  document.addEventListener('pointerdown',event=>{
    if (!(editingTarget?jumpEdit:edit).contains(event.target)) record(false);
  },true);
  document.addEventListener('keydown',event=>{
    if (!recording) return;
    if (event.key==='Tab') { record(false); return; }
    event.preventDefault();
    event.stopImmediatePropagation();
    if (event.key==='Escape') { record(false); return; }
    if (event.repeat || event.isComposing) return;
    const value=recordedBinding(event,currentBinding.winV);
    if (!value) return;
    const error=value.key ? bindingError(value) : t('请使用字母、数字或 F1–F12 作为主键。');
    if(editingTarget){
      const problem=error || jumpError(value,currentBinding,jumpData.keys.filter(row=>row.id!==editingTarget));
      if(problem){write('jump-note',problem);return;}
      void setJump({mask:value.mask,key:value.key});
      return;
    }
    if (error) { message.textContent=error; return; }
    void commit(value);
  },true);
  get('page-devices').querySelector('header').append(get('group-enroll'));
  get('page-devices').querySelector('header').after(get('group-sharing'),get('group-code'));
  const heading=get('page-mine').querySelector('.detail-heading');
  heading.append(get('pet-visible').parentElement);
  for (const [i,option] of [...petSkin.options].entries()) {
    const button=document.createElement('button');
    const face=document.createElement('i');
    portraitPosition(face,i);
    button.type='button';
    button.append(face,option.textContent);
    button.onclick=()=>{
      if(savingPetOptions || petSkin.disabled || petSkin.value===option.value) return;
      petSkin.value=option.value;
      void changePetOption('petSkin',option.value);
    };
    get('coats').append(button);
  }
  get('reduce-motion').onchange=async e=>{
    const input=e.target;
    input.disabled=true;
    try { await saveSetting('petReducedMotion',input.checked); }
    catch {input.checked=!input.checked;petSettingsFeedback(t('无法保存动效设置，请重试。'),true);}
    finally { input.disabled=false; }
  };
  updatePass();
  readSettings().then(values=>{
    if (savingPetOptions || savedPetSize!==undefined) return;
    savedPetSkin=values.petSkin??'black';
    petSkin.value=savedPetSkin;
    petVisible.checked=values.petVisible??true;
    updatePass();
  }).catch(()=>{});
}
initializeMine();
showPage();

function extension(name) {
  return name?.split('.').at(-1)?.toLowerCase() ?? '';
}
function rateLabel(task) {
  const rate=task.bytesPerSecond;
  if(!rate || task.recovering) return '';
  const seconds=Math.ceil((task.total-task.bytes)/rate);
  return '　'+formatBytes(rate)+'/s'+(seconds>0?' · '+t('剩余 {0} 秒',seconds):'');
}
function renderParallel(tasks,currentId,localName,connection) {
  const panel=get('parallel-tasks');
  const online=connection!=='stopped';
  write('active-count',!online?t('后台已离线'):tasks.length?t('进行中 · {0}',tasks.length):t('本次运行'));
  const retained=new Set();
  for(const task of tasks) {
    if(task.id===currentId) continue;
    let row=[...panel.children].find(el=>el.dataset.task===task.id);
    if(!row) {
      row=transferTask.cloneNode(true);
      row.removeAttribute('id');
      row.dataset.task=task.id;
      for(const el of row.querySelectorAll('[id]')) {
        el.dataset.field=el.id.slice(9);
        el.removeAttribute('id');
      }
      row.querySelector('[data-field=percent]').className='amount';
      const cancel=row.querySelector('button');
      cancel.disabled=false;
      cancel.onclick=async()=>{
        cancel.disabled=true;
        try {
          const response=await fetch('/transfer/cancel',{method:'POST',
            headers:{'Content-Type':'application/json','X-CrossScreen-Transfer':'1'},body:JSON.stringify({id:task.id})});
          if(!response.ok) throw Error();
        } catch { row.querySelector('[data-field=message]').textContent=t('未能取消，请重试。'); }
        finally {cancel.disabled=false;}
      };
      row.querySelector('[data-field=message]').textContent='';
      panel.append(row);
    }
    retained.add(row);
    row.hidden=false;
    row.dataset.ext=extension(task.name);
    row.dataset.state=task.state;
    const field=name=>row.querySelector('[data-field="'+name+'"]');
    field('name').textContent=transferName(task);
    field('direction').textContent=transferDirection(task,localName,task.peerName??t('对侧设备'));
    field('state').textContent=!online?t('已中断'):task.recovering?t('正在恢复传输'):
      ({preparing:t('正在准备文件'),waiting:t('等待接收确认'),sending:t('正在发送'),receiving:t('正在接收'),placing:t('正在保存')})[task.state];
    const progress=field('progress');
    progress.hidden=!online;
    progress.removeAttribute('aria-valuetext');
    const measured=task.total>0 && task.bytes>=0 && ['sending','receiving'].includes(task.state);
    field('bytes').hidden=field('percent').hidden=!measured;
    if(measured) {
      progress.max=task.total;
      progress.value=task.bytes;
      field('percent').textContent=Math.floor(progress.position*100)+'%';
      field('bytes').textContent=formatBytes(task.bytes)+' / '+formatBytes(task.total)+rateLabel(task);
    } else progress.removeAttribute('value');
    field('cancel').hidden=!online;
    field('retry').hidden=field('reveal').hidden=true;
  }
  for(const row of [...panel.children]) if(!retained.has(row)) row.remove();
}
