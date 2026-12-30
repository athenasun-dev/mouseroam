// SPDX-License-Identifier: MPL-2.0
// node tests/localization-macos.mjs [en de es ...]
// A hidden, nonpersistent WKWebView. All endpoints below serve synthetic data.
import {execFileSync, spawn} from 'node:child_process';
import {mkdtempSync, readFileSync} from 'node:fs';
import {createServer} from 'node:http';
import {once} from 'node:events';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import assert from 'node:assert/strict';
import {translations} from '../ui/languages.mjs';
import {layoutFixture, inspectOfflineLayouts} from './offline-layout-cases.mjs';

const locales = ['zh-Hans', 'zh-Hant', 'en', 'ja', 'ko', 'de', 'fr', 'es', 'pt-BR'];
const tests = process.argv.length > 2 ? process.argv.slice(2) : locales;
for (const code of tests) assert(locales.includes(code) && (code === 'zh-Hans' || translations[code]), 'Missing language ' + code);
const temp = mkdtempSync(join(tmpdir(), 'mouseroam-localization-'));
const check = join(temp, 'check');
execFileSync('xcrun', ['swiftc', fileURLToPath(new URL('localization-macos.swift', import.meta.url)), '-o', check]);
const data = {peer:'默认桌面', workspace:'经典小黑猫', file:'输入监控', desk:'图片', app:'恢复共享', address:'192.0.2.99'};
const snapshot = {
  platform:'mac', role:'guest', connection:'online', focus:'local', switching:false, edge:'right',
  trust:{phase:'trusted', peerName:data.peer}, controller:{owner:'peer', free:true, active:true},
  trial:{input:'ready',crossings:0}, layout:{edge:'right', phase:'ready', offset:0}, petVisible:true,
  transfer:{id:'fixture', state:'sending', name:data.file, total:16384, bytes:8192, direction:'outgoing'},
  handoffCheck:{reason:'elevated-input',at:Date.UTC(2026,11,30),hint:'pet'},
  displayCheck:{reason:'lit',at:999999999},
  handoffRecovery:{reason:'input-resumed',at:1000005000},
  pasteCheck:{reason:'preparing',at:Date.now(),detail:'private-fixture-detail'},
  screens:{local:[[0,0,2560,1440],[682,1440,1512,982]], peer:[[0,0,1920,1080]],
    localInfo:{mirrors:[1,1], builtin:1}, localForm:'book', peerForm:'tower'}
};
const workspace = {generation:'1', items:[{id:'default', name:data.workspace}, {id:'second', name:'Office'}],
  active:'default', reason:'等待可信设备'};

