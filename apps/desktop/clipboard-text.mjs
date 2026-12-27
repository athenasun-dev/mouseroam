// SPDX-License-Identifier: MPL-2.0
import { randomBytes } from 'node:crypto';

import { normalizeText, maxBundleBytes, plainPart } from './clipboard-rich.mjs';
export const maxClipboardTextBytes = maxBundleBytes;
const chunkBytes = 240;
const maxChunks = Math.ceil(maxClipboardTextBytes / chunkBytes);
const maxPendingAge = 15000;
const chunkPattern = /^clip(h?) ([a-f0-9]{32}) (\d{1,3}) (\d{1,3}) ([A-Za-z0-9+/]+={0,2})$/;

export function createTextClipboard({ send, enabled = false, onIncoming = () => {}, onCopy = () => {}, onReceive = () => {}, onHistory = () => {},
  supportsRich = () => false, allowSend = () => true, allowReceive = () => true }) {
  let online = false;
  let peerEnabled = false;
  let partial;
  let partialTimer;
  let incoming;
  let outboundTimer;
  let incomingTimer;

  function discardIncoming() {
    clearTimeout(incomingTimer);
    incoming = undefined;
  }

  function discardPartial() {
    clearTimeout(partialTimer);
    partial = undefined;
  }

  function discardPending() {
    clearTimeout(outboundTimer);
    discardPartial();
    discardIncoming();
  }

  function setOnline(ready) {
    online = ready;
    peerEnabled = false;
    discardPending();
    if (ready && enabled) send('clip on');
  }

  function setting(value) {
    enabled = value;
    if (!value) discardPending();
    if (online) send(value ? 'clip on' : 'clip off');
  }

  function copy(bytes, historyId) {
    if (!enabled || !peerEnabled || !online || !allowSend() || bytes.length === 0 || bytes.length > maxClipboardTextBytes) {
      return false;
    }
    bytes = normalizeText(bytes);
    if (!bytes) return false;
    clearTimeout(outboundTimer);
    const id = historyId ?? randomBytes(16).toString('hex');
    if (!historyId) onCopy({ id, body: Buffer.from(bytes) });
    if (!supportsRich()) bytes = plainPart(bytes);
    const count = Math.ceil(bytes.length / chunkBytes);
    let part = 0;
    function flush() {
      const start = part * chunkBytes;
      const data = bytes.subarray(start, start + chunkBytes).toString('base64');
      send(`clip${historyId ? 'h' : ''} ${id} ${part} ${count} ${data}`);
      part += 1;
      if (part < count) outboundTimer = setTimeout(flush, 2).unref();
    }
    flush();
    return true;
  }

  function onFrame(line) {
    if (!online) return;
    if (line === 'clip on' || line === 'clip off') {
      peerEnabled = line === 'clip on';
      if (!peerEnabled) discardPending();
      return;
    }
    if (!enabled || !peerEnabled || !allowReceive()) return;
    const match = chunkPattern.exec(line);
    if (!match) return;
    const [, history, id, index, total, data] = match;
    const part = Number(index);
    const count = Number(total);
    if (count < 1 || count > maxChunks || part >= count) return;
    const bytes = Buffer.from(data, 'base64');
    if (bytes.toString('base64') !== data || bytes.length > chunkBytes || (part < count - 1 && bytes.length !== chunkBytes)) return;
    if (part === 0) {
      if (!history) onIncoming();
      discardPartial();
      partial = { id, history, count, parts: [] };
      partialTimer = setTimeout(discardPartial, 6000).unref();
    }
    if (partial?.id !== id || partial.history !== history || partial.count !== count || partial.parts.length !== part) return;
    partial.parts.push(bytes);
    if (partial.parts.length !== count) return;
    const body = normalizeText(Buffer.concat(partial.parts), supportsRich());
    discardPartial();
    if (!body) return;
    if (history) { onHistory({ id, body }); return; }
    discardIncoming();
    incoming = { id, body };
    onReceive(incoming);
    incomingTimer = setTimeout(discardIncoming, maxPendingAge).unref();
  }

  return {
    copy,
    onFrame,
    setOnline,
    setting,
    receiveGroup(item) {
      discardPending();
      if (!item || !enabled || !allowReceive()) return;
      incoming = item;
      incomingTimer = setTimeout(discardIncoming, maxPendingAge).unref();
    },
    revokeOutgoing() { clearTimeout(outboundTimer); },
    clearIncoming() { discardPartial(); discardIncoming(); },
    read() { return { enabled, incoming }; },
    acknowledge(id) { if (incoming?.id === id) discardIncoming(); },
  };
}
