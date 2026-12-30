// SPDX-License-Identifier: MPL-2.0
import { exceedsAttachmentLimit } from './attachment-cache.mjs';

// One in-memory queue per workspace, across all paired peers. A new clipboard
// selection changes the next request, never an already claimed batch.
const failure = reason => Object.assign(new Error('File relay unavailable'), {reason});
const retention = 15 * 60_000;

export function createFileRelay(cache, trusted, now = Date.now) {
  const tasks = new Map();
  const waiting = [];
  const presses = new Map();
  let running = 0;

  function current(task) {
    return task.state !== 'expired' && trusted() && tasks.get(task.id) === task && task.lane.valid() && task.expires > now();
  }

  function cancel(id) {
    const task = tasks.get(id);
    if (!task) return {};
    tasks.delete(id);
    presses.delete(id);
    const index = waiting.indexOf(task);
    if (index !== -1) waiting.splice(index, 1);
    task.lane.close();
    task.reject?.(failure('cancelled'));
    return {};
  }

  function sweep() {
    for (const task of tasks.values()) {
      if (current(task)) continue;
      if (task.state === 'expired' && now() >= task.removeAt) cancel(task.id);
      else if (task.state !== 'expired') {
        cancel(task.id);
        task.state = 'expired';
        task.removeAt = now() + 3000;
        tasks.set(task.id, task);
      }
    }
  }

  function claim(id, kind, jobs) {
    sweep();
    let task = tasks.get(id);
    if (task && (task.kind !== kind || !current(task))) throw failure('source');
    if (task) return task;
    if (!jobs || !trusted()) throw failure('offline');
    if (tasks.size >= 10) throw failure('busy');
    const lane = jobs.reserveRelay(id, kind);
    const { count, size } = lane.selection.descriptor;
    if (exceedsAttachmentLimit(count,size)) {
      lane.close();
      throw failure('limit');
    }
    task = { id, kind, lane, state: 'queued', percent: -1, expires: now() + 10_000 };
    tasks.set(id, task);
    return task;
  }

  async function run(task) {
    const { lane } = task;
    const selection = lane.selection;
    task.state = 'preparing';
    try {
      const paths = await cache.prepare(selection.files ?? [selection.descriptor],
        target => lane.receive(target), () => current(task), selection, {
          relay: true,
          progress(bytes, total) {
            task.percent = total ? Math.max(0, Math.min(99, Math.floor(100 * bytes / total))) : -1;
          }
        });
      if (!current(task)) throw failure('cancelled');
      lane.complete();
      task.state = 'ready';
      task.percent = 100;
      task.resolve(paths);
    } catch (error) {
      if (task.state !== 'expired') task.state = 'failed';
      task.reject(error);
    } finally {
      task.expires = now() + retention;
      task.pending = task.resolve = task.reject = undefined;
      running--;
      pump();
    }
  }

  function pump() {
    while (waiting.length && running < 2) {
      const task = waiting.shift();
      if (!current(task)) { cancel(task.id); continue; }
      running++;
      void run(task);
    }
  }

  async function prepare(id, kind, jobs, signal) {
    if (signal.aborted) throw failure('cancelled');
    const task = claim(id, kind, jobs);
    if (task.state === 'ready') {
      const files = await cache.verified(task.lane.selection);
      if (!files && tasks.get(id) === task) cancel(id);
      if (!files || !current(task) || signal.aborted) throw failure('source');
      return files;
    }
    if (!task.pending) {
      task.state = 'queued';
      task.percent = -1;
      task.expires = Infinity;
      const {promise,resolve,reject} = Promise.withResolvers();
      Object.assign(task, {pending:promise,resolve,reject});
      waiting.push(task);
    }
    const result = task.pending;
    task.readers = (task.readers ?? 0) + 1;
    const abort = () => {
      if (--task.readers === 0 && tasks.get(id) === task && task.pending === result) cancel(id);
    };
    signal.addEventListener('abort', abort, {once:true});
    pump();
    try {
      const files = await result;
      if (signal.aborted || !current(task)) throw failure('cancelled');
      return files;
    } finally {
      signal.removeEventListener('abort', abort);
      if (!signal.aborted) task.readers--;
    }
  }

  return {
    prepare, cancel,
    // The macOS keyboard tap and UI live in separate processes. Claim now,
    // but do not pull bytes until the UI acknowledges the native request.
    press({id,sequence}, jobs) {
      const file = jobs?.clipboardState().file;
      if (!trusted() || file?.id !== id) throw failure('source');
      if (exceedsAttachmentLimit(file.count,file.size)) throw failure('limit');
      sweep();
      const full = tasks.size >= 10 && !tasks.has(id);
      const {name,count,size,folder} = full ? file : claim(id, 'clipboard', jobs).lane.selection.descriptor;
      presses.set(full ? 'full' : id,{id,sequence,name,count:count ?? 1,size,folder:Boolean(folder),full});
      return {};
    },
    presses() {
      sweep();
      const entries = [...presses.values()];
      presses.clear();
      return entries;
    },
    states() {
      sweep();
      return [...tasks.values()].map(t => [t.id,t.state,t.percent].join(' ')).join('\n');
    },
    sweep
  };
}
