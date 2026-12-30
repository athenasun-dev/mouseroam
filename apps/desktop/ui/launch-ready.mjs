// SPDX-License-Identifier: MPL-2.0
// Keep the native cover until the first complete layout has had a paint opportunity.
// An occluded or minimized web view can pause animation frames, so bound the wait.
export async function revealContent(failed = false, page = globalThis) {
  const handler = page.webkit?.messageHandlers?.launch ?? page.chrome?.webview;
  if (!handler) return;
  if (failed) { handler.postMessage('launch-error'); return; }
  let timer;
  const deadline = new Promise(resolve => { timer = page.setTimeout(resolve, 900); });
  const assets = ['/dawn.jpg','/mo.png','/hardware.png'].map(async path => {
    const image = new page.Image();
    image.src = path;
    await image.decode();
    return image;
  });
  const painted = Promise.allSettled([...assets, page.document.fonts?.ready]).then(() =>
    new Promise(resolve => page.requestAnimationFrame(() => page.requestAnimationFrame(() => resolve()))));
  await Promise.race([painted, deadline]);
  page.clearTimeout(timer);
  handler.postMessage('content-ready');
}

// The desktop host acknowledges one ordinary clipboard write. Never retry
// through a second API: that could consume a one-shot privacy choice twice.
export function copyDiagnosticText(text, page = globalThis) {
  const handler = page.webkit?.messageHandlers?.launch ?? page.chrome?.webview;
  if (!handler?.postMessage || typeof text !== 'string' || text.length > 8192 ||
      text.includes('\0') || !text.includes('\n') || !text.startsWith('MouseRoam v')) return Promise.resolve(false);
  const id = Array.from(page.crypto.getRandomValues(new Uint8Array(8)),
    n => n.toString(16).padStart(2, '0')).join('');
  return new Promise(resolve => {
    const event = 'mouseroam-diagnostic-copy';
    const reply = ({detail}) => { if (detail?.id === id) finish(detail.ok === true); };
    function finish(ok) {
      page.clearTimeout(timer);
      page.removeEventListener(event, reply);
      resolve(ok);
    }
    const timer = page.setTimeout(() => finish(false), 3000);
    page.addEventListener(event, reply);
    try { handler.postMessage('diagnostic-copy:' + id + ':' + text); }
    catch { finish(false); }
  });
}

// Login is per system user. Only the app window owns the registration and
// reports its state. Never fall back to a workspace preference or a local URL.
export function loginItemBridge(render, page = globalThis) {
  const replies = new Set(['off','on','approval','stale','unsupported','error']);
  let state, pending, timeout;
  function finish(result) {
    if (!pending) return;
    page.clearTimeout(timeout);
    state = result;
    pending = false;
    render(state);
  }
  page.addEventListener('mouseroam-login', event => {
    if (replies.has(event.detail)) finish(event.detail);
  });
  function request(command) {
    if (pending) return;
    const handler = page.webkit?.messageHandlers?.launch ?? page.chrome?.webview;
    if (!handler?.postMessage) {
      state = 'desktop';
      render(state);
      return;
    }
    pending = true;
    render(command === 'login-get' ? 'reading' : 'saving', state);
    timeout = page.setTimeout(() => finish('error'), 8000);
    try { handler.postMessage(command); }
    catch { finish('error'); }
  }
  return {
    read: () => request('login-get'),
    enable() {
      if (state === 'off' || state === 'stale') request('login-on');
    },
    disable() {
      if (state === 'on' || state === 'stale' || state === 'approval') request('login-off');
    }
  };
}

// A workspace change can also reload the page directly into the main view.
// Restore only a same-document fragment and never an arbitrary stored URL.
export function restoreSetupDestination() {
  const hash = history.state?.setupDestination;
  if (location.hash === '#general' && typeof hash === 'string' && (!hash || hash.startsWith('#'))) {
    history.replaceState(null, '', location.pathname + hash);
  }
}

// Setup and the main view share one control, independent of the session and network.
export function mountLoginItem(t) {
  const get = id => document.getElementById(id);
  const loginToggle = get('login-item');
  const loginMessages = {
    reading: t('正在读取状态'),
    saving: t('正在保存…'),
    desktop: t('请在 MouseRoam 桌面应用中设置。'),
    unsupported: t('当前系统不支持开机自动启动。'),
    approval: t('请在系统设置中允许 MouseRoam 在登录时启动。'),
    stale: t('启动项指向其他位置的 MouseRoam。'),
    error: t('无法确认开机自动启动状态。请重试。')
  };
  const loginItem = loginItemBridge((state, previous) => {
    const busy = state === 'reading' || state === 'saving';
    const shown = busy ? previous : state;
    loginToggle.hidden = shown !== 'off' && shown !== 'on';
    loginToggle.disabled = loginToggle.hidden || busy;
    loginToggle.checked = shown === 'on';
    get('login-state').textContent = loginMessages[state] ?? '';
    get('login-state').dataset.error = String(state === 'error');
    get('login-retry').hidden = state !== 'error';
    get('login-replace').hidden = state !== 'stale';
    get('login-remove').hidden = state !== 'stale' && state !== 'approval';
    get('login-actions').hidden = !['error','stale','approval'].includes(state);
  });
  loginToggle.addEventListener('change', () => loginToggle.checked ? loginItem.enable() : loginItem.disable());
  get('login-retry').addEventListener('click', loginItem.read);
  get('login-replace').addEventListener('click', loginItem.enable);
  get('login-remove').addEventListener('click', loginItem.disable);
  return loginItem;
}
