// SPDX-License-Identifier: MPL-2.0
import {execFileSync,spawn} from 'node:child_process';
import {once} from 'node:events';
import {mkdtempSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import assert from 'node:assert/strict';
import {translations} from '../ui/languages.mjs';
import {openStatusServer} from '../status-server.mjs';
import {createClipboardHistory} from '../clipboard-history.mjs';

const dir=mkdtempSync(join(tmpdir(),'mr-history-'));
const executable=join(dir,'panel');
execFileSync('xcrun',['swiftc',...['DesktopWindow','LoginItem','NativeTranslations','NativeLocalization','Status','LaunchView','PermissionGuide'].map(name=>'native/macos/'+name+'.swift'),
  'tests/history-panel-macos.swift','-o',executable],{cwd:new URL('../',import.meta.url)});
let hub;
const clipboardHistory=createClipboardHistory({send(){},publish:v=>hub?.publishClipboardHistory(v),
  savedFiles:()=>null, filters:()=>({history:true,receive:true})});
hub=await openStatusServer({platform:'mac',role:'guest',edge:'right',clipboardHistory});
try {
  clipboardHistory.setSession(true,'local');
  clipboardHistory.remember('text','peer',{id:'b'.repeat(32),body:Buffer.from('panel fixture')});
  const key='正在粘贴…';
  const labels={'zh-Hans':key,...Object.fromEntries(Object.entries(translations).map(([code,table])=>[code,table[key]]))};
  const child=spawn(executable,[new URL(hub.url).port,JSON.stringify(labels)],{stdio:'inherit',timeout:20000});
  const [code]=await once(child,'exit');
  assert.equal(code,0);
  assert.deepEqual(clipboardHistory.consume(),{kind:'text',popup:1,content:Buffer.from('panel fixture')});
} finally {hub.close();}
