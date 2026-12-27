// SPDX-License-Identifier: MPL-2.0
import {t} from './i18n.mjs';

// Only count confirmations observed since the user accepted the current layout.
// A receipt can only finish a trial if this window first saw that drop in flight.
export function firstUse() {
  let open=false, dismissed=false, acknowledged=false, crossed=false, delivered=false;
  let baseline=0, pending=new Set(), previous=new Set();
  function reset() {
    acknowledged=crossed=delivered=false;
    pending.clear();previous.clear();
  }
  function progress(snapshot) {
    const {connection,group,paused,peerPaused,locked,layout,trust,trial}=snapshot;
    const connected=connection==='online' && trust?.phase==='trusted' &&
      (!group || group.devices.some(row=>row.id!==group.self && row.online));
    if(!connected){reset();return 1;}
    if(trial?.input!=='ready' || paused || peerPaused || locked){reset();return 2;}
    if(layout?.phase!=='ready' || !acknowledged){reset();return 3;}
    if((trial.crossings??0)>baseline)crossed=true;
    if(!crossed) {
      for(const item of snapshot.activeTransfers??[])previous.add(item.id);
      return 4;
    }
    if(pending.has(trial.receipt))delivered=true;
    pending=new Set((snapshot.activeTransfers??[]).filter(item=>item.edgeDrag && !previous.has(item.id)).map(item=>item.id));
    return delivered?6:5;
  }
  return {
    start(){reset();open=true;},
    close(){dismissed=true;open=false;reset();},
    confirm(snapshot){
      if(!open || progress(snapshot)!==3 || snapshot.layout?.phase!=='ready')return false;
      baseline=snapshot.trial?.crossings??0;
      previous=new Set((snapshot.activeTransfers??[]).map(item=>item.id));
      acknowledged=true;
      return true;
    },
    update(snapshot){
      if(!dismissed && snapshot.pairing?.phase==='paired')open=true;
      if(snapshot.trust?.phase==='revoked'){open=false;dismissed=false;reset();}
      return open ? progress(snapshot) : 0;
    }
  };
}

export function mountFirstUse(get, current) {
  const trial=firstUse();
  const messages=[
    '',t('先让两台电脑加入同一设备组。'),
    t('检查两端的键鼠权限，恢复共享并解除屏幕锁定。'),
    t('按实际位置排列屏幕，让要跨越的两条边贴合。'),
    t('将鼠标推过接缝，试试控制另一台电脑。'),
    t('已切屏。拖一个小文件到另一台电脑的桌面，松手后等待确认。'),
    t('切屏和文件拖拽均已成功。')
  ];
  function draw(){
    const snapshot=current(), step=trial.update(snapshot);
    get('first-layout').hidden=!step;
    if(!step)return;
    get('guide-step').textContent=t('使用引导')+' · '+Math.min(step,5)+' / 5';
    get('guide-copy').textContent=messages[step];
    const link=get('guide-link');
    link.hidden=step===6;
    link.dataset.page=step===3?'layout':step===5?'management':'diagnostics';
    link.textContent=step===3?t('屏幕布局'):step===5?t('设备管理'):t('连接与自检');
    get('guide-confirm').hidden=step!==3;
    get('guide-confirm').disabled=snapshot.layout?.phase!=='ready';
    get('guide-close').textContent=step===6?t('关闭'):t('跳过');
  }
  get('guide-start').onclick=()=>{trial.start();draw();location.hash='devices';get('first-layout').scrollIntoView({block:'nearest'});};
  get('guide-confirm').onclick=()=>{trial.confirm(current());draw();};
  get('guide-close').onclick=()=>{trial.close();draw();};
  return draw;
}
