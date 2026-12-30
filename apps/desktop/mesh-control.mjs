// SPDX-License-Identifier: MPL-2.0
import {randomBytes} from 'node:crypto';

const offer=/^offer (left|right|up|down) (?:\d{1,4}|10000)(?: [a-f0-9]{32})?$/;
const next=/^group-next (left|right|up|down) (?:\d{1,4}|10000)$/;
const end=/^(return|return-drag \d{1,5} [a-f0-9]{32})$/;
const input=/^(move -?\d{1,4} -?\d{1,4}|button [0-2] [01]|wheel -?\d{1,4} -?\d{1,4}|key \d{1,3} [01]|history-request|screen-lock [01])$/;

// One local native adapter. Each device arbitrates only its own seat.
// Keep the legacy return in the packet. Only the pending seat may interpret
// these two optional reasons. Never pass arbitrary peer strings to an adapter.
export function rejection(line) {
  return line==='return locked' || line==='return dark' ? {line:'return',display:line.slice(7)} : {line};
}
export function replyLine({line,display}) {
  return line==='return' && (display==='locked'||display==='dark') ? 'return '+display : line;
}
export function meshControl({send,native,changed,across,now=Date.now}) {
  const seen=new Set();
  let seat, timer, protectUntil=0;
  const emit=(line,placement)=>send(seat.peer,{...(placement && {placement}),type:'seat',ticket:seat.ticket,seq:++seat.tx,...rejection(line)});
  function clear(reset=true) {
    if(!seat)return;
    clearTimeout(timer);
    seat=undefined;
    if(reset)native('input-control return');
    native('primary-control local');
    changed();
  }
  function start(peer,ticket,out) {
    seat={peer,ticket,out,tx:0,rx:out?0:1,confirmed:false};
    timer=setTimeout(cancel,600).unref();
  }
  function cancel(){
    if(!seat)return;
    emit(seat.out?'leave':'return');
    clear();
  }
  function confirm(){
    clearTimeout(timer);
    seat.confirmed=true;
    changed();
  }
  return {
    state:()=>seat && {...seat},cancel,
    lost(peer){if(seat?.peer===peer)clear();},
    local(line,peer,placement){
      if(offer.test(line)){
        if(seat || !peer || now()<protectUntil)return native('return');
        start(peer,randomBytes(16).toString('hex'),true);
        if(!emit(line,placement))clear();
      } else if(seat){
        if(!seat.out && line==='accepted' && !seat.confirmed){
          if(emit(line))confirm();else clear();
        } else if(!seat.out && seat.confirmed && next.test(line)){
          emit(line,placement);
        } else if(!seat.out && !seat.confirmed && (line==='return locked'||line==='return dark')){
          emit(line);clear(false);
        } else if(seat.out ? line==='leave' : end.test(line)){
          if(!seat.out)protectUntil=now()+800;
          emit(line);clear(false);
        } else if(seat.out && seat.confirmed && input.test(line) && !emit(line))clear();
      }
    },
    receive(peer,{ticket,seq,line,placement,display}){
      if(typeof ticket!=='string'||!/^[a-f0-9]{32}$/.test(ticket)||typeof line!=='string')return;
      if(seq===1 && offer.test(line)){
        if(seen.has(ticket))return;
        seen.add(ticket);
        if(seen.size>1024)seen.delete(seen.values().next().value);
        if(seat || now()<protectUntil){
          send(peer,{type:'seat',ticket,seq:1,line:'return'});return;
        }
        start(peer,ticket,false);
        native('primary-control peer');
        native(line,placement);
        return;
      }
      if(!seat || seat.peer!==peer || seat.ticket!==ticket || seq!==seat.rx+1)return;
      seat.rx=seq;
      if(seat.out ? end.test(line) : line==='leave'){
        native(seat.confirmed ? line : replyLine({line,display}));clear(false);
      } else if(seat.out && !seat.confirmed && line==='accepted'){
        native(line);confirm();
      } else if(seat.out && seat.confirmed && next.test(line)){
        across?.(peer,line,placement);
      } else if(!seat.out && seat.confirmed && input.test(line))native(line);
    }
  };
}
