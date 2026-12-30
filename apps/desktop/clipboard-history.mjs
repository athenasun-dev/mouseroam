// SPDX-License-Identifier: MPL-2.0
import { plainPart } from './clipboard-rich.mjs';
import { randomBytes } from 'node:crypto';
import { lstat } from 'node:fs/promises';

const validId = (value) => typeof value === 'string' && /^[a-f0-9]{32}$/.test(value);
const identifier = () => randomBytes(16).toString('hex');
const kinds = new Set(['text', 'image', 'file']);
export const validHistoryCapacity = (value) => Number.isInteger(value) && value >= 1 && value <= 30;
const failure = (reason) => Object.assign(new Error('Clipboard history request failed'), { reason });

export function createClipboardHistory({ send, publish, filters, shareFile, activateRemoteFile, shareMedia,
  savedFiles, saveFiles, saveCapacity, groupFile }) {
  let entries = [];
  let capacity = 10;
  let epoch;
  let lastGroupEpoch;
  let online = false;
  let owner;
  let pending;
  let selection;
  let selectionVersion = 0;
  let restoring;
  let expiry;
  let localFiles = new Map();
  let fileRefsError = false;
  let writingFiles = 0;

  function update() {
    publish({ capacity, online, ...(fileRefsError && { fileRefsError: true }),
      entries: entries.filter(({ kind }) => filters(kind).history)
      .map(({ id, kind, direction, label, available, count }) => ({ id, kind, direction, label,...(count>1 && {count}),
        available: online && available && filters(kind).receive })) });
  }

  function trim() {
    entries = entries.slice(0, capacity);
    update();
  }

  async function available(paths) {
    const present = await Promise.all(paths.map((path) => lstat(path)
      .then((info) => !info.isSymbolicLink() && (info.isFile() || info.isDirectory()), () => false)));
    return present.every(Boolean);
  }

  function remember(id, kind, direction, content, label, count) {
    if (!epoch || !validId(id) || !kinds.has(kind) || entries.some((entry) => entry.id === id)) return;
    // A normal copy supersedes a pending paste, but should not hide the history picker.
    if (selection?.kind !== 'open') invalidateSelection();
    entries.unshift({ id, kind, direction, content, label, count, available: true });
    trim();
  }

  // Preferences serialize writes. Queue a clear even when the preceding save
  // hasn't reached savedFiles() yet. Never publish paths or raw disk errors.
  async function persistFiles() {
    const value = epoch && localFiles.size
      ? { epoch, entries: [...localFiles].map(([id, paths]) => ({ id, paths })) } : null;
    let failed = false;
    writingFiles++;
    try {
      await saveFiles(value);
    } catch {
      // Background changes have no HTTP caller. Report failures on this device.
      failed = true;
    } finally {
      writingFiles--;
    }
    if (!writingFiles && fileRefsError !== failed) {
      fileRefsError = failed;
      update();
    }
    return !failed;
  }

  function updateEpoch(value, erase = false) {
    if (epoch === value && !erase) return true;
    epoch = value;
    entries = [];
    const cached = savedFiles();
    const restore = !erase && !writingFiles && !fileRefsError && cached && cached.epoch === epoch;
    localFiles = new Map(restore ? cached.entries.map(({ id, paths }) => [id, paths]) : []);
    const cleanup = !restore && (erase || cached || writingFiles || fileRefsError) ? persistFiles() : true;
    invalidateSelection();
    update();
    return cleanup;
  }

  function finishRequest(success) {
    if (!pending) return;
    const current = pending;
    pending = undefined;
    clearTimeout(current.timer);
    current.done(success);
  }

  function invalidateSelection() {
    selectionVersion++;
    selection = undefined;
    clearTimeout(expiry);
    finishRequest(false);
    restoring?.cancelRestore?.();
    restoring = undefined;
  }

  function delaySelection(kind, content, popup) {
    selection = { kind, content, ...(popup && {popup}) };
    clearTimeout(expiry);
    expiry = setTimeout(() => { selection = undefined; }, 10_000).unref();
  }

  function syncIndex() {
    for (const item of [...entries].reverse()) {
      if (!filters(item.kind).send) continue;
      send({ command: 'clipboard-history-index', epoch, id: item.id, kind: item.kind,
        direction: item.direction, count:item.count, label: [...item.label].slice(0, 42).join(''), available: item.available });
    }
  }

  function restoreIndex(message) {
    if (owner !== 'peer' || !kinds.has(message.kind) || !['local', 'peer'].includes(message.direction)
      || typeof message.label !== 'string' || message.label.length > 100 || typeof message.available !== 'boolean'
      || !filters(message.kind).receive || entries.some(({ id }) => id === message.id)) return;
    const localSource = message.kind === 'file' && message.direction === 'peer';
    const paths = localSource ? localFiles.get(message.id) : undefined;
    entries.unshift({ id: message.id, kind: message.kind, direction: localSource ? 'local' : 'peer',
      label: message.label, count: Number.isSafeInteger(message.count) && message.count>1 && message.count<=10000 ? message.count : undefined, available: localSource ? Boolean(paths) : message.available, content: paths });
    trim();
    if (paths) void available(paths).then((present) => {
      const entry = entries.find(({ id }) => id === message.id);
      if (!entry || !online || epoch !== message.epoch) return;
      entry.available = present;
      send({ command: 'clipboard-history-available', id: entry.id, available: present, epoch });
      update();
    });
  }

  async function pickRemote(entry, command, popup) {
    if (pending) throw failure('busy');
    const found = await new Promise((done) => {
      pending = { id: entry.id, popup, done, timer: setTimeout(() => finishRequest(false), 15_000).unref() };
      send({ command, id: entry.id, epoch });
    });
    if (!found) throw failure('clipboard-unavailable');
  }

  function syncEpoch() {
    if (!online || owner !== 'local') return;
    if (!epoch) updateEpoch(identifier());
    send({ command: 'clipboard-history-epoch', epoch, capacity });
  }

  return {
    setSession(connected, currentOwner) {
      if (online === connected && owner === currentOwner) return;
      online = connected;
      owner = currentOwner;
      invalidateSelection();
      syncEpoch();
      if (online && owner === 'peer') send({ command: 'clipboard-history-sync' });
      update();
    },
    setCapacity(value) {
      if (!validHistoryCapacity(value)) throw failure('invalid-setting');
      capacity = value;
      trim();
      syncEpoch();
    },
    async resetGroup() {
      if (!online || owner !== 'local') throw failure('controller-unavailable');
      const cleanup = updateEpoch(identifier(), true);
      syncEpoch();
      if (!await cleanup) throw failure('settings-unavailable');
      return {};
    },
    observeGroupEpoch(value, broadcast) {
      // History survives a relay restart. Remember its last group epoch here,
      // not in the short-lived relay, to detect clears missed while offline.
      if (!validId(value) || lastGroupEpoch === value) return;
      const first = !lastGroupEpoch;
      lastGroupEpoch = value;
      if (first && !broadcast) return;
      return updateEpoch(value, true);
    },
    async retryFileRefs() {
      if (writingFiles) throw failure('busy');
      if (fileRefsError && !await persistFiles()) throw failure('settings-unavailable');
      return {};
    },
    availability(id,value) {
      const entry=entries.find(item=>item.id===id && item.kind==='file' && item.direction==='peer');
      if (entry && entry.available!==value) { entry.available=value; update(); }
    },
    refresh: update,
    clear() {
      lastGroupEpoch = undefined;
      return updateEpoch(undefined, true);
    },
    remember(kind, direction, { id, body, paths, descriptor }) {
      const label = kind === 'text' ? plainPart(body).toString('utf8').slice(0, 100)
        : kind === 'image' ? '图像' : descriptor?.count > 1 ? `${descriptor.count} 个文件` : descriptor?.name ?? '文件';
      remember(id, kind, direction, kind === 'file' ? paths : body, label, descriptor?.count);
      if (kind === 'file' && direction === 'local' && epoch && validId(id) && paths) {
        localFiles.set(id, paths);
        const knownFiles = [...localFiles.entries()].slice(-30);
        localFiles = new Map(knownFiles);
        void persistFiles();
      }
    },
    async refreshAvailability() {
      if (!online) return;
      const sources = entries.filter((entry) => entry.kind === 'file' && entry.direction === 'local' && entry.content);
      const availability = await Promise.all(sources.map((entry) => available(entry.content)));
      let changed = false;
      for (const [index, entry] of sources.entries()) {
        if (!online || !entries.includes(entry) || availability[index] === entry.available) continue;
        entry.available = availability[index];
        send({ command: 'clipboard-history-available', id: entry.id, available: entry.available, epoch });
        changed = true;
      }
      if (changed) update();
    },
    open() { invalidateSelection(); delaySelection('open', Buffer.alloc(0)); },
    hasSelection() { return selection !== undefined; },
    consume() {
      const next = selection;
      selection = undefined;
      clearTimeout(expiry);
      return next;
    },
    async select(id, popup) {
      if (popup !== undefined && (!Number.isSafeInteger(popup) || popup<1 || popup>0xffffffff)) throw failure('invalid-setting');
      if (!online) throw failure('offline');
      const entry = entries.find((item) => item.id === id);
      if (!entry || !entry.available || !filters(entry.kind).receive || !filters(entry.kind).history) throw failure('clipboard-unavailable');
      invalidateSelection();
      const version = selectionVersion;
      const group = entry.kind === 'file' && entry.direction === 'peer' && groupFile?.();
      const current = () => version === selectionVersion && online && entries.includes(entry)
        && entry.available && filters(entry.kind).receive && filters(entry.kind).history;
      if (entry.kind !== 'file' && entry.content) delaySelection(entry.kind, entry.content, popup);
      else if (entry.kind !== 'file') await pickRemote(entry, 'clipboard-history-request-media', popup);
      else if (entry.direction === 'local') {
        if (!await available(entry.content) || !current()) throw failure('clipboard-unavailable');
        delaySelection('local-file', Buffer.from(entry.content.join('\0')), popup);
      } else if (group) {
        restoring = group;
        try {
          const selectionId = await group.restore(id);
          if (!selectionId || !current()) throw failure('clipboard-unavailable');
          delaySelection('remote-file', Buffer.from(selectionId), popup);
        } finally {
          if (version === selectionVersion) restoring = undefined;
        }
      } else await pickRemote(entry, 'clipboard-history-request-file', popup);
      return {};
    },
    receiveMedia(kind, { id, body }) {
      if (!online || pending?.id !== id || !filters(kind).receive) return;
      const entry = entries.find((item) => item.id === id && item.kind === kind);
      if (!entry) return;
      entry.content = body;
      delaySelection(kind, body, pending.popup);
      finishRequest(true);
    },
    async receive(message) {
      if (!online) return;
      if (message.command === 'clipboard-history-sync' && owner === 'local') { syncEpoch(); syncIndex(); return; }
      if (message.command === 'clipboard-history-epoch' && owner === 'peer' && validId(message.epoch)) {
        updateEpoch(message.epoch);
        if (validHistoryCapacity(message.capacity) && capacity !== message.capacity) {
          capacity = message.capacity;
          saveCapacity(capacity);
          trim();
        }
        // Refresh file status after a peer reconnects.
        for (const entry of entries.filter(({ kind, direction }) => kind === 'file' && direction === 'local')) {
          send({ command: 'clipboard-history-available', id: entry.id, available: entry.available, epoch });
        }
        return;
      }
      if (message.epoch !== epoch || !validId(message.id)) return;
      if (message.command === 'clipboard-history-index') restoreIndex(message);
      else if (message.command === 'clipboard-history-request-media') {
        const entry = entries.find(({ id, kind }) => id === message.id && kind !== 'file');
        if (!entry?.content || !filters(entry.kind).send || !shareMedia(entry.kind, entry.id, entry.content)) {
          send({ command: 'clipboard-history-available', id: message.id, available: false, epoch });
        }
      } else if (message.command === 'clipboard-history-available' && typeof message.available === 'boolean') {
        const entry = entries.find(({ id, kind, direction }) => id === message.id && kind === 'file' && direction === 'peer');
        if (entry) { entry.available = message.available; update(); }
        if (!message.available && pending?.id === message.id) finishRequest(false);
      } else if (message.command === 'clipboard-history-request-file') {
        const entry = entries.find(({ id, kind, direction }) => id === message.id && kind === 'file' && direction === 'local');
        let replacement;
        try {
          if (entry?.content && filters('file').send && await available(entry.content) && online && entries.includes(entry)) {
            replacement = await shareFile(entry.content);
          }
        } catch { /* A source that vanished during preparation cannot be pasted. */ }
        if (!online || message.epoch !== epoch) return;
        send(replacement
          ? { command: 'clipboard-history-file-ready', id: message.id, selectionId: replacement.id, epoch }
          : { command: 'clipboard-history-available', id: message.id, available: false, epoch });
      } else if (message.command === 'clipboard-history-file-ready' && message.id === pending?.id && validId(message.selectionId)) {
        const activated = activateRemoteFile(message.selectionId);
        if (activated) delaySelection('remote-file', Buffer.from(message.selectionId), pending?.popup);
        finishRequest(activated);
      }
    },
  };
}
