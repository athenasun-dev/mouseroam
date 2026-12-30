// SPDX-License-Identifier: MPL-2.0
import { validJumpKeys } from './device-shortcuts.mjs';
import { bindingError } from './ui/history-shortcut.mjs';
import { displayInfo, validScreens } from './ui/layout-geometry.mjs';
import { randomUUID } from 'node:crypto';
import { lstat, mkdir, open, readFile, rename, unlink } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { checkDirectory } from './diagnostics.mjs';
import { validHistoryCapacity } from './clipboard-history.mjs';
import { isPetSkin } from './pet-state.mjs';
import { isEdge, isOffset } from './layout.mjs';

const clipboardKeys = new Set(['textClipboard', 'imageClipboard', 'fileClipboard']);
const fingerprintPattern = /^[a-f0-9]{64}$/;
const validFingerprint = (value) => typeof value === 'string' && fingerprintPattern.test(value);

export function preferencesPath() {
  const account = homedir();
  const locations = {
    darwin: join(account, 'Library', 'Application Support'),
    win32: process.env.LOCALAPPDATA || join(account, 'AppData', 'Local'),
  };
  const root = locations[process.platform] ?? (process.env.XDG_CONFIG_HOME || join(account, '.config'));
  return join(root, 'CrossScreen', 'settings.json');
}

function validValue(key, value) {
  if (key === 'macLockBinding') return value === null || validFingerprint(value);
  if (clipboardKeys.has(key) || /^(?:text|image|file)Clipboard(?:Send|Receive|History)$/.test(key)) return typeof value === 'boolean';
  if (key === 'clipboardFileRefs') return value === null || (value
    && typeof value.epoch === 'string' && /^[a-f0-9]{32}$/.test(value.epoch)
    && Array.isArray(value.entries) && value.entries.length <= 30
    && value.entries.every((entry) => typeof entry?.id === 'string' && /^[a-f0-9]{32}$/.test(entry.id)
      && Array.isArray(entry.paths) && entry.paths.length >= 1 && entry.paths.length <= 64
      && entry.paths.every((path) => typeof path === 'string' && path.length <= 4096 && isAbsolute(path) && !path.includes('\0'))));
  if (key === 'petVisible' || key === 'petReducedMotion') return typeof value === 'boolean';
  if (key === 'petSkin') return isPetSkin(value);
  if (key === 'petScale') return Number.isInteger(value) && value >= 75 && value <= 225 && value % 25 === 0;
  if (key === 'clipboardHistoryCapacity') return validHistoryCapacity(value);
  if (key === 'deviceShortcuts') return validJumpKeys(value);
  if (key === 'historyBinding') return !bindingError(value);
  if (key === 'clipboardHistoryShortcut') return typeof value === 'string'
    && /^[A-Z]$/.test(value);
  if (key === 'deskName') return typeof value==='string' && value.length<=32 && value===value.trim() && !/[\x00-\x1f]/.test(value);
  if (key === 'edgePolicy') return [0,1,2,3,4,5].includes(value);
  if (key === 'convertEditing' || key === 'blockFullscreen' || key === 'cursorLocator') return typeof value==='boolean';
  if (key === 'excludedApps') return Array.isArray(value) && value.length<=24
    && value.every(app=>typeof app==='string' && app.length>0 && app.length<=128
      && app===app.trim() && !/[\x00-\x1f\x7f/\\]/.test(app))
    && Buffer.byteLength(value.join('\n'))<=1024;
  if(key==='peerAccess')return value && validFingerprint(value.binding) && value.rules
    && Object.entries(value.rules).length<=64 && Object.entries(value.rules).every(([id,rule])=>
      /^(?:hub|first|[a-f0-9]{32})$/.test(id) && Number.isInteger(rule) && rule>=0 && rule<=7);
  if(key==='meshCache')return typeof value==='string' && value.length<=180000 && /^[A-Za-z0-9+/]*={0,2}$/.test(value);
  if (key === 'groupRegistry') return value && validFingerprint(value.binding)
    && (value.epoch===undefined || (Number.isSafeInteger(value.epoch) && value.epoch>0))
    && (value.withdrawn===undefined || (Array.isArray(value.withdrawn) && value.withdrawn.every(validFingerprint)))
    && Array.isArray(value.members) && value.members.length <= 62
    && value.members.every(m => typeof m?.id==='string' && /^[a-f0-9]{32}$/.test(m.id)
      && validFingerprint(m.verifier) && typeof m.name==='string' && m.name.length<=96)
    && Array.isArray(value.positions) && value.positions.length<=64
    && value.positions.every(p=>Array.isArray(p?.origin) && p.origin.length===2 && p.origin.every(Number.isSafeInteger)
      && validScreens(p.screens) && (p.info===undefined || displayInfo(p.screens,p.info))
      && (p.form===undefined || ['tower','laptop','book','mini'].includes(p.form)));
  if (key === 'layoutProfiles') return Array.isArray(value) && value.length <= 32
    && value.every(profile => validFingerprint(profile?.id) && isEdge(profile.edge) && isOffset(profile.offset)
      && Object.keys(profile).length === 3);
  if (key === 'hostEdge') return isEdge(value);
  if (key === 'hostPlacement') return value && isEdge(value.edge) && isOffset(value.offset)
    && Object.keys(value).length === 2;
  if (key === 'controller') return value && validFingerprint(value.fingerprint)
    && ['host', 'guest'].includes(value.owner) && (Object.keys(value).length === 2 || (typeof value.free==='boolean' && Object.keys(value).length===3));
  return key === 'receiveDirectory' && (value === null || (typeof value === 'string' && value.length <= 4096
    && isAbsolute(value) && !value.includes('\0')));
}

