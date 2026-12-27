// SPDX-License-Identifier: MPL-2.0
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdtemp,copyFile,lstat,readFile,readdir,rename,symlink,writeFile} from 'node:fs/promises';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {join} from 'node:path';
import {tmpdir} from 'node:os';

test('protected pairing never falls back to plaintext on helper failure, legacy JSON remains readable', async () => {
  // This directory has no native helper. Never access the user's keychain or DPAPI.
  const cwd=await mkdtemp(join(tmpdir(),'mr-storage-unavailable-'));
  await copyFile(new URL('../pair-store.mjs',import.meta.url),join(cwd,'pair-store.mjs'));
  execFileSync(process.execPath,['--input-type=module','-e',`
    import {encodePair, decodePair} from './pair-store.mjs';
    import assert from 'node:assert/strict';
    const example={peerName:'test'};
    assert.deepEqual(await decodePair(JSON.stringify(example)),example);
    await assert.rejects(()=>encodePair(example), /protection unavailable/);
    await assert.rejects(()=>decodePair(JSON.stringify({sealedV1:'AA==', ...example})), /protection unavailable/);
  `],{cwd,env:{...process.env,CROSSSCREEN_PROTECT_PAIR:'1'}});
});

test('only explicit sealed record failures permit recovery on either platform', async () => {
  const cwd=await mkdtemp(join(tmpdir(),'mouseroam-review-pair-status-'));
  await copyFile(new URL('../pair-store.mjs',import.meta.url),join(cwd,'pair-store.mjs'));
  // Replace the child-process boundary in an isolated process. Neither
  // platform's native helper is present in the test directory.
  for (const platform of ['darwin','win32']) execFileSync(process.execPath,['--input-type=module','-e',`
    import assert from 'node:assert/strict';
    import child from 'node:child_process';
    import {syncBuiltinESMExports} from 'node:module';
    import {EventEmitter} from 'node:events';
    import {PassThrough} from 'node:stream';
    let reply;
    child.spawn = () => {
      const stdin=new PassThrough(), stdout=new PassThrough();
      stdin.once('data',()=>stdout.write(reply+'\\n'));
      return Object.assign(new EventEmitter(),{stdin,stdout,kill(){stdout.end();}});
    };
    child.spawnSync = () => ({stdout:Buffer.alloc(0), ...reply});
    syncBuiltinESMExports();
    const mac=process.argv[1]==='darwin';
    Object.defineProperty(process,'platform',{value:process.argv[1]});
    const {encodePair,decodePair}=await import('./pair-store.mjs');
    const sealedV1=Buffer.alloc(256).toString('base64');
    const open=()=>decodePair(JSON.stringify({sealedV1}));
    for (reply of mac ? ['invalid','denied','failed','locked'] :
      [{status:1},{status:null},{status:42,error:Error('timeout')},{status:42,stdout:Buffer.alloc(2)}]) {
      await assert.rejects(open,/protection unavailable/);
    }
    reply=mac?'pair-invalid':{status:42};
    await assert.rejects(open,{code:'pair-invalid'});
    await assert.rejects(()=>decodePair(JSON.stringify({sealedV1}),{quiet:true}),{code:'pair-invalid'});
    await assert.rejects(()=>decodePair(JSON.stringify({sealedV1,sealedV2:true})),/protection unavailable/);
    await assert.rejects(()=>encodePair({peerName:'test'}),/protection unavailable/);
  `,platform],{cwd,env:{...process.env,CROSSSCREEN_PROTECT_PAIR:'1'}});
});

test('re-pair refuses a changed file, restored key or failed seal without saving a replacement', async () => {
  // Only the storage boundary is simulated. No native helper is in this tree.
  const cwd=await mkdtemp(join(tmpdir(),'mouseroam-review-repair-guard-'));
  for (const source of ['pairing.mjs','discovery.mjs'])
    await copyFile(new URL('../'+source,import.meta.url),join(cwd,source));
  await symlink(fileURLToPath(new URL('../node_modules',import.meta.url)),join(cwd,'node_modules'),'junction');
  await writeFile(join(cwd,'pair-store.mjs'),`
    export let mode = 'missing';
    export function simulate(next) { mode = next; }
    export async function decodePair(_,options) {
      if (options.quiet && mode==='missing') throw Object.assign(Error(),{code:'pair-invalid'});
      if (mode==='locked') throw Error('locked');
      return {};
    }
    export async function encodePair(next) {
      if (next.fail) throw Error('seal failed');
      if (next.restored) mode='available';
      return 'new sealed record';
    }
  `,{flag:'wx'});
  const {invalidPairGuard,saveManagedPair}=await import(pathToFileURL(join(cwd,'pairing.mjs')));
  const {simulate}=await import(pathToFileURL(join(cwd,'pair-store.mjs')));
  const path=join(cwd,'record');
  const original=Buffer.from('original sealed record');
  await writeFile(path,original,{flag:'wx',mode:0o600});
  const guard=invalidPairGuard(path,await lstat(path),original);
  const store=data=>saveManagedPair(path,data,guard);
  const unchanged=async()=>{
    assert.deepEqual(await readFile(path),original);
    assert.deepEqual((await readdir(cwd)).filter(f=>f.startsWith('record.')),[]);
  };
  await guard.verify();
  await assert.rejects(store({fail:true}),/seal failed/);
  await unchanged();
  await assert.rejects(store({restored:true}),{reason:'settings-unavailable'});
  await unchanged();
  for (const state of ['available','locked']) {
    simulate(state);
    await assert.rejects(store({}),{reason:'settings-unavailable'});
    await unchanged();
  }
  simulate('missing');
  await writeFile(join(cwd,'replacement'),original,{flag:'wx'});
  await rename(join(cwd,'replacement'),path);
  await assert.rejects(store({}),{reason:'settings-unavailable'});
  await unchanged();
});
