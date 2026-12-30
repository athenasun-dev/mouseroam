// SPDX-License-Identifier: MPL-2.0
import { createHash, randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import { access, lstat, open, realpath, stat } from 'node:fs/promises';
import { basename, dirname, extname, isAbsolute, join } from 'node:path';
import { setImmediate as yieldTurn } from 'node:timers/promises';
import { connectResumableFile, fileRecoveryWindow, fileWaitMs, listenResumableFile } from './file-channel.mjs';
import { describeFolder } from './folder-transfer.mjs';
import { maxArchiveBytes, receiveBytesNeeded, receiveCommittedFile, requireReceiveCapacity, validateFileDescriptor, validateFileOffer } from './file-receipt.mjs';

const maxBytes = Number.MAX_SAFE_INTEGER;
const maxBatchFiles = 64;
const maxBatchBytes = Number.MAX_SAFE_INTEGER;
const metadataConcurrency = 4;

function countPaths(paths, minimum) {
  if (!Array.isArray(paths) || paths.length < minimum) throw new FileJobError('source');
  if (paths.length > maxBatchFiles) throw new FileJobError('limit');
}

async function inspectItems(items, inspect) {
  const result = [];
  for (let i = 0; i < items.length; i += metadataConcurrency) {
    result.push(...await Promise.all(items.slice(i, i + metadataConcurrency).map(inspect)));
  }
  return result;
}

function sumSizes(items) {
  let sum = 0;
  for (const { size } of items) {
    if (!Number.isSafeInteger(size) || size < 0 || size > maxBatchBytes - sum) throw new FileJobError('limit');
    sum += size;
  }
  return sum;
}
const clipboardLifetime = 5 * 60 * 1000;
const sourceReadTimeout = 15_000;
const sourceReadBlock = 256 * 1024;
const idPattern = /^[a-f0-9]{32}$/;
const fileDescriptor = ({ name, size, folder }) => ({ name, size, ...(folder === true && { folder: true }) });
// Folder archives have a non-empty header even for an empty folder. Only a
// clipboard descriptor can use zero to defer the walk until the first paste.
const deferredFolder = item => item?.folder === true && item.size === 0;
function matchesOffer(expected, offer, clipboardSelection) {
  return expected.name === offer.name && Boolean(expected.folder) === Boolean(offer.folder)
    && (clipboardSelection && deferredFolder(expected) ? offer.size >= 6 : expected.size === offer.size);
}
const reasons = new Set(['busy', 'offline', 'receive-disabled', 'destination', 'source', 'transfer', 'limit', 'cancelled']);
const capacityReasons = new Set(['full', 'capacity-unknown']);

// Keep the original rejection code for peers that predate capacity checks.
function failureFields(reason) {
  if (reason === 'limit') return { reason: 'source', detail: 'limit' };
  return capacityReasons.has(reason) ? { reason: 'destination', detail: reason } : { reason };
}

function failureReason(message) {
  if (message.reason === 'source' && message.detail === 'limit') return 'limit';
  return message.reason === 'destination' && capacityReasons.has(message.detail) ? message.detail : message.reason;
}

function receiveFailure(error, fallback) {
  if (['ENOSPC', 'EDQUOT'].includes(error.code)) return 'full';
  if (['EACCES', 'EPERM', 'EROFS', 'ENOTDIR', 'ENOENT'].includes(error.code)) return 'destination';
  return error.reason ?? fallback;
}

function sameFile(first, second) {
  return ['dev', 'ino', 'size', 'mtimeMs', 'ctimeMs'].every((key) => first[key] === second[key]);
}

function uniqueDropNames(files) {
  const used = new Set();
  return files.map(({ name, size, folder }) => {
    const extension = extname(name);
    const stem = name.slice(0, name.length - extension.length);
    let display = name;
    let suffix = 2;
    while (used.has(display.normalize('NFC').toLowerCase())) {
      const ending = ` (${suffix++})${extension}`;
      let prefix = [...stem];
      while (Buffer.byteLength(prefix.join('') + ending) > 200 && prefix.length) prefix.pop();
      display = prefix.join('') + ending;
      if (Buffer.byteLength(display) > 200) display = `File ${suffix}`;
    }
    used.add(display.normalize('NFC').toLowerCase());
    return fileDescriptor({ name: display, size, folder });
  });
}

export class FileJobError extends Error {
  constructor(reason) {
    super(reason);
    this.reason = reason;
  }
}

export function createFileJobs({ role, pair, address, receiveDirectory, sendFrame, publish, nativeControl = () => {},
  newerCopy = () => true, acceptCopy = () => true, allowHistorical = () => true, onCopyFailure = () => {},
  allowFiles = () => true, clipboardEnabled = false, onClipboard = () => {}, allowClipboardSend = () => true, allowClipboardReceive = () => true, relay }) {
  let online = false;
  let active;
  let drag;
  // Kept outside the preview: relay selections, descriptors and frames must
  // never inherit a local release point. A new preview starts without one.
  let localRelease;
  let batch;
  // Unmarked legacy offers can look like a new direct send. Remember only
  // terminal incoming IDs for this peer, including across a brief reconnect.
  const closedBatches = new Set();
  let clipboardAssembly;
  let recentResult;
  let retryableSend;
  // Scoped to this peer's live connection. Neither endpoint stores retry metadata on disk.
  let nativeRetry;
  const clipboard = {};
  const safeToRetry = new Set(['busy', 'destination', 'receive-disabled', ...capacityReasons]);

  // A user-confirmed selection has its own transfer state. Only the two
  // endpoints that saw that selection can open this short-lived channel.
  const lanes = new Map();
  let epoch = 0, clipboardEpoch = 0;
  if (relay) clipboard[relay.direction] = relay.selection;

  function invalidateLanes(all = false) {
    if (all || !allowFiles()) epoch++;
    if (!clipboardEnabled || !allowClipboardReceive()) clipboardEpoch++;
    for (const lane of lanes.values()) if (all || !lane.valid()) lane.close();
  }

  function openLane(id, kind, direction) {
    const source = kind === 'drag' ? drag : clipboard[direction];
    const generation = epoch, revision = clipboardEpoch;
    const permitted = () => online && epoch === generation && allowFiles() &&
      (kind === 'drag' || (clipboardEnabled && (direction === 'incoming'
        ? revision === clipboardEpoch && allowClipboardReceive() : allowClipboardSend())));
    if (relay || !['clipboard','drag'].includes(kind) || !permitted() || source?.id !== id ||
        (kind === 'drag' && localRelease?.release === 'cancelled') ||
        !source.descriptor || (kind === 'drag' && source.direction !== direction)) throw new FileJobError('source');
    if (lanes.has(id) || [...lanes.values()].filter(item => item.direction === direction).length >= 10)
      throw new FileJobError('busy');

    const selection = { ...source, timer: undefined, saved: undefined, handoff: false };
    if (source.files) selection.descriptor = { ...source.descriptor, count: source.files.length,
      folder: source.files.some(item => item.folder) };
    let accepted = direction === 'outgoing', closed = false, delivered = false, timer, confirm;
    const handshake = new Promise(resolve => { confirm = resolve; });
    const worker = createFileJobs({
      role, pair, address, publish, sendFrame, clipboardEnabled: true,
      allowFiles: permitted, relay: {direction, selection}
    });
    const lane = { direction, selection, worker,
      valid: () => permitted() && (!closed || delivered),
      ack() {
        if (accepted || closed) return;
        accepted = true;
        clearTimeout(timer);
        confirm(true);
      },
      async receive(target) {
        if (!await handshake || closed || !permitted()) throw new FileJobError('offline');
        return worker.pasteClipboard(id, target.pinned.path, target);
      },
      complete() { delivered = true; lane.close(); },
      close(notify = true) {
        if (closed) return;
        closed = true;
        clearTimeout(timer);
        confirm(false);
        lanes.delete(id);
        worker.stop();
        if (notify && online) send('relay-release', id);
      },
      route(message) {
        if (!accepted || !permitted()) return;
        const allowed = direction === 'outgoing' ? ['clipboard-paste','batch-stored','accept'] : ['offer'];
        if (!allowed.includes(message.command) && !['ready','fail','batch-fail'].includes(message.command)) return;
        if (message.command === 'clipboard-paste' && !worker.transferring() &&
            [...lanes.values()].filter(other => other.direction === 'outgoing' && other.worker.transferring()).length >= 2) {
          send('fail', message.id, {relay: id, reason: 'busy'});
          return;
        }
        worker.onFrame('file ' + JSON.stringify(message));
      }
    };
    lanes.set(id,lane);
    worker.setOnline(true);
    if (kind === 'drag') closePreview(source);
    if (direction === 'incoming') {
      timer = setTimeout(() => lane.close(), 5000).unref();
      send('relay-open', id, {kind});
    } else {
      // Bound a remote reservation even if the other client never claims it.
      timer = setInterval(() => { if (!worker.transferring()) lane.close(); }, 15 * 60_000).unref();
      send('relay-ack', id);
    }
    return lane;
  }

  function rememberRetry(id, state, reason, items) {
    if (nativeRetry?.id !== id || state !== 'failed') clearNativeRetry();
    if (nativeRetry?.files) {
      retryableSend = undefined;
      return { canRetry: true, retryReceipt: nativeRetry.receipt, retryUntil: nativeRetry.until };
    }
    if (nativeRetry?.items) {
      retryableSend = undefined;
      return { retryAtReceiver: true };
    }
    if (state === 'failed' && safeToRetry.has(reason) && items?.length) {
      retryableSend = { id, items };
    } else retryableSend = undefined;
    return retryableSend ? { canRetry: true } : {};
  }

  function clearNativeRetry() {
    clearTimeout(nativeRetry?.timer);
    nativeRetry = undefined;
  }

  function holdNativeRetry(record) {
    clearNativeRetry();
    nativeRetry = { ...record, until: Date.now() + clipboardLifetime,
      timer: setTimeout(clearNativeRetry, clipboardLifetime).unref() };
  }

  function canRepeat(selection, direction) {
    if (!online || !allowFiles()) return false;
    if (!selection) return true;
    return clipboardEnabled && clipboard[direction]?.id === selection
      && (direction === 'incoming' ? allowClipboardReceive() : allowClipboardSend());
  }

  function canStart(job) {
    const task = job.batch ?? job;
    // Finish an already accepted batch. Recheck pending requests, including
    // a peer's delayed confirmation after the local settings have changed.
    if (task.attachment) return canRepeat(task.selection, 'incoming');
    if (task.completed) return true;
    if (!allowFiles()) return false;
    return !task.selection || (clipboardEnabled &&
      (job.direction === 'incoming' ? allowClipboardReceive() : allowClipboardSend()));
  }

  // Only the receiver can retry a drop or paste, and only on a local error
  // before accepting a single byte. Never replay an OS save or partial batch.
  function rejectDestination(job, reason, supported) {
    const task = job.batch ?? job;
    if (!task.attachment && supported === 1 && job === active && (job.native || task.expectedFiles)
      && !task.completed && (reason === 'destination' || capacityReasons.has(reason))
      && canRepeat(task.selection, 'incoming')) {
      holdNativeRetry({ id: task.id, selection: task.selection, files: task.expectedFiles ?? [job.descriptor],
        receipt: randomBytes(16).toString('hex') });
    }
    fail(job, reason);
  }

  function rememberRejectedSource(job, message) {
    if (!job || job.direction !== 'outgoing' || job.state !== 'waiting' || job.accepted
      || message.reason !== 'destination' || message.notStored !== true) return;
    const task = job.batch ?? job;
    if (task.directSend || task.completed || !canRepeat(task.selection, 'outgoing')) return;
    const original = task.items ?? [job];
    const items = original.map(({ path, identity, folderIdentity, sha256 }, index) =>
      ({ path, identity, folderIdentity, sha256: index === (job.slot ?? 0) ? job.offer.sha256 : sha256 }));
    holdNativeRetry({ id: task.id, selection: task.selection, items });
  }

  function clearClipboardAssembly() {
    clearTimeout(clipboardAssembly?.timer);
    clipboardAssembly = undefined;
  }

  function clearClipboard(direction, notify = false) {
    const selection = clipboard[direction];
    if (!selection) return;
    if (nativeRetry?.selection === selection.id) clearNativeRetry();
    delete clipboard[direction];
    clearTimeout(selection.timer);
    if (direction === 'incoming') cancelAttachment(selection.id);
    if (notify && online && selection.descriptor) send('clipboard-clear', selection.id);
  }

  function holdClipboard(direction, selection) {
    clearClipboard(direction, direction === 'outgoing');
    clipboard[direction] = selection;
    selection.timer = setTimeout(() => clearClipboard(direction, direction === 'outgoing'),
      selection.failure ? 10_000 : clipboardLifetime).unref();
  }

  function announce(job, state, reason = null) {
    job.state = state;
    if (job.batch) {
      reportBatch(job.batch, state, reason, job);
      return;
    }
    const location = state === 'completed' && job.direction === 'incoming' && !job.shell && !job.attachment && job.receipt?.path
      ? dirname(job.receipt.path) : undefined;
    const retry = rememberRetry(job.id, state, reason, job.directSend && !job.accepted && job.path && job.identity
      ? [{ path: job.path, identity: job.identity, folderIdentity: job.folderIdentity, sha256: job.offer?.sha256 }] : undefined);
    const descriptor = job.offer ?? job.pasteDescriptor;
    publish({ id: job.id, direction: job.direction, state, reason, ...(descriptor?.name && {name:basename(descriptor.name)}), bytes: job.bytes ?? 0,
      ...(job.pasteDescriptor && {directPaste:!job.sealed, ...(descriptor.count && {fileCount:descriptor.count,filesCompleted:job.savedCount ?? 0})}),
      total: descriptor?.size ?? null, recovering: job === active && Boolean(job.recoverTimer),
      ...(job.edgeDrag && {edgeDrag:true}),
      ...(job.sourceStall && { sourceStall: job.sourceStall }), ...retry }, location);
  }

  function reportBatch(group, state, reason = null, job) {
    const location = state === 'completed' && group.direction === 'incoming' && !group.shell && !group.attachment ? group.pinnedDirectory?.path : undefined;
    const retry = rememberRetry(group.id, state, reason,
      group.directSend && group.completed === 0 && !group.item?.accepted ? group.items : undefined);
    publish({ id: group.id, direction: group.direction, state, reason,
      ...(group.directPaste && {directPaste:!group.sealed, name:group.expectedFiles[0].name}),
      ...(group.count===1 && (job?.offer?.name || group.items?.[0]?.path) &&
        {name:basename(job?.offer?.name || group.items[0].path)}),
      bytes: group.bytes + (job?.bytes ?? 0), total: group.total ?? null,
      recovering: !online && group === batch, fileCount: group.count, filesCompleted: group.completed,
      ...(group.shell && state !== 'completed' && { awaitingShell: true }),
      ...(group.edgeDrag && {edgeDrag:true}),
      ...(group.sourceStall && { sourceStall: group.sourceStall }), ...retry }, location);
  }

  function endBatch(group, state, reason, relay = false) {
    if (group !== batch) return;
    if (group.direction === 'incoming') {
      closedBatches.add(group.id);
      if (closedBatches.size > 128) closedBatches.delete(closedBatches.values().next().value);
    }
    batch = undefined;
    group.scanning?.abort();
    clearTimeout(group.timer);
    if (relay) sendResult('batch-fail', group.id, failureFields(reason));
    reportBatch(group, state, reason);
    if (group.complete) {
      if (state === 'completed') group.complete({id:group.id});
      else group.reject(new FileJobError(reason ?? 'transfer'));
    }
    if (group.dropRequests) {
      const error = new FileJobError(reason ?? 'transfer');
      group.dropRequest?.reject(error);
      for (const request of group.dropRequests) request.reject(error);
    }
  }

  function waitForBatch(group, duration) {
    // A connected peer may still be hashing the next file. Only an actual
    // disconnect uses the short recovery window.
    duration ??= online ? fileWaitMs(group.total - group.bytes) : fileRecoveryWindow;
    clearTimeout(group.timer);
    group.timer = setTimeout(() => endBatch(group, 'failed', online ? 'transfer' : 'offline', true),
      duration).unref();
  }

  function finishBatchDelivery(group) {
    if (!group.shell) {
      endBatch(group, 'completed');
      return;
    }
    group.placing = true;
    waitForBatch(group, online ? 120_000 : fileRecoveryWindow);
    reportBatch(group, 'placing');
    if (group.shellOutcome !== undefined) {
      endBatch(group, group.shellOutcome ? 'completed' : 'failed', group.shellOutcome ? null : 'destination');
    }
  }

  function nextBatchItem(group) {
    if (group !== batch || !online || active || group.placing || !group.items
      || (group.item && !(group.item.sent && group.item.stored))) return;
    if (group.item) {
      group.bytes += group.item.offer.size;
      group.completed += 1;
      group.item = undefined;
    }
    clearTimeout(group.timer);
    if (group.completed === group.count) {
      finishBatchDelivery(group);
      return;
    }
    const slot = group.requestedSlots ? group.requestedSlots.shift() : group.completed;
    if (slot === undefined) {
      waitForBatch(group, group.shell ? 120_000 : undefined);
      return;
    }
    const source = group.items[slot];
    const job = begin(randomBytes(16).toString('hex'), 'outgoing', 'preparing', group);
    group.item = job;
    job.slot = slot;
    job.identity = source.identity;
    job.folderIdentity = source.folderIdentity;
    job.folder = source.pasteSnapshot;
    job.sha256 = source.sha256;
    void prepareSource(job, source.path);
  }

  function send(command, id, fields = {}) {
    if (!online) throw new FileJobError('offline');
    // A relay uses the already agreed name. Avoid repeating long names
    // in a batch offer, whose control frame is limited to 512 bytes.
    const data = {command, id, ...fields};
    if (relay) {
      data.relay = relay.selection.id;
      if (command === 'offer') delete data.name;
    }
    const line = 'file ' + JSON.stringify(data);
    if (Buffer.byteLength(line) > 512) throw new FileJobError('source');
    sendFrame(line);
  }

  function sendResult(command, id, fields) {
    // A final Explorer acknowledgement can arrive offline, after the file
    // channel saved the last item but before its control receipt reached the sender.
    const previous = recentResult;
    const stored = command === 'drag-result' && fields.accepted && previous?.command === 'batch-stored'
      && previous.fields.batchId === id ? previous : undefined;
    recentResult = { command, id, fields, stored, expiresAt: Date.now() + fileRecoveryWindow };
    if (online) send(command, id, fields);
  }

  function armIdleTimer(job, size) {
    clearTimeout(job.timer);
    job.timer = setTimeout(() => fail(job, 'transfer'), fileWaitMs(size)).unref();
  }

  function begin(id, direction, state, group, pasteDescriptor) {
    const job = { id, direction, batch: group, pasteDescriptor, controller: new AbortController() };
    armIdleTimer(job);
    active = job;
    announce(job, state);
    return job;
  }

  function finish(job, state, reason) {
    if (job !== active) return;
    if (state === 'completed' && job.shell && job.state !== 'placing') {
      job.file?.close().catch(() => {});
      job.file = undefined;
      clearTimeout(job.timer);
      job.timer = setTimeout(() => fail(job, 'destination'), 120000).unref();
      announce(job, 'placing');
      job.complete?.({ id: job.id });
      job.complete = undefined;
      job.reject = undefined;
      if (job.shellOutcome !== undefined) finishShellJob(job, job.shellOutcome);
      return;
    }
    active = undefined;
    clearTimeout(job.timer);
    clearTimeout(job.recoverTimer);
    clearTimeout(job.sourceTimer);
    if (state !== 'completed') job.controller.abort();
    job.file?.close().catch(() => {});
    const task = job.batch ?? job;
    if (state === 'completed' && task.capture && task.capture === clipboard.incoming) {
      task.receipts ??= [];
      if (job.saved) task.receipts.push(job.saved);
      if (task.receipts.length === (task.count ?? 1)) task.capture.saved = task.receipts;
    }
    if (job.batch) {
      const group = job.batch;
      if (state !== 'completed') {
        endBatch(group, state, reason);
      } else if (job.direction === 'incoming') {
        const request = group.dropRequest;
        group.dropRequest = undefined;
        group.bytes += job.offer.size;
        group.completed += 1;
        if (group.completed === group.count) finishBatchDelivery(group);
        else {
          waitForBatch(group, group.shell ? 120_000 : undefined);
          reportBatch(group, 'waiting');
        }
        sendResult('batch-stored', job.id, { batchId: group.id });
        request?.resolve({ id: group.id });
        requestNextDrop(group);
      } else {
        job.sent = true;
        waitForBatch(group);
        reportBatch(group, 'waiting', null, job);
        nextBatchItem(group);
      }
      return;
    }
    announce(job, state, reason);
    if (state === 'completed') job.complete?.({ id: job.id });
    else job.reject?.(new FileJobError(reason ?? 'transfer'));
  }

  function fail(job, reason, relay = true) {
    if (job !== active) return;
    const id = job.batch?.id ?? job.id;
    if (relay && !job.localCopy) sendResult(job.batch ? 'batch-fail' : 'fail', id, { ...failureFields(reason),
      ...(nativeRetry?.files && nativeRetry.id === id && { notStored: true }) });
    const cancelled = reason === 'cancelled';
    const streaming = ['sending', 'receiving'].includes(job.state);
    finish(job, cancelled ? (streaming ? 'interrupted' : 'cancelled') : 'failed', reason);
  }

  function finishShellJob(job, accepted) {
    if (accepted) finish(job, 'completed');
    else fail(job, 'destination', false);
  }

  // Closing the last cancel window and submitting the atomic filesystem
  // operation must be synchronous. A later receipt can still be in flight.
  function sealPaste(job) {
    const task = job.batch ?? job;
    if (active !== job || task.sealed || !(task.directPaste || job.pasteDescriptor)) return;
    task.sealed = true;
    announce(job, job.state);
  }

  function fileTransfer(job) {
    const options = { pair, address, offer: job.offer, signal: job.controller.signal, maxBytes,
      progress(bytes) {
        if (active !== job) return;
        const previous = job.bytes;
        if (bytes === job.offer.size && job.offer.folder) armIdleTimer(job, bytes);
        else if (bytes > (previous ?? 0)) job.timer.refresh();
        job.bytes = bytes;
        const now = Date.now();
        if (bytes < previous || bytes === job.offer.size || now - (job.lastProgress ?? 0) >= 200) {
          job.lastProgress = now;
          announce(job, job.state);
        }
      },
    };
    if (job.direction === 'incoming') {
      return { ...options, directory: job.directory, targetName: job.targetName, remainingBytes: job.remainingBytes,
        onCommit() {
          if (!job.batch || job.batch.completed + 1 === job.batch.count) sealPaste(job);
        },
        attachment: (job.batch ?? job).attachment,
        pinnedDirectory: (job.batch ?? job).pinnedDirectory };
    }
    return { ...options,
      async verifySource() {
        const current = await lstat(job.path).catch(() => { throw new FileJobError('source'); });
        if (current.isSymbolicLink() || !sameFile(current, job.identity)) throw new FileJobError('source');
      },
      async read(position, length) {
        try {
          if (job.folder) return await job.folder.read(position, length);
          const data = Buffer.allocUnsafe(length);
          let lengthRead = 0;
          while (lengthRead < length) {
            const { bytesRead } = await job.file.read(data, lengthRead, length - lengthRead, position + lengthRead);
            if (!bytesRead) throw new FileJobError('source');
            lengthRead += bytesRead;
          }
          return data;
        } catch {
          job.controller.signal.throwIfAborted();
          throw new FileJobError('source');
        }
      },
    };
  }

  function closePreview(preview, notify = false) {
    if (preview !== drag) return;
    drag = undefined;
    localRelease = undefined;
    clearTimeout(preview.timer);
    if (preview.armed) nativeControl(`drag-disarm ${preview.id}`);
    if (notify && online) send('drag-cancel', preview.id);
  }

  function holdPreview(preview) {
    localRelease = undefined;
    preview.timer = setTimeout(() => closePreview(preview, true), 30000).unref();
    drag = preview;
    return preview;
  }

  function armPreview(preview, returnReady = false) {
    if (preview.armed) return;
    preview.armed = true;
    clearTimeout(preview.timer);
    preview.timer = setTimeout(() => closePreview(preview, true), 120000).unref();
    nativeControl(`drag-arm ${preview.direction} ${preview.id}${returnReady ? ' return' : ''}`);
  }

  function checkPath(path) {
    if (typeof path !== 'string' || !isAbsolute(path) || path.includes('\0')) throw new FileJobError('source');
  }

  async function describeLocalFile(path, deferFolders = false, scanSignal, snapshot = false) {
    try { return await inspectSource(path, deferFolders, scanSignal, snapshot); }
    catch (error) {
      scanSignal?.throwIfAborted();
      throw new FileJobError(error.reason === 'limit' ? 'limit' : 'source');
    }
  }

  async function inspectSource(path, deferFolders, scanSignal, snapshot) {
    checkPath(path);
    const metadata = await lstat(path);
    if (metadata.isSymbolicLink()) throw new FileJobError('source');
    const directory = metadata.isDirectory();
    if (!metadata.isFile() && !directory) throw new FileJobError('source');
    const folder = directory && !deferFolders ? await describeFolder(path, maxBytes, scanSignal) : undefined;
    const descriptor = fileDescriptor({ name: basename(path), size: directory ? (folder?.size ?? 0) : metadata.size,
      folder: directory });
    validateFileDescriptor(descriptor, maxBytes);
    return { descriptor, identity: metadata, folderIdentity: folder?.identity,
      ...(snapshot && folder && {pasteSnapshot:folder}) };
  }

  async function previewFile(path, handoff = false) {
    if (!allowFiles()) throw new FileJobError('receive-disabled');
    if (!online) throw new FileJobError('offline');
    if (active || drag || batch) throw new FileJobError('busy');
    const preview = holdPreview({ id: randomBytes(16).toString('hex'), direction: 'outgoing', path, handoff });
    try {
      const info = await describeLocalFile(path);
      if (preview !== drag || !online) throw new FileJobError('offline');
      if (!allowFiles()) throw new FileJobError('receive-disabled');
      Object.assign(preview, info);
      send('drag-preview', preview.id, { ...info.descriptor, ...(handoff && { handoff: true }) });
      return { id: preview.id };
    } catch (error) {
      closePreview(preview);
      throw error;
    }
  }

  async function previewBatch(paths, handoff = false) {
    if (!allowFiles()) throw new FileJobError('receive-disabled');
    if (!online) throw new FileJobError('offline');
    if (active || drag || batch) throw new FileJobError('busy');
    if (Array.isArray(paths) && paths.length === 1) return previewFile(paths[0], handoff);
    const preview = holdPreview({ id: randomBytes(16).toString('hex'), direction: 'outgoing', handoff });
    try {
      const { items, total } = await describeBatch(paths);
      if (preview !== drag || !online) throw new FileJobError('offline');
      if (!allowFiles()) throw new FileJobError('receive-disabled');
      Object.assign(preview, { items, total, descriptor: { name: items[0].descriptor.name, size: total } });
      send('drag-batch-preview', preview.id, { count: items.length, total, ...(handoff && { handoff: true }) });
      for (const [index, item] of items.entries()) {
        send('drag-batch-item', preview.id, { index, ...item.descriptor });
      }
      return { id: preview.id };
    } catch (error) {
      closePreview(preview, true);
      throw error;
    }
  }

  // A rejected copy is not an offer. Signal it without a name or path and
  // never let a late metadata failure invalidate the next selection.
  function rejectCopy(selection, historical, metadata, error) {
    if (clipboard.outgoing !== selection) throw new FileJobError('cancelled');
    const notify = !historical && canRepeat(selection.id,'outgoing');
    clearClipboard('outgoing', true);
    const reason = error.reason === 'limit' ? 'limit' : 'source';
    if (notify) send('clipboard-rejected', selection.id, {reason,stamp:metadata?.stamp,directed:metadata?.directed});
    if (error.reason) throw error;
    throw new FileJobError(reason);
  }

  async function copyClipboard(path, historical = false, metadata) {
    if (!online) throw new FileJobError('offline');
    if (path === null) { clearClipboard('outgoing', true); return {}; }
    if (!allowFiles() || !clipboardEnabled || !allowClipboardSend()) throw new FileJobError('receive-disabled');
    const selection = { id: randomBytes(16).toString('hex'), path, directed: metadata?.directed };
    holdClipboard('outgoing', selection);
    try {
      const info = await describeLocalFile(path, true);
      if (!canRepeat(selection.id, 'outgoing')) throw new FileJobError('cancelled');
      Object.assign(selection, info);
      send('clipboard-file', selection.id, { ...info.descriptor, ...metadata, ...(historical && { historical: true }) });
      if (!historical) onClipboard('local', { id: selection.id, paths: [path], descriptor: info.descriptor }, selection.directed);
      return { id: selection.id };
    } catch (error) {
      rejectCopy(selection,historical,metadata,error);
    }
  }

  async function describeBatch(paths, deferFolders = false, scanSignal, snapshot = false) {
    countPaths(paths, 2);
    const items = await inspectItems(paths, async (path) => {
      scanSignal?.throwIfAborted();
      return { path, ...await describeLocalFile(path, deferFolders, scanSignal, snapshot) };
    });
    const total = sumSizes(items.map(item => item.descriptor));
    return { items, total };
  }

  async function copyClipboardBatch(paths, historical = false, metadata, rejected) {
    if (!online) throw new FileJobError('offline');
    if (paths === null) return copyClipboard(null);
    if (!allowFiles() || !clipboardEnabled || !allowClipboardSend()) throw new FileJobError('receive-disabled');
    if (Array.isArray(paths) && paths.length === 1) return copyClipboard(paths[0], historical, metadata);
    const selection = { id: randomBytes(16).toString('hex'), directed: metadata?.directed };
    holdClipboard('outgoing', selection);
    try {
      if (rejected === 'limit' || rejected === 'source') throw new FileJobError(rejected);
      const { items, total } = await describeBatch(paths, true);
      if (!canRepeat(selection.id, 'outgoing')) throw new FileJobError('cancelled');
      selection.descriptor = { name: items[0].descriptor.name, size: total, count: items.length };
      selection.items = items;
      send('clipboard-batch', selection.id, { count: items.length, total, ...metadata, ...(historical && { historical: true }) });
      for (const [index, item] of items.entries()) {
        send('clipboard-batch-item', selection.id, { index, ...item.descriptor });
      }
      if (!historical) onClipboard('local', { id: selection.id, paths: [...paths], descriptor: selection.descriptor }, selection.directed);
      return { id: selection.id };
    } catch (error) {
      rejectCopy(selection,historical,metadata,error);
    }
  }

  function receiveClipboard({ id, name, size, folder, historical, stamp, directed, ref }) {
    if (!allowFiles() || !clipboardEnabled || !allowClipboardReceive()) return;
    const descriptor = fileDescriptor({ name, size, folder });
    try { validateFileDescriptor(descriptor, maxBytes); } catch { return; }
    if (historical ? !allowHistorical(ref) : !acceptCopy(id,stamp,directed)) return;
    clearClipboardAssembly();
    holdClipboard('incoming', { id, descriptor, directed });
    if (!historical) onClipboard('peer', { id, descriptor }, directed);
  }

  function receiveClipboardBatch({ id, count, total, historical, stamp, directed, ref }) {
    if (!allowFiles() || !clipboardEnabled || !allowClipboardReceive() || !validManifest(count, total)) return;
    if (historical ? !allowHistorical(ref) : !newerCopy(id,stamp,directed)) return;
    clearClipboard('incoming');
    clearClipboardAssembly();
    clipboardAssembly = { id, count, total, bytes: 0, files: [], historical, stamp, directed, ref,
      timer: setTimeout(clearClipboardAssembly, 5000).unref() };
  }

  function validManifest(count, total) {
    return Number.isInteger(count) && count >= 2 && count <= maxBatchFiles
      && Number.isSafeInteger(total) && total >= 0 && total <= maxBatchBytes;
  }

  function appendManifest(selection, index, descriptor) {
    validateFileDescriptor(descriptor, maxBytes);
    if (selection.files.length >= selection.count || index !== selection.files.length
      || descriptor.size > selection.total - selection.bytes) throw new FileJobError('source');
    selection.bytes += descriptor.size;
    selection.files.push(descriptor);
    if (selection.files.length !== selection.count) return false;
    if (selection.bytes !== selection.total) throw new FileJobError('source');
    return true;
  }

  function receiveClipboardItem({ id, index, name, size, folder }) {
    const selection = clipboardAssembly;
    if (!selection || selection.id !== id) return;
    if (!allowFiles() || !clipboardEnabled || !allowClipboardReceive()) { clearClipboardAssembly(); return; }
    const descriptor = fileDescriptor({ name, size, folder });
    try {
      if (!appendManifest(selection, index, descriptor)) return;
    } catch {
      clearClipboardAssembly();
      return;
    }
    clearClipboardAssembly();
    if (selection.historical ? !allowHistorical(selection.ref) : !acceptCopy(id,selection.stamp,selection.directed)) return;
    const offered = { name: selection.files[0].name, size: selection.total, count: selection.count,
      ...(selection.files.some(item=>item.folder) && {folder:true}) };
    holdClipboard('incoming', { id, descriptor: offered, files: selection.files, directed: selection.directed });
    if (!selection.historical) onClipboard('peer', { id, descriptor: offered }, selection.directed);
  }

  function cancelAttachment(id) {
    const task = batch ?? active;
    if (!task?.attachment || task.selection !== id) return;
    if (active) fail(active, 'cancelled', online);
    else endBatch(task, 'cancelled', 'cancelled', online);
  }

  // Chat paste must wait for all committed receipts, including a batch.
  async function prepareAttachment(id, cache, signal, selected) {
    const selection = clipboard.incoming;
    const current = () => !signal.aborted && clipboard.incoming === selection
      && canRepeat(id,'incoming') && selected();
    if (!selection?.descriptor || selection.id !== id || !current()) throw new FileJobError('source');
    const abort = () => cancelAttachment(id);
    try {
      return await cache.prepare(selection.files ?? [selection.descriptor], target => {
        signal.addEventListener('abort',abort,{once:true});
        return pasteClipboard(id,target.pinned.path,target);
      }, current, selection);
    } finally { signal.removeEventListener('abort',abort); }
  }

  // Keep only a reference to a completed ordinary file, for this live
  // selection. Never prune or modify files saved in a user-selected directory.
  async function rememberReceipt(job) {
    const task = job.batch ?? job;
    if (!task.capture || !job.receipt || job.offer.folder) return;
    const {path} = job.receipt;
    const identity = await lstat(path).catch(()=>null);
    if (identity?.isFile() && identity.size === job.offer.size && identity.nlink === 1) {
      job.saved = {path, identity, offer:job.offer};
    }
  }

  async function pasteSaved(selection, directory, attachment, waitForCompletion) {
    const saved = selection.saved;
    if (selection.checking) throw new FileJobError('busy');
    selection.checking = true;
    let valid;
    try {
      const matches = await inspectItems(saved, async ({path,identity}) => {
        const item = await lstat(path);
        return item.isFile() && item.nlink === 1 && sameFile(item,identity) && await realpath(path) === path;
      });
      valid = matches.every(Boolean);
    } catch { valid = false; }
    finally { selection.checking = false; }
    const current = () => selection === clipboard.incoming && canRepeat(selection.id,'incoming')
      && (!attachment || attachment.current());
    if (!current()) throw new FileJobError('cancelled');
    if (active || drag || batch) throw new FileJobError('busy');
    if (!valid) {
      delete selection.saved;
      return pasteClipboard(selection.id,directory,attachment,{waitForCompletion});
    }
    const job = begin(randomBytes(16).toString('hex'),'incoming','preparing',undefined,!attachment && selection.descriptor);
    job.localCopy = true;
    job.attachment = attachment;
    job.selection = selection.id;
    job.offer = selection.descriptor;
    job.bytes = 0;
    const signal = job.controller.signal;
    const drained = attachment?.started();
    try {
      const dest = await realpath(directory);
      const pinned = attachment?.pinned ?? {path:dest,...await stat(dest)};
      const verify = async () => {
        signal.throwIfAborted();
        if (!current()) throw new FileJobError('cancelled');
        const actual = await lstat(dest);
        if (dest!==pinned.path || !actual.isDirectory() || actual.dev!==pinned.dev ||
            actual.ino!==pinned.ino || await realpath(directory)!==dest) throw new FileJobError('destination');
      };
      await verify();
      await requireReceiveCapacity(dest,selection.descriptor.size);
      for (const {path,identity,offer} of saved) {
        await verify();
        const file = await open(path,constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
        try {
          if (!sameFile(identity,await file.stat())) throw new FileJobError('source');
          let sealed;
          const base = job.bytes;
          // Recompute the digest while copying. Never share writable hard links
          // with the first destination or trust size and timestamps alone.
          job.receipt = await receiveCommittedFile({directory:dest,offer,maxBytes,signal,
            stream:file.createReadStream({autoClose:false}),
            remainingBytes:selection.descriptor.size - job.bytes,
            progress(bytes) {
              if (job !== active) return;
              job.timer.refresh();
              job.bytes = base + bytes;
              const now = Date.now();
              if (now - (job.lastProgress ?? 0) >= 200) {
                job.lastProgress = now;
                announce(job,'receiving');
              }
            },
            onCommit() {
              if ((job.savedCount ?? 0) + 1 === saved.length) sealPaste(job);
            },
            beforePublish:async (target,item) => {
              if (dest!==target) throw new FileJobError('destination');
              await verify();
              sealed=item;
            }});
          signal.throwIfAborted();
          if (active !== job) throw new FileJobError('cancelled');
          attachment?.stored(job.receipt,sealed);
          job.savedCount = (job.savedCount ?? 0) + 1;
          job.bytes = base + offer.size;
          announce(job,'receiving');
        } finally { await file.close(); }
      }
      if (!current() || active !== job) throw new FileJobError('cancelled');
      finish(job,'completed');
      return {id:job.id};
    } catch (error) {
      const reason=signal.aborted ? 'cancelled' : receiveFailure(error,'transfer');
      fail(job,reason,false);
      throw new FileJobError(reason);
    } finally { drained?.(); }
  }

  function pasteClipboard(id, directory, attachment, { waitForCompletion = false } = {}) {
    if (!allowFiles() || !clipboardEnabled || !allowClipboardReceive()) throw new FileJobError('receive-disabled');
    if (!online) throw new FileJobError('offline');
    if (active || drag || batch) throw new FileJobError('busy');
    const selection = clipboard.incoming;
    if (!selection?.descriptor || selection.id !== id) throw new FileJobError('source');
    checkPath(directory);
    if (selection.saved) return pasteSaved(selection,directory,attachment,waitForCompletion);
    if (selection.files) {
      const group = { id: randomBytes(16).toString('hex'), direction: 'incoming',
        count: selection.files.length, total: selection.descriptor.size, completed: 0, bytes: 0,
        expectedFiles: selection.files, targetDirectory: directory, selection: id, directPaste: !attachment,
        capture:selection.descriptor.folder ? undefined : selection };
      batch = group;
      waitForBatch(group);
      reportBatch(group, 'waiting');
      if (attachment) {
        group.attachment=attachment;
        group.pinnedDirectory=attachment.pinned;
      }
      // The native request must see a delayed disk failure or a user cancellation,
      // even when the batch size is only known after the source scans its folders.
      if (attachment || waitForCompletion) {
        return awaitNativeTransfer(group,'clipboard-paste',{selection:id});
      }
      send('clipboard-paste', group.id, { selection: id });
      return { id: group.id };
    }
    const job = begin(randomBytes(16).toString('hex'), 'incoming', 'waiting', undefined, !attachment && selection.descriptor);
    job.native = true;
    job.selection = id;
    job.descriptor = selection.descriptor;
    armIdleTimer(job, job.descriptor.size);
    if (!selection.descriptor.folder) job.capture = selection;
    job.attachment = attachment;
    job.pinnedDirectory = attachment?.pinned;
    job.targetDirectory = directory;
    return awaitNativeTransfer(job, 'clipboard-paste', { selection: id });
  }

  function awaitNativeTransfer(job, command, fields) {
    return new Promise((resolve, reject) => {
      job.complete = resolve;
      job.reject = reject;
      send(command, job.id, fields);
    });
  }

  function receivePreview({ id, name, size, folder, handoff }) {
    if (active || drag || batch) { send('drag-cancel', id); return; }
    const descriptor = fileDescriptor({ name, size, folder });
    try { validateFileDescriptor(descriptor, maxBytes); } catch { send('drag-cancel', id); return; }
    holdPreview({ id, direction: 'incoming', descriptor, handoff: handoff === true });
  }

  function receiveDragBatch({ id, count, total, handoff }) {
    if (active || drag || batch || !validManifest(count, total)) { send('drag-cancel', id); return; }
    holdPreview({ id, direction: 'incoming', count, total, bytes: 0, files: [], handoff: handoff === true });
  }

  function receiveDragItem({ id, index, name, size, folder }) {
    const preview = drag;
    if (preview?.id !== id || preview.direction !== 'incoming' || !preview.files || preview.descriptor) return;
    try {
      if (appendManifest(preview, index, fileDescriptor({ name, size, folder }))) {
        preview.names = uniqueDropNames(preview.files);
        preview.descriptor = { name: preview.names[0].name, size: preview.total };
      }
    } catch {
      closePreview(preview, true);
    }
  }

  function requestNextDrop(group) {
    if (group !== batch || !online || !group.dropRequests?.length || group.dropRequest || active || group.placing) return;
    const request = group.dropRequests.shift();
    group.dropRequest = request;
    waitForBatch(group, fileWaitMs(group.expectedFiles[request.index].size));
    reportBatch(group, 'waiting');
    send('drag-item', group.id, { index: request.index, ...(group.shell && { shell: true }) });
  }

  function commitDragItem(id, index, path, shell) {
    if (!online) throw new FileJobError('offline');
    if (!batch && !allowFiles()) throw new FileJobError('receive-disabled');
    checkPath(path);
    const preview = drag?.id === id && drag.direction === 'incoming' && drag.descriptor && drag.files ? drag : undefined;
    const group = batch?.id === id && batch.dropRequests ? batch : undefined;
    const files = preview?.files ?? group?.expectedFiles;
    if (!Array.isArray(files) || !Number.isInteger(index) || !files[index] || (group && (group.shell !== shell
      || group.requested.has(index) || group.targetDirectory !== dirname(path)))) throw new FileJobError('source');
    const targetName = basename(path);
    validateFileDescriptor({ name: targetName, size: files[index].size }, maxBytes);
    const transfer = group ?? { id, edgeDrag:preview.handoff, direction: 'incoming', count: files.length, total: preview.total, bytes: 0,
      completed: 0, expectedFiles: files, targetDirectory: dirname(path), dropRequests: [], requested: new Set(), shell };
    if (preview) {
      closePreview(preview);
      batch = transfer;
    }
    return new Promise((resolve, reject) => {
      transfer.requested.add(index);
      transfer.dropRequests.push({ index, targetName, resolve, reject });
      requestNextDrop(transfer);
    });
  }

  function commitDrag(id, path, shell = false) {
    if (!online) throw new FileJobError('offline');
    if (!allowFiles()) throw new FileJobError('receive-disabled');
    if (active || drag?.id !== id || drag.direction !== 'incoming' || !drag.descriptor || drag.files) throw new FileJobError('source');
    checkPath(path);
    const targetName = basename(path);
    validateFileDescriptor({ name: targetName, size: drag.descriptor.size }, maxBytes);
    const descriptor = drag.descriptor;
    const edgeDrag=drag.handoff;
    closePreview(drag);
    const job = begin(id, 'incoming', 'waiting');
    job.native = true;
    job.shell = shell;
    job.edgeDrag=edgeDrag;
    job.descriptor = descriptor;
    armIdleTimer(job, descriptor.size);
    job.targetName = targetName;
    job.targetDirectory = dirname(path);
    return awaitNativeTransfer(job, 'drag-commit', shell ? { shell: true } : {});
  }

  function startSourceDrag(id, shell) {
    if (active?.id === id && active.native && active.direction === 'outgoing') return;
    if (active || drag?.id !== id || drag.direction !== 'outgoing' || !drag.descriptor || drag.items) {
      send('fail', id, { reason: 'cancelled' });
      return;
    }
    const selection = drag;
    closePreview(drag);
    if (!allowFiles()) { send('fail', id, { reason: 'receive-disabled' }); return; }
    startNativeSource(id, selection, shell === true);
  }

  function startSourceDragItem(id, index, shell) {
    const preview = drag?.id === id && drag.direction === 'outgoing' && drag.items ? drag : undefined;
    const group = batch?.id === id && batch.requestedSlots ? batch : undefined;
    const items = preview?.items ?? group?.items;
    if (!items || !Number.isInteger(index) || !items[index] || (group && (group.shell !== shell || group.requested.has(index)))) {
      send('batch-fail', id, { reason: 'source' });
      return;
    }
    const transfer = group ?? { id, edgeDrag:preview.handoff, direction: 'outgoing', count: items.length, total: preview.total,
      bytes: 0, completed: 0, items, requestedSlots: [], requested: new Set(), shell };
    if (preview) {
      closePreview(preview);
      if (!allowFiles()) { send('batch-fail', id, { reason: 'receive-disabled' }); return; }
      batch = transfer;
    }
    transfer.requested.add(index);
    transfer.requestedSlots.push(index);
    nextBatchItem(transfer);
  }

  function startClipboardPaste(id, selectionId) {
    if (active?.id === id && active.direction === 'outgoing') return;
    if (active || drag || batch) { send('fail', id, { reason: 'busy' }); return; }
    const selection = clipboard.outgoing;
    if (!allowFiles() || !clipboardEnabled || !allowClipboardSend() || !selection?.descriptor || selection.id !== selectionId) {
      send('fail', id, { reason: 'cancelled' });
      return;
    }
    if (selection.items) {
      const group = { id, direction: 'outgoing', count: selection.items.length, total: selection.descriptor.size,
        completed: 0, bytes: 0, items: selection.items, selection: selectionId };
      batch = group;
      if (selection.items.some(item => deferredFolder(item.descriptor))) {
        group.total = undefined;
        group.items = undefined;
        group.scanning = new AbortController();
        reportBatch(group, 'preparing');
        void prepareBatch(group, selection.items.map(item=>item.path), selection.items);
      } else nextBatchItem(group);
      return;
    }
    startNativeSource(id, selection, false, selectionId);
  }

  function startNativeSource(id, { path, identity, folderIdentity, sha256, handoff }, shell = false, selection, retry = false) {
    const job = begin(id, 'outgoing', 'preparing');
    job.native = true;
    job.shell = shell;
    job.edgeDrag=handoff;
    job.identity = identity;
    job.folderIdentity = folderIdentity;
    job.sha256 = sha256;
    job.selection = selection;
    job.retry = retry;
    void prepareSource(job, path);
  }

  async function prepareSource(job, path) {
    const signal = job.controller.signal;
    let stage = 'metadata';
    const notifyPeer = job.native === true || Boolean(job.batch);
    job.sourceTimer = setTimeout(() => {
      if (job !== active) return;
      job.sourceStall = stage;
      if (job.batch) job.batch.sourceStall = stage;
      fail(job, 'source', notifyPeer);
    }, sourceReadTimeout).unref();
    const progress = () => {
      signal.throwIfAborted();
      job.sourceTimer.refresh();
      job.timer.refresh();
    };
    // Reads are already asynchronous. Give pending input/IPC a full turn
    // between groups of hashes even when storage serves from cache.
    let nextTurn = performance.now() + 4;
    const hashBlock = async (hash, bytes) => {
      progress();
      hash.update(bytes);
      if (performance.now() >= nextTurn) {
        await yieldTurn();
        signal.throwIfAborted();
        nextTurn = performance.now() + 4;
      }
    };
    try {
      const initial = await lstat(path);
      progress();
      if (initial.isSymbolicLink()) throw new FileJobError('source');
      if (job.identity && !sameFile(initial, job.identity)) throw new FileJobError('source');
      const hash = createHash('sha256');
      let size;
      if (initial.isDirectory()) {
        progress();
        // A mixed clipboard batch enumerated this directory once to resolve
        // its total. Its reader still rechecks every file before and after I/O.
        job.folder ??= await describeFolder(path, maxBytes, signal, progress);
        if (job.folderIdentity && job.folderIdentity !== job.folder.identity) throw new FileJobError('source');
        job.folderIdentity = job.folder.identity;
        progress();
        stage = 'reading';
        size = job.folder.size;
        for (let offset = 0; offset < size; offset += sourceReadBlock) {
          await hashBlock(hash, await job.folder.read(offset, Math.min(sourceReadBlock, size - offset)));
        }
        stage = 'verifying';
        if (!sameFile(await lstat(path), initial)) throw new FileJobError('source');
        job.identity = initial;
      } else {
        if (!initial.isFile()) throw new FileJobError('source');
        if (!Number.isSafeInteger(initial.size) || initial.size > maxBytes) throw new FileJobError('limit');
        stage = 'opening';
        // A local source can change type between stat and open. Avoid blocking on a replacement FIFO.
        const file = await open(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0) | (constants.O_NOFOLLOW ?? 0));
        if (active !== job) { await file.close(); return; }
        job.file = file;
        progress();
        stage = 'metadata';
        const selected = await file.stat();
        progress();
        if (!selected.isFile() || selected.size > maxBytes || !sameFile(selected, initial)) {
          throw new FileJobError('source');
        }
        stage = 'reading';
        const buffer = Buffer.allocUnsafe(Math.min(selected.size, sourceReadBlock));
        for (let offset = 0; offset < selected.size;) {
          const length = Math.min(buffer.length, selected.size - offset);
          const { bytesRead } = await file.read(buffer, 0, length, offset);
          if (bytesRead === 0) throw new FileJobError('source');
          await hashBlock(hash, buffer.subarray(0, bytesRead));
          offset += bytesRead;
        }
        stage = 'verifying';
        if (!sameFile(await file.stat(), selected)) throw new FileJobError('source');
        job.identity = selected;
        size = selected.size;
      }
      signal.throwIfAborted();
      job.path = path;
      job.offer = { ...fileDescriptor({ name: basename(path), size, folder: Boolean(job.folder) }), sha256: hash.digest('hex') };
      if (job.sha256 && job.offer.sha256 !== job.sha256) throw new FileJobError('source');
      validateFileOffer(job.offer, maxBytes);
      const group = job.batch;
      if (!canStart(job)) throw new FileJobError('receive-disabled');
      if ((group ?? job).retry && !canRepeat((group ?? job).selection, 'outgoing')) throw new FileJobError('cancelled');
      send('offer', job.id, { ...job.offer, ...(job.native && { native: true }),
        ...(!(group ?? job).directSend && { retry: 1 }),
        ...(group && { batch: { id: group.id, index: group.completed, count: group.count, total: group.total } }) });
      announce(job, 'waiting');
    } catch (error) {
      fail(job, error.reason ?? 'source', notifyPeer);
    } finally {
      clearTimeout(job.sourceTimer);
    }
  }

  function submit(path, identity, item) {
    if (!allowFiles()) throw new FileJobError('receive-disabled');
    if (!online) throw new FileJobError('offline');
    if (active || drag || batch) throw new FileJobError('busy');
    checkPath(path);
    const job = begin(randomBytes(16).toString('hex'), 'outgoing', 'preparing');
    job.directSend = true;
    job.identity = identity;
    job.folderIdentity = item?.folderIdentity;
    job.sha256 = item?.sha256;
    void prepareSource(job, path);
    return { id: job.id };
  }

  function submitBatch(paths, selectedItems) {
    if (!allowFiles()) throw new FileJobError('receive-disabled');
    if (!online) throw new FileJobError('offline');
    if (active || drag || batch) throw new FileJobError('busy');
    countPaths(paths, 1);
    if (paths.length === 1) return submit(paths[0], selectedItems?.[0]?.identity, selectedItems?.[0]);
    for (const path of paths) checkPath(path);
    const group = { id: randomBytes(16).toString('hex'), direction: 'outgoing',
      count: paths.length, completed: 0, bytes: 0, directSend: true };
    batch = group;
    reportBatch(group, 'preparing');
    void prepareBatch(group, paths, selectedItems);
    return { id: group.id };
  }

  async function retryReceive(record, directory) {
    const check = () => {
      if (record !== nativeRetry || record.until <= Date.now()) throw new FileJobError('source');
      if (!canRepeat(record.selection, 'incoming')) throw new FileJobError('receive-disabled');
      if (active || drag || batch) throw new FileJobError('busy');
    };
    check();
    // A Finder promise or Explorer staging path is not a reusable destination.
    // A user must always choose the directory again on this computer.
    if (typeof directory !== 'string' || !isAbsolute(directory) || directory.includes('\0')
        || (process.platform === 'win32' && !/^[A-Za-z]:[\\/]/.test(directory))) throw new FileJobError('destination');
    let pinnedDirectory;
    const { files, selection } = record;
    const total = sumSizes(files);
    try {
      const path = await realpath(directory);
      const entry = await stat(path);
      if (!entry.isDirectory()) throw new FileJobError('destination');
      await access(path, constants.W_OK);
      await requireReceiveCapacity(path, receiveBytesNeeded(files[0], total));
      pinnedDirectory = { path, dev: entry.dev, ino: entry.ino };
    } catch (error) {
      throw new FileJobError(receiveFailure(error, 'destination'));
    }
    check(); // A concurrent click, new copy or link change must invalidate this request.
    clearNativeRetry();
    const id = randomBytes(16).toString('hex');
    const props = { selection, pinnedDirectory, targetDirectory: pinnedDirectory.path, retry: true };
    if (files.length > 1) {
      batch = { id, direction: 'incoming', expectedFiles: files, count: files.length, total, completed: 0, bytes: 0, ...props };
      waitForBatch(batch);
      reportBatch(batch, 'waiting');
    } else {
      const job = begin(id, 'incoming', 'waiting');
      armIdleTimer(job, files[0].size);
      Object.assign(job, props, { native: true, descriptor: files[0] });
    }
    send('retry-native', id, { previous: record.id });
    return { id };
  }

  function repeatNativeSource(id, previous) {
    const record = nativeRetry;
    if (active?.id === id || batch?.id === id || id === previous) return;
    if (active || batch || drag) {
      send('fail', id, { reason: 'busy' });
      return;
    }
    if (!record?.items || record.id !== previous || record.until <= Date.now()
        || !canRepeat(record.selection, 'outgoing')) {
      send('fail', id, { reason: 'source' });
      return;
    }
    clearNativeRetry();
    const { items, selection } = record;
    if (items.length === 1) {
      startNativeSource(id, items[0], false, selection, true);
      return;
    }
    batch = { id, direction: 'outgoing', count: items.length, completed: 0, bytes: 0, selection, retry: true };
    reportBatch(batch, 'preparing');
    void prepareBatch(batch, items.map(item => item.path), items);
  }

  function retry(id, directory, receipt) {
    if (directory !== undefined || receipt !== undefined) {
      if (!nativeRetry?.files || nativeRetry.id !== id || nativeRetry.receipt !== receipt) throw new FileJobError('source');
      return retryReceive(nativeRetry, directory);
    }
    if (!retryableSend || retryableSend.id !== id) throw new FileJobError('source');
    const { items } = retryableSend;
    return submitBatch(items.map(({ path }) => path), items);
  }

  async function prepareBatch(group, paths, selectedItems) {
    try {
      const snapshot = Boolean(group.scanning);
      group.scanning ??= new AbortController();
      const { items, total } = await describeBatch(paths, false, group.scanning.signal, snapshot);
      if (group !== batch) return;
      if (group.selection && !canRepeat(group.selection,'outgoing')) throw new FileJobError('cancelled');
      if (selectedItems && items.some(({ identity, folderIdentity }, index) =>
        !sameFile(identity, selectedItems[index].identity) ||
        (!deferredFolder(selectedItems[index].descriptor) && folderIdentity !== selectedItems[index].folderIdentity))) {
        throw new FileJobError('source');
      }
      if (selectedItems) items.forEach((item, index) => { item.sha256 = selectedItems[index].sha256; });
      group.total = total;
      group.items = items;
      nextBatchItem(group);
    } catch (error) {
      endBatch(group, 'failed', error.reason ?? 'source', group.retry === true || Boolean(group.selection));
    }
  }

  function incomingBatch(metadata, size) {
    const { id, index, count, total } = metadata;
    if (typeof id !== 'string' || !idPattern.test(id) || !Number.isInteger(count) || count < 2
      || !Number.isInteger(total) || total < size) throw new FileJobError('source');
    if (count > maxBatchFiles || total > maxBatchBytes) throw new FileJobError('limit');
    const group = batch ?? { id, direction: 'incoming', count, total, completed: 0, bytes: 0 };
    if (group.selection && group.expectedFiles && group.id===id && group.count===count &&
        group.completed === 0 && index === 0) {
      const deferred = group.expectedFiles.filter(deferredFolder).length;
      if (deferred) {
        const unknown = total - sumSizes(group.expectedFiles);
        if (unknown < deferred * 6) throw new FileJobError('source');
        if (Math.ceil(unknown / deferred) > maxArchiveBytes) throw new FileJobError('limit');
        group.total = total;
      }
    }
    if (group.direction !== 'incoming' || id !== group.id || index !== group.completed || count !== group.count
      || total !== group.total || size > total - group.bytes || (index === count - 1 && size !== total - group.bytes)) {
      throw new FileJobError('source');
    }
    return group;
  }

  async function receiveOffer({ id, name, size, folder, sha256, native, batch: metadata, retry }) {
    // A repeated control frame must not reject the original live request.
    if (active?.id === id && active.direction === 'incoming' && active.offer) return;
    if (metadata && closedBatches.has(metadata.id)) {
      send('fail', id, { reason: 'cancelled' });
      return;
    }
    if (batch?.direction === 'incoming' && metadata?.id === batch.id &&
        Number.isInteger(metadata.index) && metadata.index >= 0 && metadata.index < batch.completed) return;
    const reserved = native === true && active?.id === id && active.direction === 'incoming' && active.native
      && active.state === 'waiting' && !active.offer;
    if ((active || drag || (batch && metadata?.id !== batch.id)) && !reserved) { send('fail', id, { reason: 'busy' }); return; }
    if (native === true && !reserved) { send('fail', id, { reason: 'source' }); return; }
    const reservedBatch = batch?.targetDirectory && metadata?.id === batch.id ? batch : undefined;
    // prepareSource includes retry:1 only for receiver-initiated offers.
    // Even item zero must match a live paste, drop or retry reservation.
    if (retry === 1 && !reserved && !reservedBatch) { send('fail', id, { reason: 'source' }); return; }
    const pinned = batch?.receiveDirectory && metadata?.id === batch.id ? batch.receiveDirectory : undefined;
    if (!reserved && !reservedBatch && !pinned && (!receiveDirectory || !allowFiles())) { send('fail', id, { reason: 'receive-disabled' }); return; }
    const offer = { ...fileDescriptor({ name, size, folder }), sha256 };
    let group;
    try {
      validateFileOffer(offer, maxBytes);
      if (metadata !== undefined) {
        if (native === true || metadata === null) throw new FileJobError('source');
        group = incomingBatch(metadata, size);
        if (group.dropRequests && !group.dropRequest) throw new FileJobError('source');
        const expected = group.expectedFiles?.[group.dropRequest?.index ?? group.completed];
        if (expected && !matchesOffer(expected, offer, group.selection)) throw new FileJobError('source');
      }
      if (reserved && !matchesOffer(active.descriptor, offer, active.selection)) throw new FileJobError('source');
    } catch (error) {
      const reason = error.reason === 'limit' ? 'limit' : 'source';
      if (reserved) fail(active, reason);
      else if (reservedBatch) endBatch(reservedBatch, 'failed', reason, true);
      else send('fail', id, failureFields(reason));
      return;
    }
    if (group) {
      batch = group;
      group.receiveDirectory ??= group.targetDirectory ?? receiveDirectory;
      clearTimeout(group.timer);
    }
    const job = reserved ? active : begin(id, 'incoming', 'preparing', group);
    job.offer = offer;
    if (reserved) armIdleTimer(job);
    job.targetName = group?.dropRequest?.targetName ?? job.targetName;
    if (reserved) announce(job, 'preparing');
    const signal = job.controller.signal;
    try {
      job.directory = await realpath(job.targetDirectory ?? group?.receiveDirectory ?? receiveDirectory);
      await access(job.directory, constants.W_OK);
      const directory = await stat(job.directory);
      if (!directory.isDirectory()) throw new FileJobError('destination');
      const pinnedDirectory = (group ?? job).pinnedDirectory;
      if (pinnedDirectory && (job.directory !== pinnedDirectory.path || directory.dev !== pinnedDirectory.dev
          || directory.ino !== pinnedDirectory.ino)) throw new FileJobError('destination');
      (group ?? job).pinnedDirectory ??= { path: job.directory, dev: directory.dev, ino: directory.ino };
      if (job.targetName) {
        const target = await lstat(join(job.directory, job.targetName)).catch(error => {
          if (error.code !== 'ENOENT') throw error;
        });
        if (target) throw new FileJobError('destination');
      }
      job.remainingBytes = group ? group.total - group.bytes : offer.size;
      (group ?? job).attachment?.reserve?.(offer, job.remainingBytes);
      await requireReceiveCapacity(job.directory, receiveBytesNeeded(offer, job.remainingBytes));
      signal.throwIfAborted();
      if (!canStart(job)) throw new FileJobError('receive-disabled');
      if ((group ?? job).retry && !canRepeat((group ?? job).selection, 'incoming')) throw new FileJobError('cancelled');
    } catch (error) {
      rejectDestination(job, receiveFailure(error, 'destination'), retry);
      return;
    }
    try {
      if (role === 'guest') {
        announce(job, 'waiting');
        send('accept', id);
      } else {
        announce(job, 'receiving');
        const ticket = randomBytes(16).toString('hex');
        const { port, result } = await listenResumableFile({ ...fileTransfer(job), ticket });
        signal.throwIfAborted();
        send('ready', id, { port, ticket });
        job.transferEndpoint = { port, ticket };
        job.receipt = await result;
        job.bytes = job.receipt.bytes;
        await rememberReceipt(job);
        finish(job, 'completed');
      }
    } catch (error) {
      fail(job, receiveFailure(error, 'transfer'));
    }
  }

  async function startHostSender(job) {
    if (!canStart(job)) return fail(job, 'receive-disabled');
    job.accepted = true;
    announce(job, 'sending');
    const ticket = randomBytes(16).toString('hex');
    const signal = job.controller.signal;
    try {
      const { port, result } = await listenResumableFile({ ...fileTransfer(job), ticket });
      signal.throwIfAborted();
      send('ready', job.id, { port, ticket });
      job.transferEndpoint = { port, ticket };
      await result;
      finish(job, 'completed');
    } catch (error) {
      fail(job, error.reason ?? 'transfer');
    }
  }

  async function startGuestTransfer(job, { port, ticket }) {
    try {
      if (job.direction === 'outgoing') {
        if (!canStart(job)) return fail(job, 'receive-disabled');
        job.accepted = true;
      }
      job.transferEndpoint = { port, ticket };
      announce(job, job.direction === 'outgoing' ? 'sending' : 'receiving');
      job.receipt = await connectResumableFile({ ...fileTransfer(job), port, ticket });
      if (job.receipt) {
        job.bytes = job.receipt.bytes;
        await rememberReceipt(job);
      }
      finish(job, 'completed');
    } catch (error) {
      fail(job, job.direction === 'incoming' ? receiveFailure(error, 'transfer') : error.reason ?? 'transfer');
    }
  }

  return {
    retry,
    submit,
    reserveRelay(id,kind) { return openLane(id,kind,'incoming'); },
    transferring() { return Boolean(active || batch) || [...lanes.values()].some(lane => lane.worker.transferring()); },
    ownsTransfer(id) { return active?.id === id || batch?.id === id; },
    setReceiveDirectory(directory) { receiveDirectory = directory; },
    resetDragPreview() {
      if (drag) closePreview(drag, true);
      if (!allowFiles()) { clearNativeRetry(); invalidateLanes(); }
    },
    submitBatch,
    previewFile,
    previewBatch,
    commitDrag,
    commitDragItem,
    copyClipboard,
    copyClipboardBatch,
    pasteClipboard,
    prepareAttachment,
    clipboardState() {
      const incoming = clipboard.incoming;
      if (incoming?.failure) return {enabled:clipboardEnabled, file:null, failure:{id:incoming.id,reason:incoming.failure}};
      return { enabled: clipboardEnabled, file: incoming ? { id: incoming.id, ...incoming.descriptor } : null };
    },
    clearIncomingClipboard() { clearClipboardAssembly(); clearClipboard('incoming'); },
    // Only withdraw clipboard offers. Confirmed folder drops and saves own
    // their transfer state independently of the current clipboard.
    leaveSharedDesk() {
      if (!clipboardAssembly?.directed) clearClipboardAssembly();
      if (!clipboard.incoming?.directed) clearClipboard('incoming');
      if (!clipboard.outgoing?.directed) clearClipboard('outgoing', true);
    },
    refreshClipboardAccess() {
      invalidateLanes();
      if (!allowFiles() || !allowClipboardSend()) clearClipboard('outgoing', true);
      if (!allowFiles() || !allowClipboardReceive()) {
        clearClipboardAssembly();
        clearClipboard('incoming');
      }
    },
    setClipboard(enabled) {
      if (typeof enabled !== 'boolean') throw new FileJobError('source');
      clipboardEnabled = enabled;
      invalidateLanes();
      if (!enabled) {
        clearClipboardAssembly();
        clearClipboard('outgoing', true);
        clearClipboard('incoming');
      }
      return { enabled };
    },
    reportShellDrop(id, accepted) {
      if (batch && batch.id === id && batch.dropRequests && batch.shell) {
        if (!accepted) {
          if (active?.batch === batch) fail(active, 'destination');
          else endBatch(batch, 'failed', 'destination', true);
        } else {
          if (!batch.placing) throw new FileJobError('source');
          sendResult('drag-result', id, { accepted });
          endBatch(batch, 'completed');
        }
        return;
      }
      const job = active;
      if (!job || job.id !== id || job.direction !== 'incoming' || !job.shell || job.state !== 'placing') {
        throw new FileJobError('source');
      }
      sendResult('drag-result', id, { accepted });
      finishShellJob(job, accepted);
    },
    noteDragRelease({id, release, x, y}) {
      if (!online || !allowFiles() || drag?.id !== id || drag?.direction !== 'incoming' ||
          !drag.handoff || !drag.armed || !drag.descriptor) return;
      if (release === 'cancelled') {
        localRelease = {release};
        return;
      }
      if (localRelease || !['remote','physical'].includes(release) ||
          ![x,y].every(n => Number.isSafeInteger(n) && Math.abs(n) < 10_000_000)) return;
      localRelease = {release,releaseX:x,releaseY:y};
    },
    nativePreview() {
      return drag?.direction === 'incoming' && drag.descriptor ? { id: drag.id, ...drag.descriptor,
        ...(drag.names && { files: drag.names }), ...(drag.handoff && { handoff: true }), ...localRelease } : null;
    },
    armIncoming(id) {
      if (!online) throw new FileJobError('offline');
      if (drag?.id !== id || drag.direction !== 'incoming' || !drag.handoff || !drag.descriptor) throw new FileJobError('source');
      if (drag.armed) return;
      armPreview(drag);
      send('drag-ready', id, ['win32', 'darwin'].includes(process.platform) ? { returnReady: true } : {});
    },
    captureOutgoing(id) { if (drag?.id === id && drag.direction === 'outgoing') drag.captured = true; },
    leaveEdge(id) {
      const preview = drag;
      if (preview?.id !== id || preview.direction !== 'outgoing' || preview.captured) return;
      if (!preview.armed) { closePreview(preview, true); return; }
      setTimeout(() => { if (!preview.captured) closePreview(preview, true); }, 120).unref();
    },
    cancelDrag(id) {
      if (drag?.id === id) closePreview(drag, true);
      else if (batch && batch.id === id && (batch.requestedSlots || batch.dropRequests)) {
        if (active?.batch === batch) fail(active, 'cancelled');
        else endBatch(batch, 'cancelled', 'cancelled', true);
      }
      else if (active?.id === id && active.native) fail(active, 'cancelled');
    },
    abandonDrag(id) {
      if (drag?.id === id) closePreview(drag, true);
    },
    cancel(id) {
      if ((batch?.id === id && batch?.sealed) || (active?.id === id && active?.sealed)) throw new FileJobError('busy');
      for (const lane of lanes.values()) if (lane.worker.ownsTransfer(id)) return lane.worker.cancel(id);
      if (batch && batch.id === id) {
        if (active?.batch === batch) fail(active, 'cancelled');
        else endBatch(batch, 'cancelled', 'cancelled', true);
        return;
      }
      if (!active || active.id !== id) throw new FileJobError('source');
      fail(active, 'cancelled');
    },
    setOnline(ready) {
      if (ready === online) return;
      online = ready;
      if (!ready) invalidateLanes(true);
      if (!ready && clipboard.incoming) cancelAttachment(clipboard.incoming.id);
      const job = active;
      if (ready) {
        if (recentResult && recentResult.expiresAt > Date.now()) {
          const { stored } = recentResult;
          if (stored && stored.expiresAt > Date.now()) send(stored.command, stored.id, stored.fields);
          send(recentResult.command, recentResult.id, recentResult.fields);
        }
        if (job?.recoverTimer) {
          clearTimeout(job.recoverTimer);
          job.recoverTimer = undefined;
          if (role === 'host' && job.state !== 'placing') send('ready', job.id, job.transferEndpoint);
          announce(job, job.state);
        }
        if (batch && !job) {
          waitForBatch(batch, batch.placing ? 120_000 : undefined);
          reportBatch(batch, batch.placing ? 'placing' : 'waiting');
          nextBatchItem(batch);
          if (batch) requestNextDrop(batch);
        }
        return;
      }
      if (drag) closePreview(drag);
      clearNativeRetry();
      clearClipboard('outgoing');
      clearClipboard('incoming');
      clearClipboardAssembly();
      if (!job) {
        if (batch) {
          if (batch.items || batch.direction === 'incoming') {
            waitForBatch(batch);
            reportBatch(batch, 'waiting');
          } else endBatch(batch, 'failed', 'offline');
        }
        return;
      }
      if (job.transferEndpoint) {
        job.recoverTimer = setTimeout(() => fail(job, 'offline'), fileRecoveryWindow).unref();
        announce(job, job.state);
      } else {
        fail(job, 'offline');
      }
    },
    stop() {
      online = false;
      invalidateLanes(true);
      recentResult = undefined;
      clearNativeRetry();
      if (drag) closePreview(drag);
      clearClipboard('outgoing');
      clearClipboard('incoming');
      clearClipboardAssembly();
      if (active) fail(active, 'offline', false);
      if (batch) endBatch(batch, 'failed', 'offline');
    },
    onFrame(line) {
      if (!online) return;
      let message;
      try { message = JSON.parse(line.slice(5)); } catch { return; }
      if (typeof message?.id !== 'string' || !idPattern.test(message.id)) return;
      const { id, command, port, ticket } = message;
      if (!relay) {
        if (Object.hasOwn(message,'relay')) {
          lanes.get(message.relay)?.route(message);
          return;
        }
        if (command === 'relay-open') {
          try { openLane(id,message.kind,'outgoing'); }
          catch { send('relay-reject',id); }
          return;
        }
        if (command === 'relay-ack') { lanes.get(id)?.ack(); return; }
        if (command === 'relay-reject' || command === 'relay-release') { lanes.get(id)?.close(false); return; }
      } else if (command === 'offer') {
        message.name = relay.selection.files?.[batch?.completed]?.name ?? relay.selection.descriptor.name;
      }
      if (command === 'batch-stored' && batch && batch.id === message.batchId && batch.item?.id === id) {
        batch.item.stored = true;
        nextBatchItem(batch);
        return;
      }
      if (command === 'batch-fail' && batch?.id === id && reasons.has(message.reason)) {
        const reason = failureReason(message);
        if (active?.batch === batch) rememberRejectedSource(active, message);
        if (active?.batch === batch) fail(active, reason, false);
        else endBatch(batch, reason === 'cancelled' ? 'cancelled' : 'failed', reason);
        return;
      }
      if (command === 'clipboard-rejected') {
        if (!relay && allowFiles() && clipboardEnabled && allowClipboardReceive() &&
            ['source','limit'].includes(message.reason) && acceptCopy(id,message.stamp,message.directed)) {
          clearClipboardAssembly();
          holdClipboard('incoming', {id, failure:message.reason, directed:message.directed});
          onCopyFailure(id);
        }
        return;
      }
      if (command === 'clipboard-file') { receiveClipboard(message); return; }
      if (command === 'clipboard-batch') { receiveClipboardBatch(message); return; }
      if (command === 'clipboard-batch-item') { receiveClipboardItem(message); return; }
      if (command === 'clipboard-clear') {
        if (clipboardAssembly?.id === id) clearClipboardAssembly();
        if (clipboard.incoming?.id === id) clearClipboard('incoming');
        return;
      }
      if (command === 'clipboard-paste') { startClipboardPaste(id, message.selection); return; }
      if (command === 'retry-native') { repeatNativeSource(id, message.previous); return; }
      if ((command==='drag-preview'||command==='drag-batch-preview') && !allowFiles()) {send('drag-cancel',id);return;}
      if (command === 'drag-preview') { receivePreview(message); return; }
      if (command === 'drag-batch-preview') { receiveDragBatch(message); return; }
      if (command === 'drag-batch-item') { receiveDragItem(message); return; }
      if (command === 'drag-item') { startSourceDragItem(id, message.index, message.shell === true); return; }
      if (command === 'drag-ready') {
        if (drag?.id === id && drag.direction === 'outgoing' && drag.handoff) armPreview(drag, message.returnReady === true);
        return;
      }
      if (command === 'drag-commit') { startSourceDrag(id, message.shell); return; }
      if (command === 'drag-cancel' && drag?.id === id) { closePreview(drag); return; }
      if (command === 'drag-result' && batch?.id === id && batch.shell && batch.direction === 'outgoing'
          && typeof message.accepted === 'boolean') {
        if (batch.placing) endBatch(batch, message.accepted ? 'completed' : 'failed', message.accepted ? null : 'destination');
        else batch.shellOutcome = message.accepted;
        return;
      }
      if (command === 'offer') { void receiveOffer(message); return; }
      if (command === 'fail' && batch?.id === id && batch.expectedFiles && !active && reasons.has(message.reason)) {
        endBatch(batch, 'failed', failureReason(message));
        return;
      }
      const job = active;
      if (job?.id !== id) return;
      if (command === 'drag-result' && job.shell && job.direction === 'outgoing' && typeof message.accepted === 'boolean') {
        if (job.state === 'placing') finishShellJob(job, message.accepted);
        else job.shellOutcome = message.accepted;
        return;
      }
      if (command === 'drag-cancel' && job.native && job.direction === 'incoming' && !job.offer) {
        fail(job, 'cancelled', false);
        return;
      }
      if (command === 'fail' && reasons.has(message.reason)) {
        rememberRejectedSource(job, message);
        fail(job, failureReason(message), false);
        return;
      }
      if (job.state !== 'waiting') return;
      if (role === 'host' && job.direction === 'outgoing' && command === 'accept') {
        void startHostSender(job);
      } else if (role === 'guest' && command === 'ready' && Number.isInteger(port) && port >= 1024 && port <= 65535
        && typeof ticket === 'string' && idPattern.test(ticket)) {
        void startGuestTransfer(job, { port, ticket });
      }
    },
  };
}
