// SPDX-License-Identifier: MPL-2.0
import { t } from './i18n.mjs';
import { mountWorkspaces, workspaceHeaders } from '/workspaces.mjs';
import { mountLoginItem, restoreSetupDestination, revealContent } from '/launch-ready.mjs';

const fetch = (url,options={}) => globalThis.fetch(url,{...options,mode:'same-origin',redirect:'error',
  headers:{...workspaceHeaders(),...options.headers,...(globalThis.crossScreenSession && {'X-CrossScreen-Session':globalThis.crossScreenSession})}});
mountWorkspaces(fetch);
const form = document.querySelector('#setup-form');
const message = document.querySelector('#setup-message');
const network = document.querySelector('#setup-network');
const address = document.querySelector('#setup-address');
const button = form.querySelector('button');
const general = document.getElementById('general');
const loginItem = mountLoginItem(t);
// Native writes require #general. Preserve the menu/tray destination (for
// example diagnostics) while the user edits this setting before connecting.
general.addEventListener('toggle', () => {
  if (general.open) {
    if (location.hash !== '#general') {
      history.replaceState({setupDestination:location.hash}, '', '#general');
    }
    loginItem.read();
  } else if (location.hash === '#general') {
    restoreSetupDestination();
    if (location.hash === '#general') history.replaceState(null, '', location.pathname);
  }
});
general.open = location.hash === '#general';
window.addEventListener('hashchange', () => { general.open = location.hash === '#general'; });
window.addEventListener('focus', () => { if (general.open) loginItem.read(); });

function openDesktop() {
  restoreSetupDestination();
  location.reload();
}

let addresses = [];
let submitting = false;
function revealSetup(failure = false) {
  document.querySelector('main').hidden = false;
  void revealContent(failure);
}

function updateRole() {
  const isHost = new FormData(form).get('role') === 'host';
  network.hidden = !isHost;
  button.disabled = submitting || (isHost && addresses.length === 0);
  if (!submitting) message.textContent = isHost && !addresses.length
    ? t('尚未找到局域网 IPv4。连接 Wi‑Fi 或网线后重试，或选择接入。')
    : t('一台电脑显示 IP 和连接码，另一台填写后连接。');
}

async function refresh() {
  try {
    const response = await fetch('/desktop/status');
    if (!response.ok) throw new Error();
    const status = await response.json();
    if (status.ready) { openDesktop(); return; }
    if (status.launching || submitting) { setTimeout(refresh, 350); return; }
    const previous = address.value;
    if (addresses.join(',') !== status.addresses.join(',')) {
      addresses = status.addresses;
      address.replaceChildren(...addresses.map((value) => new Option(value, value)));
      if (addresses.includes(previous)) address.value = previous;
    }
    form.hidden = false;
    updateRole();
    if (status.waitingForHostAddress) {
      button.textContent = t('继续连接');
      if (!network.hidden) message.textContent = !addresses.length
        ? t('网络断开，恢复后会自动连接。原配对已保留。')
        : addresses.length > 1 ? t('本机 IP 已变化，请选择局域网地址。原配对已保留。') : t('正在恢复设备连接…');
    }
    if (status.error) message.textContent = t(status.error);
    if (status.waitingForHostAddress || !addresses.length) setTimeout(refresh, 1500);
    revealSetup(status.autoLaunchFailed);
  } catch { message.textContent = t('无法连接本机后台。请重新打开 MouseRoam。'); revealSetup(true); }
}

form.addEventListener('change', updateRole);
form.addEventListener('submit', async (event) => {
  event.preventDefault();
  if (submitting) return;
  const input = Object.fromEntries(new FormData(form));
  submitting = true;
  button.disabled = true;
  message.textContent = t('正在启动后台…');
  try {
    const response = await fetch('/desktop/start', { method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-CrossScreen-Desktop': '1' }, body: JSON.stringify(input) });
    if (response.ok) { openDesktop(); return; }
    message.textContent = t((await response.json()).error) ?? t('无法启动后台，请重试。');
  } catch { message.textContent = t('无法启动后台，请重试。'); }
  finally { submitting = false; button.disabled = false; }
});

void refresh();
