// SPDX-License-Identifier: MPL-2.0
import {readFileSync,writeFileSync} from 'node:fs';
const read=file=>readFileSync(new URL(file,import.meta.url),'utf8');
const {version}=JSON.parse(read('package.json'));
export function versionFields(value) {
  const match=/^([1-9]\d{0,3})\.(0|[1-9]\d?)\.(0|[1-9]\d?)(?:-(dev|rc)\.([1-9]\d{0,2}))?$/.exec(value);
  if(!match||match[0]!==value) throw Error('Expected x.y.z or x.y.z-{dev,rc}.n');
  const base=match.slice(1,4).join('.');
  const stage=match[4], build=Number(match[5]??0);
  if(build>255) throw Error('Invalid build');
  const revision=stage==='dev'?build:stage==='rc'?32768+build:65535;
  const mac=base+(stage?(stage==='dev'?'d':'fc')+build:'');
  return {version:value,base,mac,revision};
}
const {base,mac}=versionFields(version);
function sync(file,...rules) {
  const before=read(file);
  let after=before;
  for(const [pattern,value] of rules){
    if(!pattern.test(after)) throw Error(file);
    after=after.replace(pattern,value);
  }
  if(before===after)return;
  if(!process.argv.includes('--sync'))throw Error('Version mismatch: '+file);
  writeFileSync(new URL(file,import.meta.url),after);
}
for(const file of ['Cargo.toml','Cargo.lock'])sync(file,[/name = "crossscreen-session"\nversion = ".*"/,'name = "crossscreen-session"\nversion = "'+version+'"']);
sync('native/macos/Info.plist',[/<key>CFBundleVersion<\/key><string>[^<]+/,'<key>CFBundleVersion</key><string>'+mac],
[/<key>MouseRoamVersion<\/key><string>[^<]+/,'<key>MouseRoamVersion</key><string>'+version],
[/<key>CFBundleShortVersionString<\/key><string>[^<]+/,'<key>CFBundleShortVersionString</key><string>'+base]);
for(const file of ['ui/index.html','ui/desktop-setup.html']){
  sync(file,[/<span data-app-version>[^<]*<\/span>/,'<span data-app-version>v'+version+'</span>']);
  const page=read(file);
  if(!/<h1[^>]*>MouseRoam<\/h1>/.test(page) || page.split(version).length!==2)throw Error('Check title and About version: '+file);
}
console.log(process.argv.includes('--json') ? JSON.stringify(versionFields(version)) : version);