// This function runs inside the test page. The Chinese fixture values are also
// translation keys on purpose. Late translation of arbitrary text would fail here.
async function inspect() {
  const qa = value => window.webkit.messageHandlers.qa.postMessage(value);
  const $ = id => document.getElementById(id);
  const wait = ms => new Promise(resolve => setTimeout(resolve,ms));
  const until = async (predicate, label) => {
    const deadline = Date.now()+6000;
    while (!predicate()) {
      if (Date.now()>deadline || faults.length) throw Error('waiting for '+label+' '+faults.join(', '));
      await wait(25);
    }
  };
  const check = (value,label) => { if (!value) throw Error(label); };
  const visible = e => e.getClientRects().length && e.getBoundingClientRect().width > 0;
  try {
    const {code, phase, next, data, expected} = await (await fetch('/fixture')).json();
    const errors = [];
    const measure = name => {
      const scroll = $('desktop-scroll') ?? document.documentElement;
      const label = code+' '+name+' '+innerWidth;
      if (scroll.scrollWidth > scroll.clientWidth + 2)
        errors.push(label+' page width '+scroll.scrollWidth+'/'+scroll.clientWidth);
      if (name === 'mine' && innerWidth === 920 && scroll.scrollHeight > scroll.clientHeight + 2)
        errors.push(label+' unexpected scrollbar '+scroll.scrollHeight+'/'+scroll.clientHeight);
      const fields = document.querySelectorAll('button, label, legend, p, h1, h2, h3, a, .shortcut, fieldset, .menu-links, .history-chord, #edge-settings, .detail-heading, nav, #diagnostic-paste dt, #diagnostic-paste dd, #diagnostic-locator dt, #locator-result, #diagnostic-drag dt, #diagnostic-drag dd');
      for (const field of fields) {
        if (!visible(field)) continue;
        const rect = field.getBoundingClientRect();
        // Decorative transforms (such as the pet sprite crop) can inflate
        // scrollWidth. Measure rendered text against each control instead.
        const clipped = Array.from(field.childNodes).some(node => {
          if (node.nodeType !== Node.TEXT_NODE || !node.data.trim()) return false;
          const range = document.createRange();
          range.selectNodeContents(node);
          return Array.from(range.getClientRects()).some(r => r.width > 0 &&
            (r.left < rect.left-3 || r.right > rect.right+3 || r.bottom > rect.bottom+3));
        });
        if (rect.right > innerWidth+2 || rect.left < -2 || clipped)
          errors.push(label+' width '+(field.id || field.className || field.tagName)+' '+field.scrollWidth+'/'+field.clientWidth+' '+field.textContent.trim().slice(0,38));
      }
      if (!['ja','zh-Hans','zh-Hant'].includes(code)) {
        const text = [document.body.innerText];
        for (const el of document.querySelectorAll('[placeholder],[title],[aria-label]')) if (visible(el)) {
          for (const attr of ['placeholder','title','aria-label']) text.push(el.getAttribute(attr) || '');
        }
        const body = text.join('\n').replaceAll(data.peer,'').replaceAll(data.file,'').replaceAll(data.workspace,'');
        const leaked = [...new Set(body.match(/[\u3400-\u9fff]+/gu) ?? [])];
        if (leaked.length) errors.push(label+' untranslated '+leaked.join(', '));
      }
    };
    const report = async () => {
      if (faults.length) errors.push(code+' '+faults.join(', '));
      await fetch('/fixture/results',{method:'POST',body:JSON.stringify({code, phase, errors})});
    };
    const page = async (hash,id) => {
      if (location.hash !== '#'+hash) {
        location.hash=hash;
        await until(()=>location.hash==='#'+hash,'navigation '+hash);
      }
      await until(() => visible($(id)), hash);
      await wait(35);
    };
    const count = phase === 'first' ? 1 : 2;
    await until(() => $('language')?.options.length === 10 && $('spaces').querySelector('select').options.length === count, 'language and workspace');
    check(document.documentElement.lang === code && $('language').value === code, code+' language mismatch');
    check($('spaces').querySelector('option').text === data.workspace, 'workspace name translated');
    if (phase === 'first') {
      await until(() => visible($('setup-form')), 'first use');
      check($('spaces').hidden && !$('setup-form').querySelector('button').disabled, 'default pairing needs no workspace');
      check(document.querySelector('input[value=host]').parentElement.textContent.trim()===expected.showCode, 'show a code here');
      check(document.querySelector('input[value=guest]').parentElement.textContent.trim()===expected.enterCode, 'enter the other computer’s code');
      check($('setup-form').querySelector('legend').textContent===expected.sharing, 'pre-pair sharing notice');
      measure('first-use');
      await report();
      await fetch('/fixture/multiple',{method:'POST'});
      location.reload();
      return;
    }
    if (phase === 'setup') {
      await until(() => visible($('setup-form')), 'setup');
      check($('setup-title').textContent === expected.setup, 'setup title');
      measure('setup');
      qa('narrow');
      await until(() => innerWidth === 540, 'narrow setup');
      $('spaces').open = true;
      check(!$('general').open && $('login-item').disabled, 'setup general collapsed');
      const startup = [];
      window.chrome = {webview:{postMessage:command=>{
        if (command.startsWith('login-')) startup.push([command,location.hash]);
      }}};
      const respond = detail => window.dispatchEvent(new CustomEvent('mouseroam-login',{detail}));
      history.replaceState(null, '', '#diagnostics');
      $('general').open = true;
      await until(()=>startup.length===1, 'setup startup read');
      check(startup[0].join()==='login-get,#general', 'setup general origin');
      respond('on');
      check(visible($('login-item')) && $('login-item').checked, 'setup startup enabled');
      $('login-item').click();
      check(startup[1]?.join()==='login-off,#general', 'setup startup removal');
      respond('off');
      check(!$('login-item').checked && !$('login-item').disabled, 'setup startup disabled');
      measure('setup-expanded');
      $('general').open = false;
      await until(()=>location.hash==='#diagnostics','restore menu route');
      history.replaceState(null, '', '#mine');
      $('general').open = true;
      await until(()=>startup.length===3,'reopen before connecting');
      respond('stale');
      measure('setup-stale');
      qa('normal');
      await until(() => innerWidth === 920, 'restore setup');
      document.querySelector('input[value=guest]').click();
      check($('setup-network').hidden, 'guest selection');
      document.querySelector('input[value=host]').click();
      check(!$('setup-network').hidden && $('setup-address').value === data.address, 'host address');
      await report();
      $('setup-form').querySelector('button').click();
      return;
    }
    await until(() => $('connection').dataset.state === 'online' && $('peer-name').textContent === data.peer, 'online peer name');
    if (phase==='main') check(location.hash==='#mine', 'restore route after setup');
    check($('transfer-name').textContent === data.file, 'file name translated');
    if (phase === 'switched') {
      await page('about','language');
      check(document.querySelector('.detail-heading h2').textContent === expected.about, 'about after switch');
      measure('switched');
      await report();
      const {passed}=await (await fetch('/fixture/next',{method:'POST'})).json();
      qa(passed?'done':'failed');
      return;
    }
    // Exercise real controls, including clicks on their children, without
    // falling back to page() which would mask a broken click handler.
    const navigate = async (selector, hash, id) => {
      const target = document.querySelector(selector);
      check(target && visible(target), 'missing control '+selector);
      target.dispatchEvent(new MouseEvent('click', {bubbles:true, cancelable:true}));
      await until(() => location.hash === '#'+hash && visible($(id)), 'button '+hash);
      const current = document.querySelector('.page-nav [aria-current=page]');
      check(current?.dataset.page === (['transfer','devices'].includes(hash) ? hash : 'mine'), 'selected tab '+hash);
    };
    check(!document.querySelector('a[href], [data-page][href], [title*="127.0.0.1"]'), 'address preview');
    check([...document.querySelectorAll('[data-page]')].every(el => el.matches('button[type=button]')), 'non-button route');
    for (const size of ['normal','narrow']) {
      qa(size);
      await until(() => innerWidth === (size === 'normal' ? 920 : 540), size);
      await page('devices','peer-name');
      measure('devices');
      const permissionState = state => fetch('/fixture/permission',{method:'POST',body:state});
      const notice = $('input-permission'), openSettings = $('input-permission-settings');
      const detail = () => $('input-permission-detail').textContent;
      const feedback = () => $('input-permission-message').textContent;
      check(!visible(notice), 'no warning when ready');
      await permissionState('accessibility');
      await until(()=>visible(openSettings) && detail().includes(expected.accessibility), 'Mac accessibility lost');
      check($('input-permission-title').textContent===expected.permissionPaused &&
        !visible($('offline-management')) && !visible($('guidance')) && !visible($('join')), 'permission takes precedence over reconnect');
      measure('permission-accessibility');
      openSettings.click();
      openSettings.click();
      await until(()=>feedback()===expected.recheck, 'permission recheck guidance');
      measure('permission-after-open');
      await permissionState('input-monitoring');
      await until(()=>visible(openSettings) && detail().includes(expected.monitoring) && !feedback(), 'Mac monitoring lost');
      openSettings.click();
      await until(()=>feedback()===expected.monitoringManual, 'settings unavailable, manual path');
      measure('permission-manual');
      await permissionState('permission');
      await until(()=>visible(notice) && !visible(openSettings) && detail()===expected.genericPermission, 'generic Mac permission');
      check(!feedback(), 'previous permission message cleared');
      openSettings.click();
      measure('permission-generic');
      await permissionState('paused');
      await until(()=>!visible(notice) && $('focus-summary').textContent===expected.pausedInput, 'manual pause survives recovery');
      await permissionState('windows');
      await until(()=>visible($('guidance')) && $('guidance').textContent===expected.disconnected, 'Windows disconnected');
      check(!visible(notice),'no Mac permission settings on Windows');
      await permissionState('ready');
      await until(()=>!visible($('guidance')) && !visible(notice) && !feedback(), 'permissions restored');
      const pairingState = variant => fetch('/fixture/trust',{method:'POST',body:variant});
      await pairingState('offline');
      await until(()=>visible($('offline-management')), 'trusted peer offline');
      check(!visible($('recover-pair')), 'no replacement of a trusted peer');
      await navigate('#offline-management','management','revoke-trust');
      $('revoke-trust').click();
      check($('revoke-dialog').open, 'unpair needs confirmation');
      $('revoke-cancel').click();
      await page('devices','offline-management');
      await pairingState('invalid');
      await until(()=>visible($('recover-pair')), 'invalid pairing');
      check(!visible($('pairing')) && !visible($('trust-notice')) && !visible($('offline-management')), 'only the recovery flow');
      check($('recovery-title').textContent===expected.invalid, 'pairing failure label');
      measure('invalid-pair');
      $('recover-pair').click();
      check($('recover-dialog').open && document.activeElement===$('recover-cancel'), 'safe confirmation focus');
      check($('recover-instructions').textContent.includes(expected.mine+' → '+expected.management), 'how to unpair on the other device');
      measure('pair-confirm');
      $('recover-cancel').click();
      check(!$('recover-dialog').open && visible($('recover-pair')), 'cancel recovery');
      $('recover-pair').click();
      await pairingState('temporary');
      await until(()=>!$('recover-dialog').open && visible($('trust-notice')), 'temporary lock dismisses stale confirmation');
      check(!visible($('recover-pair')) && !visible($('pairing')), 'temporary locks cannot start pairing');
      $('recover-confirm').click();
      await pairingState('retry');
      await until(()=>visible($('recover-pair')), 'recovery offered again');
      $('recover-pair').click();
      $('recover-confirm').click();
      $('recover-confirm').click();
      await until(()=>visible($('recover-error')), 'rejected recovery stays closed to pairing');
      check(!visible($('pairing')) && $('recover-dialog').open, 'no optimistic pairing on failure');
      measure('pair-failure');
      $('recover-confirm').click();
      await until(()=>visible($('pairing-join')) && !$('recover-dialog').open, 'recovery returns to pairing');
      check(!visible($('recover-pair')) && !visible($('guidance')) && $('connection').textContent===expected.waiting, 'pairing without stale offline warning');
      measure('pair-resumed');
      const sharing = variant => fetch('/fixture/sharing',{method:'POST',body:variant});
      const scope = () => $('pairing-scope').textContent;
      await sharing('host');
      await until(()=>visible($('pairing-code')) && scope().includes(expected.onDemand),'scope before host code');
      check($('pairing-message').textContent===expected.hostPrompt, 'other computer uses this code');
      check([expected.text,expected.image,expected.fileInfo].every(label=>scope().includes(label)),'host sharing types');
      measure('host-sharing');
      await sharing('guest');
      await until(()=>visible($('pairing-join')) && scope()===expected.directional,'send only text and receive only images');
      check($('pairing-message').textContent===expected.guestPrompt, 'use the code on the other computer');
      measure('guest-sharing');
      await sharing('off');
      await until(()=>scope()===expected.off,'disabled clipboard');
      await sharing('paused');
      await until(()=>scope().includes(expected.paused) && scope().includes(expected.restart),'paused clipboard');
      await sharing('private-once');
      await until(()=>scope().includes(expected.privateOnce) && scope().includes(expected.restart),'private next copy');
      measure('private-sharing');
      await sharing('unknown');
      await until(()=>scope()===expected.unknown,'unknown scope');
      await navigate('#pairing .sharing-notice button','settings','settings-fields');
      await page('devices','pairing-input');
      await sharing('invite');
      await until(()=>visible($('group-add')),'invite shown');
      check(!visible($('group-sharing')),'ordinary connected screen should not show an invitation notice');
      $('group-add').click();
      check(visible($('group-sharing')) && $('group-scope').textContent.includes(expected.onDemand),'scope before invitation');
      await until(()=>!!$('group-code').textContent,'group invite code');
      measure('invite-sharing');
      await sharing('done');
      await until(()=>!visible($('group-sharing')) && !$('group-code').textContent && visible($('peer-name')),'consumed invite');
      await page('diagnostics','guide-start');
      $('guide-start').click();
      await until(()=>visible($('guide-confirm')), 'manual guide start');
      check($('guide-step').textContent.endsWith('3 / 5'), 'layout guide');
      measure('guide-layout');
      await navigate('#guide-link','layout','layout-title');
      await navigate('.page-nav [data-page=devices] svg','devices','guide-confirm');
      $('guide-confirm').click();
      check($('guide-step').textContent.endsWith('4 / 5'), 'guide waits for confirmed handoff');
      for(const [event,step] of [['crossed',5],['drop',6]]) {
        await fetch('/fixture/'+event,{method:'POST'});
        await until(()=>step===5?$('guide-step').textContent.endsWith('5 / 5'):$('guide-link').hidden,'guide '+event);
        if (step === 5) check($('guide-link').dataset.page === 'management' && !$('guide-link').hasAttribute('href'), 'dynamic guide route');
        measure('guide-'+event);
      }
      $('guide-close').click();
      check(!visible($('first-layout')),'guide did not close');
      await navigate('.page-nav [data-page=transfer] span','transfer','transfer-name');
      measure('transfer');
      await fetch('/fixture/retry',{method:'POST'});
      await until(() => visible($('transfer-retry')), 'retry failed drop');
      check($('transfer-retry').textContent === expected.retry,'retry label');
      $('transfer-retry').click();
      const folder = $('retry-folder');
      check(visible(folder) && !folder.value, 'system drop path must not be reused');
      measure('retry-receive');
      folder.value = '/fixture/不存在';
      folder.form.querySelector('[type=submit]').click();
      await until(() => $('transfer-message').textContent === expected.folderError, 'retry directory validation');
      check(folder.value === '/fixture/不存在', 'entered folder changed');
      measure('retry-error');
      folder.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}));
      check(!visible(folder) && !folder.value,'retry path must be discarded on cancel');
      await fetch('/fixture/running',{method:'POST'});
      await until(() => !visible($('transfer-retry')), 'retry must close on a new transfer');
      await navigate('.page-nav [data-page=mine]','mine','layout-title');
      check($('mine-title').textContent === expected.mine, 'settings title');
      measure('mine');
      await inspectOfflineLayouts({$, check, until, visible, measure, offline:expected.offline});
      $('spaces').open = true;
      check($('desk-name').value === data.desk, 'desk name translated');
      check(!visible($('cursor-locator')), 'locator visible on main workspace page');
      measure('workspaces');
      $('spaces').open = false;
      // The offscreen test view has no native launch handler. Simulate the
      // desktop message contract in this page only, without registering an app.
      const commands = [];
      const toggle = $('login-item');
      const answer = detail => window.dispatchEvent(new CustomEvent('mouseroam-login',{detail}));
      window.chrome = {webview:{postMessage:command=>commands.push(command)}};
      check(!visible($('mac-lock-setting')), 'Mac control hidden without host');
      // Keep the JS wrapper alive across the asynchronous preferences read.
      // A replacement WK wrapper does not carry the fixture's own property.
      const mockHandlers = window.webkit.messageHandlers;
      Object.defineProperty(mockHandlers, 'launch', {value:window.chrome.webview, configurable:true});
      await navigate('.menu-links [data-page=general] i','general','general');
      check(document.querySelector('.detail-heading h2').textContent === expected.general, 'general heading');
      check(visible($('language')) && toggle.disabled && !visible(toggle), 'no guessed startup state');
      check(commands.join() === 'login-get', 'opening general must not write');
      const lockToggle=$('mac-lock-control');
      await until(()=>visible(lockToggle) && !lockToggle.disabled,'Mac lock option');
      check(!lockToggle.checked,'locked control defaults off');
      lockToggle.click();
      check(commands.at(-1)==='mac-lock-on' && !lockToggle.checked && lockToggle.disabled,'wait for owner');
      window.dispatchEvent(new CustomEvent('mouseroam-lock',{detail:false}));
      await until(()=>!lockToggle.disabled,'cancel owner verification');
      check(!lockToggle.checked && $('mac-lock-state').textContent,'denied opt-in stays off');
      check(window.webkit.messageHandlers.launch === mockHandlers.launch, 'native test bridge retained');
      delete mockHandlers.launch;
      answer('off');
      check(visible(toggle) && !toggle.disabled && !toggle.checked, 'startup off');
      check(toggle.labels[0].textContent === expected.login,'startup label');
      measure('general');
      toggle.click();
      check(toggle.disabled && !toggle.checked && commands.at(-1)==='login-on','wait for registration');
      answer('approval');
      check(visible($('login-remove')) && !visible(toggle) && !visible($('login-replace')),'requires approval');
      measure('login-approval');
      window.dispatchEvent(new Event('focus'));
      check(commands.at(-1)==='login-get','recheck on return');
      answer('stale');
      check(visible($('login-replace')) && visible($('login-remove')), 'moved app');
      measure('login-stale');
      $('login-replace').click();
      check(commands.at(-1)==='login-on','registration explicitly replaced');
      answer('on');
      check(toggle.checked && !toggle.disabled, 'startup on');
      toggle.click();
      check(commands.at(-1)==='login-off','disable startup');
      answer('error');
      check(!visible(toggle) && visible($('login-retry')),'unknown after failure');
      measure('login-error');
      $('login-retry').click();
      check(commands.at(-1)==='login-get','retry reads only');
      answer('unsupported');
      check(!visible(toggle) && !visible($('login-actions')), 'unsupported');
      measure('login-unsupported');
      await navigate('.detail-heading [data-page=mine]','mine','layout-title');
      await navigate('.menu-links [data-page=management] i','management','management');
      check(document.activeElement === document.querySelector('.detail-heading [data-page=mine]'), 'back button focus');
      measure('management');
      await navigate('.detail-heading [data-page=mine]','mine','layout-title');
      await navigate('.menu-links [data-page=settings]','settings','settings-fields');
      measure('settings');
      await navigate('#clipboard-history-settings [data-page=controls]','controls','edit-binding');
      await page('diagnostics','diagnostic-rows');
      const paste = () => $('diagnostic-paste');
      await until(() => paste()?.previousElementSibling?.querySelector('dt')?.textContent === expected.recovery, 'diagnostics');
      const recovery = paste().previousElementSibling;
      const handoff = recovery.previousElementSibling;
      const display = handoff.previousElementSibling;
      check(display.querySelector('dt').textContent === expected.wake &&
          display.querySelector('dd').textContent.endsWith(' · '+expected.lit), 'display confirmation');
      check(handoff.querySelector('dt').textContent === expected.handoff, 'switch diagnostic preserved');
      check(handoff.querySelector('dd').textContent.endsWith(' · '+expected.elevated+' · '+expected.painted), 'elevated window and hint receipt');
      check(recovery.querySelector('dd').textContent.endsWith(' · '+expected.resumed), 'input recovery diagnostic');
      check($('diagnostic-locator').querySelector('dt').textContent === expected.locatorTitle, 'locator diagnostic label');
      const locatorText = () => $('locator-result').textContent;
      check(locatorText() === expected.locatorEmpty, 'empty locator diagnostic');
      measure('locator-empty');
      // Keep the timestamp fixed to verify live changes of source or result alone.
      const at = Date.now();
      const time = new Date(at).toLocaleTimeString(code,{hour12:false});
      for (const [source,result,origin,outcome] of expected.locatorChecks) {
        const body = JSON.stringify({at,source,result,detail:'private-fixture-detail'});
        await fetch('/fixture/locator',{method:'POST',body});
        const text = outcome ? [time,origin,outcome].join(' · ') : expected.locatorEmpty;
        await until(() => locatorText() === text, 'locator '+source+' '+result);
        check(document.querySelectorAll('#diagnostic-locator').length === 1, 'duplicate locator diagnostic');
        measure('locator-'+result);
      }
      check(paste().querySelector('dt').textContent === expected.paste, 'paste diagnostic label');
      check(paste().querySelector('dd').textContent.endsWith(' · '+expected.preparing), 'attachment preparation result');
      check(!paste().textContent.includes('private-fixture-detail'), 'private paste diagnostic detail');
      for (const [reason,label] of [['unknown-target',expected.unknownDrop],['preparing',expected.dragPreparing],['invalid',null]]) {
        await fetch('/fixture/drag-result',{method:'POST',body:JSON.stringify({reason,at,detail:'private-fixture-detail'})});
        const row = () => $('diagnostic-drag');
        await until(() => label ? row()?.querySelector('dd')?.textContent.endsWith(' · '+label) : !row(), 'drag outcome '+reason);
        if (label) {
          check(row().querySelector('dt').textContent === expected.dragTitle, 'drag label');
          check(!row().textContent.includes('private-fixture-detail'), 'private drag data');
          check(document.querySelectorAll('#diagnostic-drag').length === 1, 'duplicate drag row');
          measure('drag-'+reason);
        }
      }
      await fetch('/fixture/paste-unknown',{method:'POST'});
      await until(() => !paste(),'unknown paste diagnostic');
      await fetch('/fixture/paste-excluded',{method:'POST'});
      await until(() => paste()?.textContent.includes(expected.excluded), 'system paste');
      await fetch('/fixture/paste-ready',{method:'POST'});
      await until(() => paste()?.querySelector('dd')?.textContent.endsWith(' · '+expected.ready), 'ready for native paste');
      await fetch('/fixture/paste-receipt',{method:'POST'});
      await until(() => paste()?.textContent.endsWith(expected.pointer+' · 127 ms'), 'delayed pointer receipt');
      await fetch('/fixture/paste-pet',{method:'POST'});
      await until(() => paste()?.textContent.endsWith(expected.pet+' · 127 ms'), 'same hint moved to pet');
      check(!paste().textContent.includes('private-fixture-detail'), 'no private context in hint');
      measure('diagnostics');
      const copy = $('diagnostic-copy');
      const copiedReply = (id,ok) => window.dispatchEvent(new CustomEvent('mouseroam-diagnostic-copy',{detail:{id,ok}}));
      check(visible(copy) && copy.textContent === expected.copyLog, 'localized copy action');
      const prior = $('handoff-history');
      check(!prior.hidden && !prior.open && prior.querySelectorAll('li').length === 9,'bounded collapsed handoff history');
      prior.querySelector('summary').click();
      check(prior.open && prior.textContent.includes(expected.guard),'previous refusals expand');
      measure('expanded-handoffs');
      prior.querySelector('summary').click();
      const oldCount = commands.length;
      const privateRow = document.createElement('div');
      privateRow.textContent = 'private-fixture-detail';
      $('diagnostic-rows').append(privateRow);
      copy.click();
      copy.click();
      check(copy.disabled && commands.length === oldCount+1, 'one desktop request');
      const request = commands.at(-1);
      const id = request.split(':')[1];
      check(/^diagnostic-copy:[a-f0-9]{16}:MouseRoam v/.test(request), 'version and id');
      check(request.includes('macOS') && request.includes('UDP') && request.includes('16 ms') &&
        request.includes('5 ms') && request.includes(expected.fallbacks), 'transport metrics');
      for (const field of [expected.guard,expected.prior,expected.noReply,expected.routed,
          '2026-12-30 00:00:00.000 UTC','2026-12-29 23:59:59.999 UTC','2026-12-29 23:59:50.000 UTC'])
        check(request.includes(field),'cross-device summary missing '+field);
      check(request.split('2026-12-30 00:00:00.000 UTC').length === 2,'latest handoff copied once');
      check(!request.includes('2026-12-29 23:59:59.990 UTC'),'older handoff removed');
      check(request.length < 8192 && new TextEncoder().encode(request).length < 16384,'shared text limit');
      for (const part of [expected.ready,expected.elevated,expected.handoff,expected.recovery,expected.lit,'127 ms'])
        check(request.includes(part),'missing diagnostic '+part);
      for (const secret of [data.address,'private-fixture-detail','private-file.txt','private-device','private-text'])
        check(!request.includes(secret),'unsafe diagnostic field');
      privateRow.remove();
      copiedReply('stale',true);
      check(copy.disabled,'stale acknowledgement');
      copiedReply(id,true);
      await until(()=>!copy.disabled && copy.textContent === expected.copied,'copy feedback');
      measure('diagnostic-copied');
      copy.click();
      copiedReply(commands.at(-1).split(':')[1],false);
      await until(()=>!copy.disabled && copy.textContent === expected.copyFailed,'copy failure');
      measure('diagnostic-failure');
      await fetch('/fixture/paste-expired',{method:'POST'});
      await until(() => !paste(),'expired paste diagnostic');
      await page('pet-settings','coats');
      measure('pet-settings');
      await page('controls','edit-binding');
      check($('edit-binding').textContent === expected.edit && $('edge-policy').options.length === 6, 'shortcut and policy');
      check($('excluded-apps').value === data.app, 'app name translated');
      const locator = $('cursor-locator');
      check(visible(locator) && !locator.disabled && locator.checked && locator.parentElement.textContent.trim() === expected.locator,
        'cursor locator label and default');
      const locatorNote = $(locator.getAttribute('aria-describedby'));
      check(visible(locatorNote) && locatorNote.textContent.trim() === expected.locatorNote, 'locator ring and pet explanation');
      for (const enabled of [false,true]) {
        locator.click();
        await until(() => !locator.disabled, 'save locator preference');
        const saved = (await (await fetch('/settings')).json()).cursorLocator;
        check(locator.checked === enabled && saved === enabled,
          'locator mismatch expected='+enabled+' checked='+locator.checked+' saved='+saved);
      }
      measure('controls');
      await until(()=>!$('jump-fields').disabled && visible($('jump-edit')),'jump control');
      $('jump-edit').click();
      const chord=(code,ctrlKey,altKey)=>document.dispatchEvent(new KeyboardEvent('keydown',{code,key:code,ctrlKey,altKey,bubbles:true}));
      chord('KeyV',false,true);
      check($('jump-note').textContent===expected.conflict,'conflict with history');
      measure('shortcut-conflict');
      chord('KeyJ',true,true);
      await until(()=>$('jump-binding').textContent.includes('J'),'save jump binding');
      $('jump-clear').click();
      await until(()=>$('jump-clear').hidden && !$('jump-fields').disabled,'clear jump binding');
      await page('about','language');
      check(document.querySelector('.detail-heading h2').textContent === expected.about, 'about heading');
      measure('about');
    }
    qa('normal');
    await until(() => innerWidth === 920, 'restore size');
    await report();
    $('language').value = next;
    $('language').dispatchEvent(new Event('change', {bubbles:true}));
  } catch(error) {
    qa('FAIL: '+String(error)+' '+String(error.stack));
    qa('failed');
  }
}

