// SPDX-License-Identifier: MPL-2.0
import { spawn, spawnSync } from 'node:child_process';
import { Socket } from 'node:net';
import { fileURLToPath } from 'node:url';

const mac = process.platform === 'darwin';
const helper = fileURLToPath(new URL(mac ? './target/macos/MouseRoam' : './target/windows/PairStore.exe', import.meta.url));
const unavailable = () => Error('Pair protection unavailable');
const invalidPair = () => Object.assign(Error('Pairing record cannot be opened'), {code:'pair-invalid'});
const maxLine = 88 * 1024;
const valid = text => typeof text === 'string' && text.length > 0 && text.length <= maxLine &&
  Buffer.from(text, 'base64').toString('base64') === text;

// Only a single request is in flight on each private pipe. Never forward
// pairing material to the WebView, status channel, command line or logs.
function readLines(stream, receive, stop) {
  let pending = '';
  stream.setEncoding('latin1');
  stream.on('data', chunk => {
    pending += chunk;
    let end;
    while ((end = pending.indexOf('\n')) !== -1) {
      if (end > maxLine || !receive(pending.slice(0, end))) return stop();
      pending = pending.slice(end + 1);
    }
    if (pending.length > maxLine) stop();
  });
  stream.on('error', stop).on('end', stop).on('close', stop);
}

function createChannel(inherited, notify) {
  let current, child, writer, closed = false, denied = false;
  const queue = [];
  function rejectAccess() {
    if (!denied) notify('denied');
    denied = true;
  }
  function finish(result) {
    const item = current;
    current = undefined;
    clearTimeout(item.timer);
    if (item.mode !== 'quiet' && ['denied','locked','failed'].includes(result)) rejectAccess();
    else if (item.waiting) notify('ready');
    item.resolve(result);
  }
  function close() {
    if (closed) return;
    closed = true;
    if (current) finish('failed');
    for (const item of queue.splice(0)) {
      if (item.mode !== 'quiet') rejectAccess();
      item.resolve('failed');
    }
    writer?.destroy();
    child?.kill();
  }
  function receive(line) {
    if (!current) return false;
    if (line === 'waiting') {
      if (inherited || current.mode === 'quiet' || current.waiting) return false;
      clearTimeout(current.timer);
      current.waiting = true;
      notify('wait');
      return true;
    }
    if (!['pair-invalid','invalid','failed','denied','locked'].includes(line) &&
        !(line.startsWith('ok ') && valid(line.slice(3)))) return false;
    finish(line);
    queueMicrotask(pump);
    return true;
  }
  function pump() {
    if (current || closed) return;
    if (denied) {
      for (const item of queue.splice(0)) item.resolve('denied');
    }
    current = queue.shift();
    if (!current) { if (inherited) writer?.unref(); return; }
    try {
      if (!writer) {
        if (inherited) {
          writer = new Socket({fd: 4, readable: true, writable: true});
          readLines(writer, receive, close);
        } else {
          const env = {};
          for (const name of ['HOME','TMPDIR','PATH','LANG','USER','LOGNAME']) {
            if (process.env[name]) env[name] = process.env[name];
          }
          child = spawn(helper, ['--serve'], {stdio: ['pipe','pipe','ignore'], env});
          child.on('error', close).on('close', close);
          writer = child.stdin;
          writer.on('error', close);
          readLines(child.stdout, receive, close);
        }
      }
      if (inherited) writer.ref();
      else current.timer = setTimeout(close, 7000);
      writer.write(current.mode + ' ' + current.data + '\n');
    } catch { close(); }
  }
  function request(mode, data) {
    if (closed || queue.length >= 64 || !valid(data)) {
      if (mode !== 'quiet') rejectAccess();
      return Promise.resolve('failed');
    }
    return new Promise(resolve => { queue.push({mode, data, resolve}); pump(); });
  }
  return {request, close};
}

let channel;
export function ownPairStore(notify) {
  if (!mac) return;
  channel = createChannel(false, notify);
  return channel;
}
export function inheritPairStore() {
  if (!mac || process.env.MOUSEROAM_PAIR_PIPE !== '1') return;
  delete process.env.MOUSEROAM_PAIR_PIPE;
  if (!process.connected) throw unavailable();
  channel = createChannel(true, () => {});
  process.once('disconnect', channel.close);
}

// The launcher's worker can save a newly confirmed pairing. Its relay
// may only open an existing record silently. No network listener is used.
export function pairOptions(options) {
  if (!channel) return options;
  return {...options, stdio: [...options.stdio, 'pipe'], env: {...options.env, MOUSEROAM_PAIR_PIPE:'1'}};
}
export function servePairs(child, quietOnly) {
  if (!channel) return;
  const pipe = child.stdio[4];
  let busy = false;
  readLines(pipe, line => {
    const split = line.indexOf(' ');
    const mode = line.slice(0, split), data = line.slice(split + 1);
    if (busy || !['open','quiet','seal'].includes(mode) || !valid(data)) return false;
    busy = true;
    const quiet = quietOnly();
    const answer = quiet && mode === 'seal' ? Promise.resolve('failed') :
      channel.request(quiet ? 'quiet' : mode, data);
    answer.then(result => {
      busy = false;
      if (pipe.writable) pipe.write(result + '\n');
    });
    return true;
  }, () => pipe.destroy());
  child.once('exit', () => pipe.destroy());
}

async function protect(mode, input) {
  if (mac) {
    const store = channel ?? createChannel(false, () => {});
    try {
      const line = await store.request(mode, input.toString('base64'));
      if (mode !== 'seal' && line === 'pair-invalid') throw invalidPair();
      if (!line.startsWith('ok ')) throw unavailable();
      return Buffer.from(line.slice(3), 'base64');
    } finally { if (!channel) store.close(); }
  }
  const result = spawnSync(helper, [mode === 'quiet' ? 'open' : mode],
    {input, windowsHide:true, timeout:30000, maxBuffer:65536});
  // The Windows helper reserves 42 for a recognized DPAPI record rejected
  // as invalid data. A timeout, denied access or unavailable profile is not it.
  if (mode !== 'seal' && !result.error && result.status === 42 && result.stdout?.length === 0) throw invalidPair();
  if (result.status !== 0 || !result.stdout?.length) throw unavailable();
  return result.stdout;
}
export async function encodePair(pair) {
  const data = JSON.stringify(pair);
  if (process.env.CROSSSCREEN_PROTECT_PAIR !== '1') return data;
  return JSON.stringify({sealedV1:(await protect('seal', Buffer.from(data))).toString('base64')});
}
export async function decodePair(data, {quiet = false} = {}) {
  const record = JSON.parse(data);
  if (!Object.hasOwn(record, 'sealedV1')) return record;
  // Never offer to replace an unrecognized or mixed-version envelope.
  if (Object.keys(record).length !== 1 || !valid(record.sealedV1)) throw unavailable();
  return JSON.parse((await protect(quiet ? 'quiet' : 'open', Buffer.from(record.sealedV1,'base64'))).toString());
}
