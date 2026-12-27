// SPDX-License-Identifier: MPL-2.0
// Synthetic snapshots for the non-persistent WKWebView in localization-macos.mjs.
export function layoutFixture(snapshot, mode) {
  const waiting = {...snapshot, connection:'waiting', layout:{...snapshot.layout,phase:'waiting'},
    controller:{...snapshot.controller,active:false}, transfer:undefined};
  switch (mode) {
    case 'cold':
      return {...waiting, platform:'windows', trust:{phase:'trusted',peerName:'Studio-Workstation-Office'},
        screens:{localForm:'tower',local:[[0,0,1920,1080]]}};
    case 'unknown':
      return {...waiting, edge:'up', trust:{phase:'trusted'}, screens:undefined};
    case 'disconnected':
      return {...waiting, edge:'left', connection:'disconnected'};
    case 'group':
      return {...snapshot,group:{self:'first',focus:'first',owner:'hub',free:true,isolated:true,
        devices:['hub','first','third'].map((id,i)=>({id,name:'Desk '+i,online:i!==0,
          screens:[[0,0,1920,1080]],origin:[1920*i,0],form:'tower'}))}};
    case 'revoked':
      return {...waiting,trust:{phase:'revoked'}};
    case 'online':
      return snapshot;
    default:
      throw Error('Unknown layout fixture');
  }
}

// Injected into the isolated page along with the rest of the localization checks.
export async function inspectOfflineLayouts({$, check, until, visible, measure, offline}) {
  const local = $('layout-local'), peer = $('layout-peer');
  const expand = $('layout').querySelector('.expand-grid');
  const art = el => [...el.querySelectorAll('.hardware')].filter(visible);
  const badge = () => peer.querySelector('.station-offline');
  const bounds = el => el.getBoundingClientRect();
  const show = async (mode, ready) => {
    await fetch('/fixture/layout',{method:'POST',body:mode});
    await until(ready,'layout '+mode);
  };
  await show('cold',()=>peer.dataset.offline==='true' && art(peer).length===1);
  check(art(local)[0]?.dataset.form==='tower' && art(peer)[0].dataset.form==='monitor','cold artwork');
  check(peer.querySelector('.station-name')?.textContent==='Studio-Workstation-Office','full name');
  check(badge()?.textContent===offline && visible(badge()),'offline badge');
  check(bounds(badge()).right<=bounds($('layout-remove')).left+1,'badge obscured by removal');
  check(bounds(local).right<=bounds(peer).left+1,'cold alignment');
  check(peer.getAttribute('aria-disabled')==='true','offline drag disabled');
  peer.dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowLeft',bubbles:true}));
  measure('offline');
  expand.click();
  check(art(peer).length===1 && !$('layout').querySelector('.resolution, .seam'),'no invented geometry');
  expand.click();
  await show('unknown',()=>$('layout-preview').dataset.side==='up');
  check(!['Windows','Mac'].includes(peer.querySelector('.station-name').textContent),'no assumed platform');
  check(art(local).length===1 && art(peer).length===1 && bounds(peer).bottom<=bounds(local).top+1,'vertical fallback');
  check(visible(badge()),'vertical badge');
  await show('disconnected',()=>$('layout-preview').dataset.side==='left');
  check(art(local).length===2 && bounds(peer).right<=bounds(local).left+1,'known screens on disconnect');
  expand.click();
  check($('layout').querySelectorAll('.resolution').length===3 && !$('layout').querySelector('.seam'),'offline details');
  await show('online',()=>peer.getAttribute('aria-disabled')==='false');
  check(!badge() && $('layout').querySelector('.seam'),'live details on reconnect');
  expand.click();
  await show('group',()=>visible($('group-layout')) && art($('group-layout')).length===3);
  const member = $('group-layout').querySelector('button.offline');
  check(member.disabled && member.querySelector('.station-offline')?.textContent===offline,'read-only offline group');
  await show('revoked',()=>$('group-settings').hidden && $('layout-preview').hidden);
  check(!visible(peer) && !visible($('layout-remove')),'revoked peer hidden');
  await show('online',()=>visible(peer) && art(local).length===2);
}
