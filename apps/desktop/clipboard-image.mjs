// SPDX-License-Identifier: MPL-2.0
import { createHash, randomBytes } from 'node:crypto';
import { Readable } from 'node:stream';
import { acceptClipboardImage, downloadClipboardImage, sendCommittedFile, serveCommittedFile } from './file-channel.mjs';

export const maxClipboardImageBytes = 8 * 1024 * 1024;
const maxPixels = 32 * 1024 * 1024;
const imageLifetime = 15000;
const pngSignature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const ticketPattern = /^[a-f0-9]{32}$/;
const checksumPattern = /^[a-f0-9]{64}$/;

function validPng(body) {
  if (body.length < 57 || body.length > maxClipboardImageBytes || !body.subarray(0, 8).equals(pngSignature)
    || body.readUInt32BE(8) !== 13 || body.toString('ascii', 12, 16) !== 'IHDR') return false;
  const width = body.readUInt32BE(16);
  const height = body.readUInt32BE(20);
  if (!width || !height || width > 8192 || height > 8192 || width * height > maxPixels) return false;
  let hasData = false;
  for (let offset = 8; offset + 12 <= body.length;) {
    const size = body.readUInt32BE(offset);
    const type = body.toString('ascii', offset + 4, offset + 8);
    offset += size + 12;
    if (offset > body.length) return false;
    if (type === 'IDAT') hasData = true;
    if (type === 'IEND') {
      const padding = body.subarray(offset);
      return hasData && size === 0 && padding.length <= 16 && padding.every((byte) => byte === 0);
    }
  }
  return false;
}

function validSocket({ port, ticket }) {
  return Number.isInteger(port) && port > 1023 && port <= 65535 && typeof ticket === 'string' && ticketPattern.test(ticket);
}

