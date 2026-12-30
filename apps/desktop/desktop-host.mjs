// SPDX-License-Identifier: MPL-2.0
import { loadIndex, editIndex, saveIndex, workspacePath, uniqueMatch, presenceKeys, presenceListener, probePresence } from './workspaces.mjs';
import { ownPairStore, pairOptions, servePairs } from './pair-store.mjs';
import { fork, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, readFile, writeFile, rename } from 'node:fs/promises';
import http from 'node:http';
import { dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { ipv4Interfaces, isLocalIPv4 } from './discovery.mjs';
import { openPreferences, preferencesPath } from './preferences.mjs';
import { createPetState } from './pet-state.mjs';
import { authorizedLocalRequest, localSession, readLocalObject, servePetFrame } from './status-server.mjs';

// Never auto-start a native desktop session with an unprotected HTTP endpoint.
let session;
try { session = localSession(true); }
catch { console.error('Unable to verify desktop session.'); process.exit(2); }
const host = '127.0.0.1';
const sharedPort = process.env.CROSSSCREEN_DESKTOP_SHARED_PORT || '43501';
const root = fileURLToPath(new URL('.', import.meta.url));
const base = process.env.CROSSSCREEN_SETTINGS_FILE || preferencesPath();
// Only the native host owns this pipe. HTTP, WebView and remote messages
// cannot promote a login launch to an interactive setup session.
let loginOnly = process.argv[3] === '--login-item';
let deferredProfile;
if (loginOnly) process.env.CROSSSCREEN_LOGIN_ITEM = '1';
else delete process.env.CROSSSCREEN_LOGIN_ITEM;
let index, indexFailed=false;
try { index=await loadIndex(base); } catch { indexFailed=true; }
let settings=index && workspacePath(base,index.active);
let profilePath=settings && settings+'.launch.json';
let generation=randomUUID(), switchingSpace=false, connected=false;
let reason='上次使用', scanning=false, previousMatch, presence, presenceOwner;
const loopback=process.env.CROSSSCREEN_DESKTOP_LOOPBACK==='1';
const clipboardWrites=new Set(['/native-text-clipboard','/native-image-clipboard','/clear-image-clipboard',
  '/copy-file-clipboard','/paste-file-clipboard','/paste-attachment-clipboard','/relay-clipboard','/relay-press','/relay-drag','/cancel-relay','/paste-history-local','/ack-text-clipboard','/ack-image-clipboard',
  '/file-clipboard-setting','/native-text-clipboard-setting','/native-image-clipboard-setting']);
const mac = process.platform === 'darwin';
const adapter = process.env.CROSSSCREEN_DESKTOP_ADAPTER || join(root, 'target', mac ? 'macos' : 'windows', mac ? 'MacInput' : 'WinInput.exe');
const interfaces = () => process.env.CROSSSCREEN_DESKTOP_LOOPBACK === '1' ? [host] : ipv4Interfaces();
const webAssets = new Map([
  ['/mo.png', ['mo.png', 'image/png']],
  ['/cats.png', ['cats.png', 'image/png']],
  ['/hardware.png', ['hardware.png', 'image/png']],
  ['/dawn.jpg', ['dawn.jpg', 'image/jpeg']],

  ['/', ['desktop-setup.html', 'text/html; charset=utf-8']],
  ['/launch-ready.mjs', ['launch-ready.mjs', 'text/javascript; charset=utf-8']],
  ['/desktop-setup.mjs', ['desktop-setup.mjs', 'text/javascript; charset=utf-8']],
  ['/status.css', ['status.css', 'text/css; charset=utf-8']],
]);
let worker;
let pet;
let endpoint;
let launching = false;
let stopped = false;
let launchError;
let keychainWaiting = false, refreshDeadline;
const pairStore = ownPairStore(event => {
  if (stopped || loginOnly) return;
  keychainWaiting = event === 'wait';
  refreshDeadline?.();
  console.log('keychain-' + event);
});
let autoLaunchFailed = false;
let profileInUse;
let waitingPet;
let waitingPreferences;
function closeWaitingPet() {
  waitingPet?.close();
  waitingPet = waitingPreferences = undefined;
}
let changingNetwork = false;
let missingAddress = false;
let candidate;
let previousNetwork;
let writes = Promise.resolve();

function persistProfile(profile) {
  // Serialize the initial launch and any subsequent authenticated address update.
  const path=profilePath;
  writes = writes.catch(() => {}).then(() => saveProfile(profile,path));
  return writes;
}

async function checkNetwork() {
  if (stopped || switchingSpace || launching || changingNetwork || !profileInUse || (!endpoint && launchError)) return;
  const addresses = interfaces().sort();
  const network = addresses.join(',');
  const changed = network !== previousNetwork;
  previousNetwork = network;
  if (profileInUse.role === 'guest') {
    if (changed && worker?.connected) worker.send({ type: 'desktop:network', addresses }, () => {});
    return;
  }
  if (endpoint && addresses.includes(profileInUse.address)) {
    if (missingAddress && worker?.connected) worker.send({ type: 'desktop:network', addresses }, () => {});
    missingAddress = false;
    candidate = undefined;
    return;
  }
  // Keep the running worker during outages. Same-address recovery retains pending transfers.
  missingAddress = true;
  if (!addresses.length) { candidate = undefined; return; }
  if (candidate !== network) { candidate = network; return; }
  if (!worker && !selectProfile(profileInUse, addresses)) return;
  changingNetwork = true;
  try {
    const old = worker;
    if (old) {
      const exited = once(old, 'exit');
      stopWorker(old);
      await exited;
    }
    if (stopped) return;
    launchError = undefined;
    const current = selectProfile(profileInUse);
    if (current) await launch(current);
  } finally {
    changingNetwork = false;
  }
}

function stopWorker(child) {
  if (!child?.pid || child.exitCode !== null || child.signalCode !== null) return;
  const fallback = setTimeout(() => child.kill(), 3000).unref();
  const deadline = setTimeout(() => child.kill('SIGKILL'), 6000).unref();
  child.once('exit', () => { clearTimeout(fallback); clearTimeout(deadline); });
  if (child.connected) child.send({ type: 'desktop:stop' }, (error) => { if (error) child.kill(); });
  else child.kill();
}

function selectProfile(value, addresses = interfaces()) {
  if (value?.role === 'guest') return { role: 'guest', address: 'auto' };
  if (value?.role !== 'host') return null;
  const preferred = addresses.includes(value.address) ? value.address : addresses.length === 1 ? addresses[0] : null;
  return preferred ? { role: 'host', address: preferred } : null;
}

async function saveProfile(value,profilePath) {
  await mkdir(dirname(profilePath), { recursive: true, mode: 0o700 });
  const temporary = profilePath + '.' + randomUUID() + '.tmp';
  await writeFile(temporary, JSON.stringify(value), { flag: 'wx', mode: 0o600 });
  await rename(temporary, profilePath);
}

async function launch(profile) {
  if (launching || worker || endpoint || stopped) throw new Error('busy');
  launching = true;
  launchError = undefined;
  try {
    // A saved role is not evidence of pairing. In particular, a host must
    // never start a pairing listener unattended. Recheck on every rebind.
    if (loginOnly) {
      const verified = await readPresence({id:index.active});
      if (stopped) return;
      if (loginOnly && verified?.role !== profile.role) {
        deferredProfile = profile;
        profileInUse = undefined;
        return;
      }
    }
    const quietChild = loginOnly;
    const child = fork(join(root, 'start.mjs'), [
      profile.role, '-', profile.address, sharedPort, adapter, profile.role === 'host' ? 'right' : 'left',
    ], pairOptions({ execArgv: [], env: { ...process.env, CROSSSCREEN_SPACE_DEFAULT: index.active==='default'?'1':'0', CROSSSCREEN_LAST_HOST: profile.lastHost ?? '', CROSSSCREEN_STATUS_PORT: '0', CROSSSCREEN_SETTINGS_FILE: settings },
      stdio: ['ignore', 'ignore', 'inherit', 'ipc'], windowsHide: true }));
    servePairs(child, () => loginOnly || child !== worker || stopped);
    worker = child;
    child.on('message', message => {
      if(child!==worker || stopped)return;
      if (quietChild && !loginOnly && mac && message?.type === 'desktop:pair-locked') {
        console.log('keychain-denied');
        return;
      }
      if(message?.type==='desktop:connected'){
        connected=message.value===true;
        previousMatch=undefined;
        if(!connected)reason='等待可信设备';
      }
      if(switchingSpace)return;
      if (profile.role !== 'guest' || message?.type !== 'desktop:verified-host'
          || !isLocalIPv4(message.address) || profile.lastHost === message.address) return;
      profile.lastHost = message.address;
      void persistProfile({...profile}).catch(() => { launchError = '未能记住主控地址。'; });
    });
    child.on('error', () => {
      if (worker !== child) return;
      if (!child.pid) worker = undefined;
      launchError = '后台无法启动。';
    });
    child.once('exit', () => {
      if (worker !== child) return;
      connected=false;
      worker = undefined;
      endpoint = undefined;
      if (!stopped && !changingNetwork && !switchingSpace) launchError = '后台已退出，请重试。';
    });
    const url = await new Promise((resolve, reject) => {
      let timeout;
      refreshDeadline = () => {
        clearTimeout(timeout);
        if (!keychainWaiting) timeout = setTimeout(() => settle(new Error('timeout')), 8000);
      };
      refreshDeadline();
      const onExit = () => settle(new Error('exit'));
      const onMessage = (message) => {
        if (message?.type !== 'desktop:ready') return;
        const match = typeof message.url === 'string' && /^http:\/\/127\.0\.0\.1:([1-9]\d{0,4})\/$/.exec(message.url);
        if (!match || Number(match[1]) > 65535 || Number(match[1]) === server.address()?.port)
          return settle(new Error('invalid local endpoint'));
        settle(null, new URL(message.url));
      };
      function settle(error, value) {
        refreshDeadline = undefined;
        clearTimeout(timeout);
        child.off('message', onMessage);
        child.off('exit', onExit);
        child.off('error', settle);
        if (error) reject(error);
        else resolve(value);
      }
      child.on('message', onMessage);
      child.once('exit', onExit);
      child.once('error', settle);
    });
    if (stopped) return;
    if (quietChild && !loginOnly && child.connected) child.send({type:'desktop:show'},()=>{});
    await persistProfile({...profile});
    if (worker !== child || stopped) throw new Error('exit');
    closeWaitingPet();
    endpoint = url;
    profileInUse = profile;
    previousNetwork = interfaces().sort().join(',');
    missingAddress = false;
    candidate = undefined;
    autoLaunchFailed = false;
    launchError = undefined;
  } catch (error) {
    launchError = '无法启动后台。请检查应用文件和本机权限后重试。';
    stopWorker(worker);
    throw error;
  } finally { launching = false; }
}

function resumeDeferred() {
  if (!deferredProfile || stopped || switchingSpace || launching || worker || endpoint) return;
  const saved=deferredProfile;
  deferredProfile=undefined;
  const profile=saved.role==='host' ? selectProfile(saved) : saved;
  if (!profile) {
    // While waiting for the credentials the network itself may have changed.
    profileInUse=saved;
    missingAddress=true;
    return;
  }
  void launch(profile).catch(()=>{autoLaunchFailed=true;});
}

function openedByUser() {
  if (!loginOnly || stopped) return;
  loginOnly=false;
  delete process.env.CROSSSCREEN_LOGIN_ITEM;
  if (worker?.connected) worker.send({type:'desktop:show'},()=>{});
  resumeDeferred();
}

function proxy(request, response, target) {
  const stamp=generation;
  const headers = { ...request.headers, host: target.host };
  delete headers.connection;
  if (headers.origin) headers.origin = target.origin;
  const upstream = http.request({ hostname: host, port: target.port, method: request.method, path: request.url, headers }, (result) => {
    if (request.headers['x-crossscreen-native']==='1' &&
        (((request.method==='GET' || request.url==='/paste-attachment-clipboard') && request.url.includes('clipboard')) ||
          ['/native-state-v7','/native-drag','/native-drag-text','/native-finder-paste','/settings',
            '/events','/native-paste-progress','/cancel-paste'].includes(request.url) ||
          request.url.startsWith('/native-pet-frame?') ||
          request.url.startsWith('/native-relay-') || request.url.startsWith('/relay-') || request.url==='/cancel-relay')) {
      if(switchingSpace || stamp!==generation){
        result.resume();
        return response.writeHead(409).end();
      }
      response.setHeader('X-MR-Generation',stamp);
    }
    result.on('aborted', () => response.destroy());
    response.writeHead(result.statusCode, result.headers);
    result.pipe(response);
  });
  upstream.on('error', () => {
    if (response.headersSent) response.destroy();
    else response.writeHead(503).end();
  });
  response.once('close', () => upstream.destroy());
  request.pipe(upstream);
}

let server;
function json(response, status, value) {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' }).end(JSON.stringify(value));
}

async function handle(request, response) {
  const bound = server.address();
  if (!bound || stopped) return response.writeHead(503).end();
  const address = host + ':' + bound.port;
  const origin = 'http://' + address;
  response.setHeader('Cache-Control', 'no-store');
  response.setHeader('X-Content-Type-Options', 'nosniff');
  response.setHeader('Content-Security-Policy', "default-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'");
  if (!authorizedLocalRequest(request,address,session,webAssets.has(request.url))) {
    return response.writeHead(403).end();
  }

  if(request.method==='GET' && ['/i18n.mjs','/languages.mjs','/workspaces.mjs'].includes(request.url)){
    return response.writeHead(200,{'Content-Type':'text/javascript; charset=utf-8'}).end(await readFile(join(root,'ui',request.url.slice(1))));
  }
  if(request.url==='/desktop/language'){
    const path=base+'.language';
    const supported=code=>['system','zh-Hans','zh-Hant','en','ja','ko','de','fr','es','pt-BR'].includes(code);
    if(request.method==='GET'){
      const code=await readFile(path,'utf8').catch(()=>null);
      return json(response,200,{language:supported(code)?code:'system'});
    }
    if(request.method!=='POST'||request.headers.origin!==origin||request.headers['x-crossscreen-desktop']!=='1'
        ||request.headers['content-type']!=='application/json')return response.writeHead(403).end();
    const data=await readLocalObject(request,response,96);
    if(!data || stopped)return;
    const code=data.language;
    if(!supported(code))return response.writeHead(400).end();
    try {
      await mkdir(dirname(path),{recursive:true,mode:0o700});
      const tmp=path+'.'+randomUUID()+'.tmp';
      await writeFile(tmp,code,{mode:0o600,flag:'wx'});
      await rename(tmp,path);
      return json(response,200,{language:code});
    }catch{return response.writeHead(503).end();}
  }
  if (loginOnly && request.method==='POST' &&
      ['/desktop/start','/desktop/workspaces','/pairing','/trust/revoke','/trust/recover','/group'].includes(request.url))
    return response.writeHead(403).end();
  if(request.method==='POST' && request.url==='/desktop/workspaces'){
    if(request.headers['x-crossscreen-desktop']!=='1'||request.headers['content-type']!=='application/json')return response.writeHead(403).end();
    const input=await readLocalObject(request,response,1024);
    if(!input || stopped)return;
    try {
      if(!index || input.generation!==generation || switchingSpace || launching || changingNetwork)return response.writeHead(409).end();
      const next=editIndex(index,input);
      await changeSpace(next,next.locked?'手动锁定':input.action==='auto'?'正在查找可信设备':reason);
      return response.writeHead(204).end();
    }catch(error){return json(response,400,{error:error.reason||launchError||'请使用不重复的空间名称，最多 32 个字符、16 个空间。'});}
  }
  if (request.method === 'GET' && request.url === '/desktop/status') {
    return json(response, 200, {
      workspace:index && {...index,generation,reason:index.locked?'手动锁定':connected?'已连接，保持当前空间':reason}, indexFailed,
      ready: Boolean(endpoint) && !changingNetwork && !switchingSpace, launching: launching || changingNetwork || switchingSpace,
      waitingForHostAddress: profileInUse?.role === 'host' && !endpoint && !launchError,
      autoLaunchFailed, error: launchError, addresses: interfaces(),
    });
  }
  const stamp=request.headers['x-mr-generation'];
  if(request.url==='/trust/recover' && (!stamp || changingNetwork || launching))return response.writeHead(409).end();
  if (['/native-paste-check','/native-drag-diagnostic','/cancel-paste'].includes(request.url) && !stamp)
    return response.writeHead(409).end();
  if(stamp && (switchingSpace || stamp!==generation))return response.writeHead(409).end();
  if(request.method==='POST' && (switchingSpace || !index ||
      (index.items.length>1 && (request.headers.origin || clipboardWrites.has(request.url)) && !stamp)))return response.writeHead(409).end();
  if (request.method === 'POST' && request.url === '/desktop/start') {
    if (request.headers['x-crossscreen-desktop'] !== '1' || request.headers['content-type'] !== 'application/json') {
      return response.writeHead(403).end();
    }
    if (launching || worker || changingNetwork || endpoint) return response.writeHead(409).end();
    const began=generation;
    const input=await readLocalObject(request,response,1024);
    if (!input || stopped) return;
    try {
      if (switchingSpace || changingNetwork || launching || worker || endpoint || began!==generation)return response.writeHead(409).end();
      const profile = selectProfile(input);
      if (!profile) return json(response, 400, { error: '请选择本机的局域网地址。' });
      await launch(profile);
      return response.writeHead(204).end();
    } catch { return json(response, 503, { error: launchError || '无法读取启动选项。' }); }
  }
  // A setup document may still be fetching its module when the backend becomes ready.
  if (endpoint && request.url !== '/desktop-setup.mjs') return proxy(request, response, endpoint);
  // A saved host can start without an address, before start.mjs can bind its services.
  if (!endpoint && profileInUse?.role === 'host' && request.method === 'GET'
      && request.url.startsWith('/native-pet-frame?')) {
    waitingPreferences ??= openPreferences({path:settings, defaults:{}});
    const preferences = await waitingPreferences;
    if (stopped || endpoint) return response.writeHead(204).end();
    if (!waitingPet) {
      waitingPet = createPetState();
      const saved = preferences.read();
      const local = saved.groupRegistry?.owner ? saved.groupRegistry.owner === 'hub' : saved.controller?.owner !== 'guest';
      waitingPet.update({role:'host', connection:'waiting', controller:{owner:local?'local':'peer'}});
    }
    if (servePetFrame(request, response, waitingPet, preferences)) return;
  }
  const file = webAssets.get(request.url);
  if (request.method !== 'GET' || !file) return response.writeHead(503).end();
  const [name, type] = file;
  response.writeHead(200, { 'Content-Type': type }).end(await readFile(join(root, 'ui', name)));
}

server = http.createServer((request, response) => {
  void handle(request, response).catch(() => {
    if (response.headersSent) response.destroy();
    else response.writeHead(503).end();
  });
});
const port = Number(process.argv[2] ?? 0);
// Decide whether to auto-connect before publishing the first URL.
async function readLaunch() {
  if(indexFailed){ launchError='工作空间索引无法读取。已停止自动连接，原配置保持不变。'; return; }
  try {
    const saved=JSON.parse(await readFile(profilePath,'utf8'));
    const profile=selectProfile(saved);
    if(profile?.role==='guest' && isLocalIPv4(saved.lastHost))profile.lastHost=saved.lastHost;
    if(!profile && saved?.role==='host' && isLocalIPv4(saved.address,true))profileInUse=saved;
    return profile;
  } catch(error){ if(error.code!=='ENOENT')launchError='无法读取启动设置。'; }
}

function leaveSpace(child){
  return new Promise((resolve,reject)=>{
    const timer=setTimeout(()=>finish('后台未响应，暂不切换。'),8000);
    const busy=msg=>{if(msg?.type==='desktop:busy')finish('传输或交接中，请完成后再切换。');};
    const done=()=>finish();
    function finish(message){
      clearTimeout(timer);
      child.off('message',busy);
      child.off('exit',done);
      if(message)reject(Object.assign(Error(message),{reason:message}));
      else resolve();
    }
    child.on('message',busy);
    child.once('exit',done);
    child.send({type:'desktop:leave-space'},error=>{if(error)finish('无法联系后台，请重试。');});
  });
}
async function changeSpace(next,why) {
  switchingSpace=true;
  const changed=next.active!==index.active;
  try {
    if(changed){
      deferredProfile=undefined;
      presence?.close();presence=presenceOwner=undefined;
      closeWaitingPet();
      if(worker)await leaveSpace(worker);
      await writes.catch(()=>{});
      profileInUse=endpoint=candidate=previousNetwork=undefined;
      connected=missingAddress=autoLaunchFailed=false;
      launchError=undefined;
    }
    await saveIndex(base,next);
    index=next;
    reason=why;
    generation=randomUUID();
    previousMatch=undefined;
    if(changed && !stopped){
      settings=workspacePath(base,index.active);
      profilePath=settings+'.launch.json';
      const profile=await readLaunch();
      if(profile && !stopped)await launch(profile);
    }
  }catch(error){
    if(error.reason)throw error;
    launchError ||= '工作空间切换失败，请检查设置后重试。';
    throw error;
  }finally{switchingSpace=false;}
}

async function readPresence(item) {
  const path=workspacePath(base,item.id);
  try{
    const {role}=JSON.parse(await readFile(path+'.launch.json','utf8'));
    const keys=await presenceKeys(path,role);
    if(keys.length)return {id:item.id,role,keys};
  }catch{/* Missing, inaccessible and unpaired spaces are never candidates. */}
}
function sameCredentials(a,b){
  return a && b && a.id===b.id && a.role===b.role && a.keys.length===b.keys.length &&
    a.keys.every((key,i)=>key.equals(b.keys[i]));
}
// Keep a live session pinned. Only an idle, previously paired workspace can roam.
async function checkSpaces(){
  if(!index || stopped || scanning || switchingSpace || launching || changingNetwork || loopback)return;
  scanning=true;
  const stamp=generation,addresses=interfaces().sort(),network=addresses.join();
  const pinned=index.locked || connected;
  const valid=()=>!stopped && stamp===generation && !switchingSpace && !launching &&
    !changingNetwork && pinned===(index.locked || connected) && network===interfaces().sort().join();
  try{
    const candidates=index.items.filter(item=>item.id===index.active || !pinned);
    const spaces=(await Promise.all(candidates.map(readPresence))).filter(Boolean);
    if(!valid()){previousMatch=undefined;return;}
    const current=spaces.find(e=>e.id===index.active);
    // A locked Keychain can outlast any fixed startup timeout. Reuse the
    // existing trust check even for a single or manually pinned workspace.
    if (loginOnly && current && deferredProfile?.role===current.role) {
      resumeDeferred();
      return;
    }
    if(!sameCredentials(presenceOwner,current) || presenceOwner.network!==network || presence.closed){
      presence?.close();
      const stillTrusted=async key=>{
        const live=await readPresence(current);
        return !stopped && !switchingSpace && index.active===current.id && live?.role===current.role &&
          live.keys.some(k=>key.equals(k));
      };
      const listeners=current ? addresses.map(ip=>presenceListener(ip,current.keys,current.role,false,stillTrusted)) : [];
      presence={close(){for(const l of listeners)l.close();},get closed(){return listeners.some(l=>l.closed);}};
      presenceOwner=current && {...current,network};
    }
    if(!current || pinned || spaces.length<2 || !addresses.length){
      previousMatch=undefined;
      if(!pinned)reason=!current?'当前空间尚无有效配对':spaces.length<2?'需在两个空间分别配对':'等待局域网连接';
      return;
    }
    const entries=spaces.flatMap(({id,role,keys})=>keys.map(key=>({id,role,key})));
    const hits=new Set((await Promise.all(addresses.map(ip=>probePresence(ip,entries)))).flatMap(set=>[...set]));
    if(!valid() || connected){previousMatch=undefined;return;}
    const match=uniqueMatch(index,hits);
    if(!match || match===index.active){
      previousMatch=undefined;
      reason=hits.size>1?'多个空间通过验证，请手动选择':match?'已验证当前空间的配对设备':'等待可信设备';
      return;
    }
    const target=spaces.find(e=>e.id===match);
    if(previousMatch?.network!==network || !sameCredentials(previousMatch.target,target)){
      previousMatch={network,target};
      reason='正在再次核实匹配的设备';
      return;
    }
    // A member may have been removed while waiting for the multicast replies.
    previousMatch=undefined;
    const checked=(await Promise.all(candidates.map(readPresence))).filter(Boolean);
    if(!valid() || checked.length!==spaces.length || checked.some((s,i)=>!sameCredentials(s,spaces[i])))return;
    await changeSpace({...index,active:match},'连续两次仅此空间有可信设备响应');
  }finally{scanning=false;}
}
const initialProfile=await readLaunch();
server.listen(port, host);
await once(server, 'listening');
const url = 'http://' + host + ':' + server.address().port + '/';
if (initialProfile) void launch(initialProfile).catch(() => { autoLaunchFailed = true; });
const monitor = setInterval(() => {
  void checkNetwork().catch(() => { autoLaunchFailed = true; });
}, 1500).unref();
const spaceMonitor=setInterval(()=>void checkSpaces().catch(()=>{previousMatch=undefined;}),4000).unref();
console.log(url);

if (process.platform === 'win32' && process.env.CROSSSCREEN_DESKTOP_PET) {
  pet = spawn(process.env.CROSSSCREEN_DESKTOP_PET, ['--status-port', String(server.address().port), '--native-drag-preview', 'left'],
    { stdio: 'ignore', windowsHide: true });
  pet.on('error', () => { console.error('Could not start the native tray component'); });
}
function close() {
  if (stopped) return;
  stopped = true;
  pairStore?.close();
  clearInterval(monitor);
  clearInterval(spaceMonitor);
  presence?.close();
  closeWaitingPet();
  stopWorker(worker);
  pet?.kill();
  server.close();
  server.closeAllConnections();
}
if (loginOnly) {
  let line='';
  // Windows writes a complete line; a pipe is still free to split it.
  process.stdin.setEncoding('utf8');
  process.stdin.on('data',chunk=>{
    if (!loginOnly || stopped) return;
    for(const ch of chunk){
      if(ch==='\n'){
        if(line==='show' || line==='show\r') { openedByUser(); return; }
        line='';
      } else if(line.length<6)line+=ch;
    }
  });
}
process.stdin.resume();
process.stdin.on('end', close);
process.stdin.on('error', close);
process.stdout.on('error', close);
process.on('SIGINT', close);
process.on('SIGTERM', close);