let index = 0, phase = 'first', code = tests[0], failures = 0, observations = 0, events, recovery;
let cursorLocator = true, permissionAction;
const next = () => tests[(index+1)%tests.length];
const types = {mjs:'text/javascript', html:'text/html', css:'text/css', png:'image/png', jpg:'image/jpeg'};
const host = createServer(async (req,res) => {
  res.setHeader('Cache-Control','no-store');
  res.setHeader('Content-Security-Policy',"default-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'");
  const path = new URL(req.url,'http://127.0.0.1').pathname;
  const send = data => {
    res.writeHead(200,{'Content-Type':'application/json'});
    res.end(JSON.stringify(data));
  };
  let content = '';
  for await (const chunk of req) content += chunk;
  if (path === '/fixture') {
    const t = key => translations[code]?.[key] ?? key;
    return send({code, phase, next:next(), data,
      expected:{conflict:t('与剪贴板历史快捷键冲突'),setup:t('连接局域网设备'), mine:t('我的'), edit:t('修改'), about:t('关于 MouseRoam'),
        invalid:t('配对信息已失效'),management:t('设备管理'),waiting:t('等待配对'),
        accessibility:t('辅助功能'),monitoring:t('输入监控'),permissionPaused:t('跨屏控制已暂停'),
        recheck:t('授权后会自动复查。若仍无法切屏，请重新打开 MouseRoam。'),
        monitoringManual:t('在「系统设置 › 隐私与安全性 › 输入监控」中开启 MouseRoam 的权限。'),
        genericPermission:t('请检查 Mac 的「输入监控」和「辅助功能」权限，无需重新配对。'),
        pausedInput:t('已暂停共享'),disconnected:t('共享已中断，键鼠已回到本机。'),
        showCode:t('在这台电脑显示连接码'),enterCode:t('输入另一台电脑的连接码'),
        sharing:t('配对后双方可共享键鼠。下一步可核对剪贴板共享范围。'),
        hostPrompt:t('在另一台电脑输入以下 IP 和连接码。在本机重启 MouseRoam 后会换码。'),
        guestPrompt:t('输入另一台电脑显示的 IP 和连接码。'),
        general:t('常规设置'),login:t('开机自动启动'),offline:t('离线'),
        onDemand:t('粘贴时才传输文件内容。'),text:t('文字与富文本'),image:t('图片'),fileInfo:t('文件信息'),
        directional:t('与同桌已授权设备自动同步，指针位置不影响共享。本机可发 {0}，可收 {1}。')
          .replace('{0}',t('文字与富文本')).replace('{1}',t('图片')),
        off:t('此空间已关闭剪贴板自动共享。'),paused:t('本机已暂停收发剪贴板。'),restart:t('重启后按已保存的设置共享。'),
        unknown:t('未能读取共享范围，请先检查剪贴板设置。'),
        privateOnce:t('下一次可共享的复制仅保留在本机，随后自动恢复共享。'),
        paste:t('最近文件粘贴'), handoff:t('上次切屏诊断'), preparing:t('正在准备附件…'),
        copyLog:t('复制日志'), copied:t('已复制'), copyFailed:t('复制失败，请重试'), fallbacks:t('回退到 TCP {0} 次').replace('{0}','10'),
        guard:t('本机仍在切屏保护期，请稍后重试'), prior:t('更早的切屏记录（{0}）').replace('{0}','9'),
        noReply:t('未及时收到 UDP 探测回复'),routed:t('跨网段已连接'),
        wake:t('最近本机亮屏'), lit:t('系统已报告亮屏'),
        dragTitle:t('最近文件拖放'), unknownDrop:t('无法确认落点，请改用复制粘贴'), dragPreparing:t('已松手，开始准备文件'),
        recovery:t('最近输入恢复'), elevated:t('管理员窗口限制输入，请按 Alt + Tab 切换窗口后重试'), resumed:t('已恢复键鼠输入'),
        painted:t('已在桌宠旁绘制提示'),
        ready:t('附件已就绪，请在目标位置粘贴。'),excluded:t('当前应用使用系统粘贴。'),
        pet:t('桌宠气泡已显示'),pointer:t('鼠标旁气泡已显示'),locator:t('跨屏找鼠标'),
        locatorNote:t('跨屏时显示扩散圈。开启桌宠后，当前猫咪会跟随指针。'),
        locatorTitle:t('最近跨屏找鼠标'),locatorEmpty:t('暂无记录。请从另一台电脑或另一块屏幕移入鼠标。'),
        locatorChecks:[
          ['local','shown',t('本机扩展屏'),t('动画已开始')],
          ['local','completed',t('本机扩展屏'),t('动画已完整播放')],
          ['remote','shown',t('从其他电脑切入'),t('动画已开始')],
          ['remote','recovered',t('从其他电脑切入'),t('恢复后播放完成')],
          ['return','shown',t('返回本机'),t('动画已开始')],
          ['return','interrupted',t('返回本机'),t('动画提前收起')],
          ['return','shown',t('返回本机'),t('动画已开始')],
          ['return','completed',t('返回本机'),t('动画已完整播放')],
          ['remote','completed',t('从其他电脑切入'),t('动画已完整播放')],
          ['return','disabled',t('返回本机'),t('开关已关闭')],
          ['local','drag',t('本机扩展屏'),t('拖动中，已跳过')],
          ['remote','cancelled',t('从其他电脑切入'),t('显示前已取消')],
          ['startup','asset',t('启动时'),t('动画资源加载失败')],
          ['startup','window',t('启动时'),t('动画窗口不可用')],
          ['remote','layer',t('从其他电脑切入'),t('动画窗口置顶失败')],
          ['startup','init',t('启动时'),t('动画初始化失败')],
          ['remote','position',t('从其他电脑切入'),t('无法确定指针位置')],
          ['return','shown',t('返回本机'),t('动画已开始')],
          ['return','draw',t('返回本机'),t('动画绘制失败')],
          ['constructor','shown'],
          ['remote','timeout',t('从其他电脑切入'),t('显示超时')],
          ['local','constructor'],
        ],
        retry:t('重试接收'),folderError:t('核对收件路径或重新选择目标目录。')}});
  }
  if (path === '/fixture/results') {
    const result = JSON.parse(content);
    assert.equal(result.code,code);
    assert.equal(result.phase,phase);
    observations++;
    console.log(code,phase,result.errors.length ? result.errors : 'OK');
    failures += result.errors.length;
    return send({});
  }
  if (path === '/fixture/multiple' && phase === 'first') {
    phase = 'setup';
    return send({});
  }
  if (path === '/fixture/next' && phase === 'switched') {
    phase = 'first';
    return send({done:++index === tests.length, passed:failures === 0});
  }
  if (path === '/desktop/language') {
    if (req.method === 'POST') {
      assert.equal(phase,'main');
      assert.equal(JSON.parse(content).language,next());
      phase = 'switched';
      code = next();
    }
    return send({language:code});
  }
  if (path === '/desktop/start') {
    assert.equal(phase,'setup');
    assert.deepEqual(JSON.parse(content),{role:'host',address:data.address});
    phase = 'main';
    return send({});
  }
  if (path === '/desktop/status') return send({
    workspace:phase==='first'?{...workspace,items:workspace.items.slice(0,1)}:workspace,addresses:[data.address]});
  if (path === '/events') {
    events = res;
    res.writeHead(200,{'Content-Type':'text/event-stream'});
    res.write('data: '+JSON.stringify(snapshot)+'\n\n');
    return;
  }
  if (path==='/fixture/layout') {
    events.write('data: '+JSON.stringify(layoutFixture(snapshot,content))+'\n\n');
    return send({});
  }
  if (path==='/fixture/permission') {
    const view={...snapshot,pairing:{phase:'idle'},trial:{input:content}};
    if (content==='windows') Object.assign(view,{platform:'windows',trial:{input:'permission'},connection:'disconnected'});
    if (content==='paused') Object.assign(view,{paused:true,trial:{input:'ready'}});
    if (content==='accessibility') Object.assign(view,{connection:'stopped',join:{phase:'unavailable'}});
    permissionAction = ['accessibility','input-monitoring'].includes(content) ? content : undefined;
    events.write('data: '+JSON.stringify(view)+'\n\n');
    return send({});
  }
  if (path==='/diagnostics/permission') {
    assert.equal(req.method,'POST');
    assert.equal(req.headers['x-crossscreen-diagnostics'],'1');
    assert.equal(req.headers['x-mr-generation'],workspace.generation);
    assert.equal(content,'');
    assert.ok(permissionAction,'only one user action for a known permission');
    const status=permissionAction==='accessibility'?204:503;
    permissionAction=undefined;
    return res.writeHead(status).end();
  }
  if (path==='/fixture/trust') {
    recovery = content;
    const trust = content==='offline' ? snapshot.trust : {phase:'unavailable',recoverable:content!=='temporary'};
    const view = {...snapshot, connection:content==='offline'?'disconnected':'stopped', trust, pairing:{phase:'idle'}};
    events.write('data: '+JSON.stringify(view)+'\n\n');
    return send({});
  }
  if (path==='/trust/revoke') assert.fail('cancelled unpair must not revoke');
  if (path==='/trust/recover') {
    assert.equal(req.method,'POST');
    assert.equal(req.headers['x-mr-generation'],workspace.generation);
    assert.equal(req.headers['x-crossscreen-trust'],'1');
    assert.deepEqual(JSON.parse(content),{confirmed:true});
    if (recovery==='retry') {
      recovery = 'confirm';
      return res.writeHead(409).end();
    }
    assert.equal(recovery,'confirm');
    recovery = undefined;
    const view = {...snapshot, connection:'stopped', trust:{phase:null}, pairing:{phase:'idle'}};
    events.write('data: '+JSON.stringify(view)+'\n\n');
    return res.writeHead(202).end();
  }
  if(path==='/fixture/sharing'){
    const kinds=['text','image','file'];
    const clipboardScope=content==='off'?{send:[],receive:[]}:content==='unknown'?undefined
      :content==='guest'?{send:['text'],receive:['image']}:{send:kinds,receive:kinds};
    const view=content==='done'?snapshot:content==='invite'?{...snapshot,clipboardScope,role:'host',
      controller:{...snapshot.controller,owner:'local'}}
      :{...snapshot,clipboardScope,clipboardMode:['private-once','paused'].includes(content)?content:'shared',
        connection:'waiting',trust:undefined,role:content==='host'?'host':'guest',
        pairing:{phase:content==='host'?'listening':'idle'}};
    events.write('data: '+JSON.stringify(view)+'\n\n');
    return send({});
  }
  if (path==='/pairing' || path==='/group') {
    assert.equal(JSON.parse(content).action,path==='/pairing'?'details':'invite');
    return send({address:data.address,code:'000000',validForMs:300000});
  }
  if(path==='/fixture/crossed'||path==='/fixture/drop'){
    const dropped=path.endsWith('drop');
    events.write('data: '+JSON.stringify({...snapshot,trial:{input:'ready',crossings:1,receipt:dropped?'edge':undefined},
      activeTransfers:dropped?[]:[{...snapshot.transfer,id:'edge',edgeDrag:true}]})+'\n\n');
    return send({});
  }
  if (path === '/fixture/drag-result') {
    events.write('data: '+JSON.stringify({...snapshot,dragCheck:JSON.parse(content)})+'\n\n');
    return send({});
  }
  if (path === '/fixture/locator') {
    events.write('data: '+JSON.stringify({...snapshot,cursorLocator:JSON.parse(content)})+'\n\n');
    return send({});
  }
  if (path.startsWith('/fixture/paste-')) {
    const pasteCheck = {
      '/fixture/paste-unknown': {reason:'constructor',at:Date.now()},
      '/fixture/paste-excluded': {reason:'excluded',at:Date.now()},
      '/fixture/paste-ready': {reason:'ready',at:snapshot.pasteCheck.at},
      '/fixture/paste-receipt': {reason:'ready',at:snapshot.pasteCheck.at,elapsedMs:127,hint:'pointer'},
      '/fixture/paste-pet': {reason:'ready',at:snapshot.pasteCheck.at,elapsedMs:127,hint:'pet',detail:'private-fixture-detail'},
      '/fixture/paste-expired': {reason:'ready',at:Date.now()-600001},
    }[path];
    events.write('data: '+JSON.stringify({...snapshot,pasteCheck})+'\n\n');
    return send({});
  }
  if (path === '/fixture/retry' || path === '/fixture/running') {
    const transfer = path === '/fixture/retry'
      ? {id:'test-receive',state:'failed',direction:'incoming',reason:'destination',name:data.file,
        canRetry:true,retryReceipt:'synthetic',retryUntil:Date.now()+60_000}
      : snapshot.transfer;
    events.write('data: '+JSON.stringify({...snapshot,transfer})+'\n\n');
    return send({});
  }
  if (path === '/transfer/retry') {
    assert.equal(req.headers['x-crossscreen-transfer'],'1');
    assert.deepEqual(JSON.parse(content),{id:'test-receive',retryReceipt:'synthetic',directory:'/fixture/不存在'});
    res.writeHead(400,{'Content-Type':'application/json'});
    return res.end(JSON.stringify({reason:'destination'}));
  }
  if(path==='/clipboard-history')return send({});
  if(path==='/settings'){
    const keys=[];
    if(req.method==='POST'){
      const {key,value}=JSON.parse(content);
      if (key === 'cursorLocator') {
        assert.equal(typeof value,'boolean');
        cursorLocator = value;
        return send({cursorLocator});
      }
      assert.equal(key,'jumpKeys');assert.equal(value.id,'hub');assert.equal(value.scope,'test');
      if(value.chord){assert.deepEqual(value.chord,{mask:5,key:13});keys.push({id:'hub',...value.chord});}
    }
    return send({deskName:data.desk,excludedApps:[data.app],cursorLocator,jumpKeys:{scope:'test',keys},
      macLockControl:{available:true,enabled:false}});
  }
  if (path === '/diagnostics') return send({network:'available',adapter:'input-monitoring',discovery:'connected',
    pointerLink:{transport:'udp',reason:'ready',rttMs:16,jitterMs:5,fallbacks:10,
      lastFallback:{reason:'no-reply',at:Date.UTC(2026,11,30)-10000,detail:'private-fixture-detail'}},
    handoffHistory:[snapshot.handoffCheck,...['takeover-guard','control-sending','handoff-pending','local-paused',
      'peer-paused','control-locked','peer-offline','source-timeout','control-busy','source-cancel']
      .map((reason,i)=>({at:Date.UTC(2026,11,30)-1-i,reason,detail:'private-fixture-detail'}))],
    address:data.address,name:'private-device',file:'private-file.txt',text:'private-text',
    reachability:'connected',subnet:'routed',transport:'connected',pairing:'verified',receive:'ready'});
  if (path === '/access') return send({control:true,text:true,files:true});
  const file = path === '/' ? ['first','setup'].includes(phase) ? 'desktop-setup.html' : 'index.html' : path.slice(1);
  if (!/^[a-zA-Z0-9-]+\.(mjs|css|html|png|jpg)$/.test(file)) return res.writeHead(404).end();
  const mime = types[file.split('.').at(-1)];
  try {
    let bytes = file === 'fixture.mjs' ? inspectOfflineLayouts.toString()+'\n('+inspect.toString()+')()' : readFileSync(new URL('../ui/'+file,import.meta.url));
    if (mime === 'text/html') bytes = bytes.toString().replace('</body>','<script type="module" src="/fixture.mjs"></script></body>');
    res.writeHead(200,{'Content-Type':mime});
    res.end(bytes);
  } catch { res.writeHead(404).end(); }
});
host.listen(0,'127.0.0.1');
await once(host,'listening');
try {
  // Each language starts with a clean, non-persistent web view, then reloads
  // that same view to verify a real language change.
  for(const locale of tests) {
    assert.equal(code,locale);
    const window=spawn(check,['http://127.0.0.1:'+host.address().port+'/'],{stdio:'inherit'});
    const [exit]=await once(window,'exit');
    assert.equal(exit,0,'WKWebView localization checks failed for '+locale);
  }
  assert.equal(observations,tests.length*4);
  assert.equal(failures,0);
  console.log('PASS: '+tests.length+' languages, setup, permission changes, pairing recovery, language changes, device, transfer, settings, shortcuts and About at two sizes.');
} finally {
  host.closeAllConnections();
  host.close();
}
