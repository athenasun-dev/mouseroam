// SPDX-License-Identifier: MPL-2.0
// The coordinator publishes a focus directory only. It cannot grant a seat,
// change trust, or relay keystrokes. Each target reports its own source.
export function meshCoordinator({self,send,changed}) {
  let peers=[],leader='hub',term=0,directory={},local;
  const reports=new Map();
  function publish(value){
    if(JSON.stringify(directory)===JSON.stringify(value))return;
    directory=value;
    changed();
  }
  function pulse(){
    if(!peers.length)return;
    if(leader===self){
      const entries=peers.map(id=>[id,id===self?local:reports.get(id)])
        .filter(([id,source])=>source && source!==id && peers.includes(source));
      publish(Object.fromEntries(entries));
    }
    for(const id of peers)if(id!==self)send(id,{type:'coord',leader,term,source:local,
      ...(leader===self && {directory})});
  }
  function elect(next,epoch){
    leader=next;term=epoch;directory={};reports.clear();
    changed();
  }
  return {
    state:()=>({coordinator:leader,term,directory}),
    update(ids,source){
      peers=[...ids].sort();local=source;
      for(const id of reports.keys())if(!peers.includes(id))reports.delete(id);
      if(!peers.includes(leader))elect(peers[0],term+1);
      pulse();
    },
    receive(id,msg){
      if(!peers.includes(id)||!peers.includes(msg.leader)||!Number.isSafeInteger(msg.term)
          ||msg.term<0||msg.term>1e9)return;
      if(msg.term>term || (msg.term===term && msg.leader<leader))elect(msg.leader,msg.term);
      if(msg.term!==term || msg.leader!==leader)return;
      if(self===leader)reports.set(id,peers.includes(msg.source)?msg.source:id);
      if(id===leader && msg.directory && typeof msg.directory==='object')
        publish(Object.fromEntries(Object.entries(msg.directory).filter(([k,v])=>peers.includes(k)&&peers.includes(v)&&k!==v)));
    },pulse
  };
}