// Only a local IPC command. The list must never be included in device announcements.
export function inputPolicy(values,platform,source) {
  const convert=values.convertEditing!==false && source!==platform;
  const apps=Buffer.from((values.excludedApps??[]).join('\n')).toString('base64')||'-';
  return ['edge-policy',values.edgePolicy??0,Number(convert),Number(!!values.blockFullscreen),apps].join(' ');
}

function reason(code) {
  return Object.assign(new Error('Preference update failed'), { reason: code });
}

export async function openPreferences({ path, defaults, apply, activeShortcuts, platform = process.platform === 'darwin' ? 'mac' : 'windows' }) {
  let saved = {};
  let petSettings;
  let writeable = true;
  let queue = Promise.resolve();
  try {
    const source = JSON.parse(await readFile(path, 'utf8'));
    if (!source || source.version !== 1 || !source.values || Array.isArray(source.values)
      || typeof source.values !== 'object') throw new Error('Unsupported preferences');
    // Read prior four-field bindings without touching the settings file on launch.
    const old = source.values.historyBinding;
    if (typeof old?.tap === 'boolean') {
      const {tap,...binding} = old;
      if (platform === 'windows' && binding.mask === 7 && binding.key === 25) binding.mask = 4;
      source.values.historyBinding = binding;
    }
    saved = Object.fromEntries(Object.entries(source.values).filter(([key, value]) => validValue(key, value)));
  } catch (error) {
    if (error.code !== 'ENOENT') writeable = false;
  }

  const read = () => {
    const values = { ...defaults, ...saved };
    const legacy = saved.clipboardHistoryShortcut;
    if (defaults.historyBinding && !saved.historyBinding && legacy && legacy !== 'V') {
      values.historyBinding = { ...defaults.historyBinding, mask: platform === 'mac' ? 11 : 7,
        key: legacy.charCodeAt(0) - 65 + 4 };
    }
    return values;
  };
  const marker = (id) => `${path}.revoked-${id}`;

  function enqueue(change) {
    const result = queue.then(change);
    queue = result.catch(() => {});
    return result;
  }

  async function update(key, value) {
    if (!validValue(key, value)) throw reason('invalid-setting');
    if (!writeable) throw reason('settings-unavailable');
    if (key === 'receiveDirectory' && value !== null) {
      const result = await checkDirectory(value);
      if (result !== 'ready') throw reason(result);
    }
    if (key==='historyBinding' || key==='deviceShortcuts') {
      const other=read();
      const history=key==='historyBinding'?value:other.historyBinding;
      const targets=key==='deviceShortcuts'?value:other.deviceShortcuts;
      const live=key==='historyBinding' && activeShortcuts?activeShortcuts():targets?.keys;
      if(history && live?.some(k=>k.mask===history.mask && k.key===history.key))throw reason('invalid-setting');
    }
    const next = { ...saved, [key]: value };
    if (!Object.hasOwn(saved, key) || saved[key] !== value) {
      const temporary = `${path}.${randomUUID()}.tmp`;
      let created = false;
      try {
        await mkdir(dirname(path), { recursive: true, mode: 0o700 });
        const file = await open(temporary, 'wx', 0o600);
        created = true;
        try {
          await file.writeFile(JSON.stringify({ version: 1, values: next }) + '\n');
          await file.sync();
        } finally {
          await file.close();
        }
        await rename(temporary, path);
      } catch {
        if (created) await unlink(temporary).catch(() => {});
        throw reason('settings-unavailable');
      }
      saved = next;
      petSettings = undefined;
    }
    apply(key, value);
    return read();
  }

  return {
    read,
    readPet() {
      if (!petSettings) {
        const {petVisible,petScale,petSkin,petReducedMotion} = read();
        petSettings = Object.freeze({petVisible,petScale,petSkin,petReducedMotion});
      }
      return petSettings;
    },
    canPersist: () => writeable,
    async trust(id) {
      if (!writeable || !validFingerprint(id)) return 'unavailable';
      try {
        await lstat(marker(id));
        return 'revoked';
      } catch (error) {
        return error.code === 'ENOENT' ? 'trusted' : 'unavailable';
      }
    },
    async revoke(id) {
      if (!validFingerprint(id)) throw reason('invalid-setting');
      if (!writeable) throw reason('settings-unavailable');
      try {
        await mkdir(dirname(path), { recursive: true, mode: 0o700 });
      } catch {
        throw reason('settings-unavailable');
      }
      try {
        const file = await open(marker(id), 'wx', 0o600);
        try { await file.sync(); } finally { await file.close(); }
      } catch (error) {
        if (error.code !== 'EEXIST') throw reason('settings-unavailable');
      }
    },
    set(key, value, { initialize = false } = {}) {
      return enqueue(() => initialize && Object.hasOwn(saved, key) ? read() : update(key, value));
    },
  };
}
