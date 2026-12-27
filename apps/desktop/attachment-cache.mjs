// SPDX-License-Identifier: MPL-2.0
// A worker owns one workspace. Never accept a cache directory or a path list
// from a peer, renderer, or native caller. Only committed files can be handed out.
import {createHash} from 'node:crypto';
import {lstat, mkdir, mkdtemp, open, readFile, readdir, realpath, rmdir, unlink, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {basename, dirname, join, resolve} from 'node:path';
import {validateFileDescriptor} from './file-receipt.mjs';

const budget = 1024 ** 3;
const lifetime = 24 * 60 * 60 * 1000;
const failure = reason => Object.assign(new Error('Attachment unavailable'), {reason});
const identity = s => [s.dev, s.ino, s.birthtimeNs].join(':');
const stamp = s => [identity(s), s.size, s.mtimeNs].join(':');
const inspect = path => lstat(path, {bigint:true});

// A Windows writer may not publish its final last-write time until close.
// Pin the verified handle's identity, then sample the timestamp used for
// receipts. A timestamp change must never excuse a content substitution.
export async function sealAttachment(stage, offer) {
  const before = await stage.file.stat({bigint:true});
  await stage.file.close();
  await stage.verify(offer.size);
  const after = await inspect(stage.temporary);
  if (!after.isFile() || after.nlink !== 1n || identity(before) !== identity(after) ||
      before.size !== after.size || after.size !== BigInt(offer.size)) throw failure('destination');
  if (before.mtimeNs !== after.mtimeNs) {
    const reader = await open(stage.temporary,'r');
    try {
      const opened = await reader.stat({bigint:true});
      if (!opened.isFile() || stamp(opened) !== stamp(after)) throw failure('destination');
      const digest = createHash('sha256');
      for await (const block of reader.createReadStream({autoClose:false})) digest.update(block);
      if (digest.digest('hex') !== offer.sha256 || stamp(await reader.stat({bigint:true})) !== stamp(after))
        throw failure('destination');
    } finally { await reader.close(); }
  }
  return after;
}

async function directory(path, expected) {
  const s = await inspect(path);
  if (!s.isDirectory() || (expected && identity(s) !== expected)
      || (process.getuid && (Number(s.uid) !== process.getuid() || (s.mode & 0o077n) !== 0n))
      || await realpath(path) !== path) throw failure('destination');
  return s;
}

async function checkedFile(path, item) {
  validateFileDescriptor(item, budget);
  const file = join(path, item.name);
  const s = await inspect(file);
  if (!s.isFile() || s.nlink !== 1n || Number(s.size) !== item.size || stamp(s) !== item.stamp) {
    throw failure('destination');
  }
  return file;
}

// Receipts live outside the payload directory so even a file named like an
// internal marker can never become one. Don't remove replaced or extra files.
async function retire(path, record) {
  await directory(path, record.directory);
  for (const item of record.files) {
    await directory(path, record.directory);
    const file = await checkedFile(path, item).catch(()=>null);
    if (file) await unlink(file).catch(()=>{});
  }
  await directory(path, record.directory);
  await rmdir(path);
}

export function createAttachmentCache(scope, {base = tmpdir(), now = Date.now} = {}) {
  const suffix = createHash('sha256').update(resolve(scope)).digest('hex').slice(0,24);
  // The key is the local, live incoming selection, never a peer-supplied ID.
  // A reconnect, a second peer or a new copy cannot inherit another receipt.
  const prepared = new WeakMap();
  let busy = false, sweeping;
  async function root(create) {
    const path = join(await realpath(base), 'mouseroam-attachments-' + suffix);
    if (create) await mkdir(path,{mode:0o700}).catch(error=>{if(error.code!=='EEXIST')throw error;});
    await directory(path);
    return path;
  }
  async function sweep(parent) {
    let used=0, count=0;
    for (const name of await readdir(parent)) {
      if (!/^job-[a-zA-Z0-9]{6}$/.test(name)) continue;
      const path=join(parent,name), marker=path+'.json';
      const dir=await directory(path);
      try {
        const meta=await inspect(marker);
        if (!meta.isFile() || meta.nlink!==1n || meta.size>32768n) throw failure('destination');
        const receipt=JSON.parse(await readFile(marker,'utf8'));
        if (receipt.directory===identity(dir) && Number.isSafeInteger(receipt.expires)
            && receipt.expires<=now() && Array.isArray(receipt.files) && receipt.files.length<=16) {
          await retire(path,receipt);
          if (stamp(await inspect(marker))===stamp(meta)) await unlink(marker);
          continue;
        }
      } catch { /* Missing or changed receipts confer no cleanup authority. */ }
      count++;
      for(const entry of await readdir(path)) {
        const file=await inspect(join(path,entry));
        if(file.isFile())used+=Number(file.size);
      }
    }
    return {used,count};
  }

  async function prune() {
    if (busy || sweeping) return;
    sweeping=root(false).then(sweep).catch(()=>{});
    try { await sweeping; } finally { sweeping=undefined; }
  }

  async function reuse(parent, entry) {
    const {path,record,markerStamp}=entry;
    if (dirname(path)!==parent || record.expires<=now()) return null;
    await directory(path,record.directory);
    if (stamp(await inspect(path+'.json'))!==markerStamp) return null;
    const paths=await Promise.all(record.files.map(item=>checkedFile(path,item)));
    const times=await Promise.all(paths.map(async file=>(await inspect(file)).ctimeNs));
    return times.every((t,i)=>t===entry.times[i]) ? paths : null;
  }

  async function prepare(descriptors, receive, current, selection) {
    if (busy) throw failure('busy');
    if (!Array.isArray(descriptors) || !descriptors.length || descriptors.length>16) throw failure('source');
    let size=0;
    for(const file of descriptors) {
      validateFileDescriptor(file,budget);
      if(file.folder)throw failure('source');
      size+=file.size;
    }
    if(size>budget) throw failure('full');
    busy=true;
    let path,record,draining,markerStamp;
    try {
      if (sweeping) await sweeping;
      if (!current()) throw failure('cancelled');
      const parent=await root(true);
      const entry=selection && prepared.get(selection);
      if (entry) {
        const paths=await reuse(parent,entry).catch(()=>null);
        if (!current()) throw failure('cancelled');
        if (paths) return paths;
        prepared.delete(selection);
      }
      const {used,count}=await sweep(parent);
      if (used+size>budget || count>=128) throw failure('full');
      if (!current()) throw failure('cancelled');
      path=await mkdtemp(join(parent,'job-'));
      const info=await directory(path);
      const {dev,ino}=await lstat(path);
      record={directory:identity(info),files:[]};
      const target = {
        current,
        pinned:{path,dev,ino},
        started() {
          const {promise,resolve}=Promise.withResolvers();
          draining=promise;
          return resolve;
        },
        // The final stamp is bound to the verified receiving handle.
        stored(receipt,stat) {
          if (dirname(receipt.path)!==path || !stat.isFile() || Number(stat.size)!==receipt.bytes
              || descriptors[record.files.length]?.size!==receipt.bytes) throw failure('destination');
          record.files.push({name:basename(receipt.path),size:receipt.bytes,stamp:stamp(stat)});
        },
      };
      if (!current()) throw failure('cancelled');
      await receive(target);
      if (!current() || record.files.length!==descriptors.length) throw failure('cancelled');
      await directory(path,record.directory);
      const paths=await Promise.all(record.files.map(item=>checkedFile(path,item)));
      if (new Set(paths).size!==paths.length || Buffer.byteLength(paths.join('\0'))>128*1024) throw failure('destination');
      record.expires=now()+lifetime;
      await writeFile(path+'.json',JSON.stringify(record),{flag:'wx',mode:0o600});
      markerStamp=stamp(await inspect(path+'.json'));
      const times=await Promise.all(paths.map(async file=>(await inspect(file)).ctimeNs));
      if (!current()) throw failure('cancelled');
      if (selection) prepared.set(selection,{path,record,markerStamp,times});
      return paths;
    } catch(error) {
      // Cancellation is announced before the TLS receiver closes its staging
      // handle. Wait for it to drop the temporary hard link before inspecting
      // the committed copy. Preserve evidence for a later retry if still busy.
      await draining;
      if (record) {
        try {
          await retire(path,record);
          if (markerStamp && markerStamp===stamp(await inspect(path+'.json'))) await unlink(path+'.json');
        } catch {
          if (!markerStamp) await writeFile(path+'.json',JSON.stringify({...record,expires:0}),
            {flag:'wx',mode:0o600}).catch(()=>{});
        }
      }
      throw error;
    } finally { busy=false; }
  }
  return {prepare,prune};
}