export function createImageClipboard({ role, pair, address, send, onIncoming = () => {}, enabled = false,
  newerCopy = () => true, acceptCopy = () => true,
  onCopy = () => {}, onReceive = () => {}, onHistory = () => {}, allowSend = () => true, allowReceive = () => true }) {
  let online = false;
  let peerEnabled = false;
  let outgoing;
  let advertised;
  let receiving;
  let incoming;
  let incomingTarget;
  let incomingTimer;

  function emit(command, fields = {}) {
    send(`file ${JSON.stringify({ command: `clipboard-image-${command}`, ...fields })}`);
  }

  function stop(operation) {
    if (!operation) return;
    clearTimeout(operation.timer);
    operation.controller.abort();
  }

  function clearOutgoing(notify = false) {
    if (notify && online && advertised) {
      emit('clear', { id: advertised });
      advertised = undefined;
    }
    stop(outgoing);
    outgoing = undefined;
  }

  function clearIncoming() {
    stop(receiving);
    receiving = undefined;
    clearTimeout(incomingTimer);
    incoming = undefined;
    incomingTarget = undefined;
  }

  function setOnline(ready) {
    online = ready;
    peerEnabled = false;
    advertised = undefined;
    clearOutgoing();
    clearIncoming();
    if (ready && enabled) emit('setting', { enabled });
  }

  function setting(value) {
    enabled = value;
    if (!value) {
      clearIncoming();
      clearOutgoing(true);
    }
    if (online) emit('setting', { enabled });
  }

  function operation(id, expire) {
    const controller = new AbortController();
    const timer = setTimeout(expire, imageLifetime).unref();
    return { id, controller, timer };
  }

  async function serveImage(job, body, size, sha256) {
    try {
      const ticket = randomBytes(16).toString('hex');
      const listener = await serveCommittedFile({ pair, address, ticket, signal: job.controller.signal,
        openStream: () => Readable.from([body]) });
      if (outgoing !== job) return;
      advertised = job.id;
      emit('offer', { id: job.id, size, sha256, port: listener.port, ticket, ...job.metadata, ...(job.history && { history: true }) });
      await listener.result;
    } catch {
      // Clipboard changes and disconnects cancel the transfer.
    } finally {
      if (outgoing === job) clearOutgoing();
    }
  }

  function copy(body, historyId, metadata) {
    if (!online || !enabled || !peerEnabled || !allowSend() || !validPng(body)) return false;
    clearOutgoing(true);
    const id = historyId ?? randomBytes(16).toString('hex');
    const job = operation(id, () => clearOutgoing(true));
    outgoing = job;
    job.metadata = metadata;
    job.history = Boolean(historyId);
    if (!historyId) onCopy({ id, body: Buffer.from(body) });
    const size = body.length;
    const sha256 = createHash('sha256').update(body).digest('hex');
    if (role === 'host') void serveImage(job, body, size, sha256);
    else {
      job.body = body;
      advertised = id;
      emit('offer', { id, size, sha256, ...metadata, ...(job.history && { history: true }) });
    }
    return true;
  }

  async function receiveImage(message) {
    const { id, size, sha256, history } = message;
    if (!Number.isSafeInteger(size) || size < 57 || size > maxClipboardImageBytes
      || typeof sha256 !== 'string' || !checksumPattern.test(sha256)
      || (role === 'guest' && !validSocket(message)) || (!history && !newerCopy(id,message.stamp,message.directed))) return;
    clearIncoming();
    if (!history) onIncoming();
    const job = operation(id, clearIncoming);
    incomingTarget = message.directed;
    receiving = job;
    try {
      const options = { pair, address, size, sha256, signal: job.controller.signal };
      let body;
      if (role === 'guest') {
        body = await downloadClipboardImage({ ...options, port: message.port, ticket: message.ticket });
      } else {
        const ticket = randomBytes(16).toString('hex');
        const listener = await acceptClipboardImage({ ...options, ticket });
        if (receiving !== job) return;
        emit('ready', { id, port: listener.port, ticket });
        body = await listener.result;
      }
      if (receiving !== job || !allowReceive() || !validPng(body)) return;
      if (history) { onHistory({ id, body }); return; }
      if (!acceptCopy(id,message.stamp,message.directed)) return;
      incoming = { id, body };
      onReceive(incoming);
      incomingTimer = setTimeout(clearIncoming, imageLifetime).unref();
    } catch {
      // A partial or rejected image never reaches the system clipboard.
    } finally {
      if (receiving === job) {
        stop(job);
        receiving = undefined;
      }
    }
  }

  async function sendImage(job, { port, ticket }) {
    const body = job.body;
    job.body = undefined;
    try {
      await sendCommittedFile({ pair, address, port, ticket, signal: job.controller.signal, openStream: () => Readable.from([body]) });
    } catch {
      // Superseded copies are discarded.
    } finally {
      if (outgoing === job) clearOutgoing();
    }
  }

  return {
    setOnline,
    setting,
    copy,
    clearIncoming,
    leaveSharedDesk() {
      if (!incomingTarget) clearIncoming();
      if (outgoing && !outgoing.metadata?.directed) clearOutgoing(true);
    },
    revokeOutgoing() { clearOutgoing(true); },
    read() { return { enabled, incoming }; },
    acknowledge(id) { if (incoming?.id === id) clearIncoming(); },
    onFrame(message) {
      if (!online) return;
      if (message.command === 'clipboard-image-setting' && typeof message.enabled === 'boolean') {
        peerEnabled = message.enabled;
        if (!peerEnabled) {
          advertised = undefined;
          clearIncoming();
          clearOutgoing();
        }
        return;
      }
      const { id } = message;
      if (!enabled || !peerEnabled || typeof id !== 'string' || !ticketPattern.test(id)) return;
      if (message.command === 'clipboard-image-offer' && allowReceive()) void receiveImage(message);
      else if (message.command === 'clipboard-image-ready' && role === 'guest' && outgoing?.id === id && outgoing.body
        && validSocket(message)) void sendImage(outgoing, message);
      else if (message.command === 'clipboard-image-clear' && (receiving?.id === id || incoming?.id === id)) clearIncoming();
    },
  };
}
