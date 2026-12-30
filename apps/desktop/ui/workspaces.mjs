// SPDX-License-Identifier: MPL-2.0
import { t } from './i18n.mjs';
const workspaceName=item=>item.id==='default' && item.name==='默认空间'?t('默认空间'):item.name;
let generation;
export function workspaceHeaders(){
  return generation ? {'X-MR-Generation':generation} : {};
}

// Only advisory UI refreshes use this timer. Native input, clipboard,
// pairing and the status stream stay connected while the page is hidden.
export function pollVisible(refresh, page = document) {
  let timer;
  function sync() {
    clearInterval(timer);
    if (page.hidden) return;
    refresh();
    timer = setInterval(refresh, 2500);
  }
  page.addEventListener('visibilitychange', sync);
  sync();
  return () => {
    page.removeEventListener('visibilitychange', sync);
    clearInterval(timer);
  };
}

export function mountWorkspaces(fetch) {
  const panel=document.getElementById('spaces');
  if(!panel)return;
  const select=panel.querySelector('select'), name=panel.querySelector('input');
  const hint=panel.querySelector('small'), switchButton=panel.querySelector('[data-action="select"]');
  let toggle=panel.querySelector('[data-mode]');
  const setup=!toggle;
  if(setup){
    toggle=document.createElement('button');
    toggle.type='button';
    toggle.dataset.mode='';
    switchButton.after(toggle);
  }
  switchButton.textContent=t('切换并锁定');
  hint.setAttribute('role','status');
  const message=panel.querySelector('[data-feedback]');
  let current,busy=false,reading=false;
  async function update(){
    if(busy || reading)return;
    reading=true;
    try {
      const response=await fetch('/desktop/status');
      if(!response.ok)return;
      const {workspace}=await response.json();
      if(!workspace || busy)return;
      if(generation && generation!==workspace.generation){ location.reload();return; }
      if(!generation){
        generation=workspace.generation;
        select.replaceChildren(...workspace.items.map(item=>new Option(workspaceName(item),item.id)));
        select.value=workspace.active;
        panel.hidden=setup && workspace.items.length<2;
      }
      current=workspace;
      const active=workspace.items.find(item=>item.id===workspace.active);
      const status=t("当前「{0}」 · ",workspaceName(active))+(workspace.locked?t('已手动锁定'):t('自动识别 · ')+t(workspace.reason));
      if(hint.textContent!==status)hint.textContent=status;
      toggle.textContent=workspace.locked?t('启用自动识别'):t('锁定当前空间');
    }catch{/* Main app handles disconnection. */}
    finally {reading=false;}
  }
  panel.addEventListener('click',async event=>{
    const button=event.target.closest('button');
    if(!current || !button || busy || button.id==='save-desk')return;
    const action=button.hasAttribute('data-mode')?(current.locked?'auto':'lock'):button.dataset.action;
    if(action==='select' && select.value===current.active){message.textContent=t('当前已在此空间。');return;}
    if(['rename','create'].includes(action) && !name.value.trim()){name.focus();message.textContent=t('请填写空间名称。');return;}
    busy=true;
    message.textContent=t('正在保存…');
    try{
      const result=await fetch('/desktop/workspaces',{method:'POST',
        headers:{'Content-Type':'application/json','X-CrossScreen-Desktop':'1'},
        body:JSON.stringify({action,id:select.value,name:name?.value,generation})});
      if(result.ok || result.status===409){location.reload();return;}
      message.textContent=t((await result.json()).error);
    }catch{message.textContent=t('未能切换，请重试。');}
    finally{busy=false;}
  });
  // Even a hidden first load needs the workspace generation for writes.
  if(document.hidden)void update();
  pollVisible(update);
}
