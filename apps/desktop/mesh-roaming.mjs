// SPDX-License-Identifier: MPL-2.0
import {createHmac,randomBytes,timingSafeEqual} from 'node:crypto';
import {createSocket} from 'node:dgram';
import {ipv4Interfaces,isLocalIPv4,isServicePort} from './discovery.mjs';

// Never advertise a member identifier, certificate, address list or workspace name.
// Both the requester and the responding TLS listener must hold the signed pair's
// current-epoch secret. A response is a short-lived routing hint, never a login.
const destination='239.255.39.13', discoveryPort=39513;
const query=/^MR3 Q (\d{13}) ([a-f0-9]{32}) ([a-f0-9]{64})$/;
const reply=/^MR3 R ([a-f0-9]{32}) (\d{4,5}) ([a-f0-9]{64})$/;
const mac=(key,...fields)=>createHmac('sha256',key).update(JSON.stringify(fields)).digest('hex');
const equal=(a,b)=>timingSafeEqual(Buffer.from(a),Buffer.from(b));
const scope=token=>createHmac('sha256',Buffer.from(token,'hex')).update('MouseRoam offline address proof v1').digest();
const valid=(plan,time)=>time>=plan.issued && time<plan.expires;
const socketClose=s=>{try{s.close();}catch{}};

// One challenge book per active workspace, never persisted. Include the observed
// UDP endpoint in the proof so that relaying a reply from another IP is useless.
export function addressProofs(self,plan,now=Date.now){
  const pairs=plan.links.map(link=>({link,key:scope(link.token)}));
  const sent=new Map(),seen=new Map();
  const prune=time=>{
    for(const [nonce,entry] of sent)if(time>=entry.until)sent.delete(nonce);
    for(const [nonce,until] of seen)if(time>=until)seen.delete(nonce);
  };
  return {
    ask(peer,local){
      const time=now(),pair=pairs.find(({link})=>link.peer===peer && link.listener!==self);
      if(!pair || !valid(plan,time))return;
      prune(time);
      if(sent.size>=128)return;
      const nonce=randomBytes(16).toString('hex');
      const proof=mac(pair.key,'query',nonce,time,local.address,local.port);
      sent.set(nonce,{pair,time,local,until:time+2400});
      return 'MR3 Q '+time+' '+nonce+' '+proof;
    },
    answer(message,from){
      const time=now();
      if(!valid(plan,time)||message.length>128)return;
      const match=query.exec(message);
      if(!match || Math.abs(time-Number(match[1]))>60000)return;
      prune(time);
      if(seen.has(match[2])||seen.size>=4096)return;
      const signed=Number(match[1]);
      const pair=pairs.find(({link,key})=>link.listener===self &&
        equal(mac(key,'query',match[2],signed,from.address,from.port),match[3]));
      if(!pair)return;
      seen.set(match[2],signed+60001);
      let answered=false;
      return {link:pair.link,response(address,port){
        if(answered || !valid(plan,now()) || !isServicePort(port))return;
        answered=true;
        const tag=mac(pair.key,'reply',match[2],signed,from.address,from.port,address,port);
        return 'MR3 R '+match[2]+' '+port+' '+tag;
      }};
    },
    accept(message,from,local){
      const time=now();
      if(!valid(plan,time)||message.length>128)return;
      const match=reply.exec(message);
      if(!match)return;
      const entry=sent.get(match[1]),port=Number(match[2]);
      if(!entry || !isServicePort(port) || entry.time>time || entry.until<=time ||
        entry.local.address!==local.address || entry.local.port!==local.port)return;
      const tag=mac(entry.pair.key,'reply',match[1],entry.time,local.address,local.port,from.address,port);
      if(!equal(match[3],tag))return;
      sent.delete(match[1]);
      return {...entry.pair.link,address:from.address,port};
    }
  };
}

// Favor the previous interface while it is still usable. On multi-interface
// hosts an authenticated query may select a closer interface, but never displace
// a healthy session. Address proximity only helps route an already trusted pair.
function bestAddress(addresses,preferred,remote){
  const choices=[...addresses];
  if(choices.includes(preferred))choices.unshift(preferred);
  if(!remote)return choices[0];
  const octets=remote.split('.');
  const rank=ip=>{let n=0;for(const o of ip.split('.')){if(o!==octets[n])break;n++;}return n;};
  return choices.sort((a,b)=>rank(b)-rank(a))[0];
}

// Only the group owner of this object can authorize a connection. Interfaces,
// packet replies and stale callbacks are rechecked before every endpoint change.
export function meshRoaming({self,plan,active,mayConnect=()=>true,trust,current,connect,disconnect,expire}){
  const localOnly=process.env.CROSSSCREEN_DESKTOP_LOOPBACK==='1';
  const addresses=()=>localOnly?['127.0.0.1']:ipv4Interfaces().sort();
  let stopped=false,busy=false,network,generation=0,listener;
  const senders=new Map();
  let book,checking;
  const alive=stamp=>!stopped && active() && stamp===generation && valid(plan,Date.now());
  function invalidate(){
    if(stopped || !active())return;
    close();
    expire();
  }
  function checkTrust(){
    if(checking)return checking;
    // A stalled storage operation must not keep a live session authorized.
    // Share only the in-flight check, never cache a previous positive result.
    let deadline;
    const timeout=new Promise(resolve=>{deadline=setTimeout(()=>resolve(false),4000).unref();});
    checking=Promise.race([Promise.resolve().then(trust),timeout])
      .then(value=>value===true,()=>false)
      .finally(()=>{clearTimeout(deadline);checking=undefined;});
    return checking;
  }
  const enabled=async stamp=>{
    if(!alive(stamp))return false;
    const accepted=await checkTrust();
    if(stopped || !active() || stamp!==generation)return false;
    if(!accepted || !valid(plan,Date.now())){invalidate();return false;}
    // During a same-epoch merge only existing transfers may finish. The trust
    // and expiry checks above still run, even while new discovery is paused.
    return mayConnect();
  };
  function reset(){
    generation++;
    if(listener)socketClose(listener);
    listener=undefined;
    for(const socket of senders.values())socketClose(socket);
    senders.clear();
    book=undefined;
  }
  function bind(ips){
    reset();
    const stamp=generation;
    network=ips.join();
    if(!ips.length || localOnly)return;
    book=addressProofs(self,plan);
    const fail=()=>{if(generation===stamp)network=undefined;};
    function receive(socket,respond,localIP){
      let windowStart=0,count=0;
      socket.on('error',fail);
      socket.on('message',async(bytes,from)=>{
        if(bytes.length>128 || !alive(stamp) || !mayConnect() || !isLocalIPv4(from.address))return;
        const now=Date.now();
        if(now-windowStart>=1000 || now<windowStart){windowStart=now;count=0;}
        if(++count>192)return;
        try{
          if(respond){
            const verified=book.answer(bytes.toString(),from);
            if(!verified || !await enabled(stamp) || network!==addresses().join())return;
            const options=verified.link;
            const link=current(options.peer);
            if(link?.ready)return;
            const ip=bestAddress(ips,link?.address??options.address,from.address);
            if(!link || link.address!==ip){
              connect({...options,address:ip});
              return; // A new TCP listener must actually bind before announcing.
            }
            const sender=senders.get(ip);
            if(!sender || !link.boundPort)return;
            const response=verified.response(ip,link.boundPort);
            if(response)sender.send(response,from.port,from.address,()=>{});
          }else{
            const verified=book.accept(bytes.toString(),from,{address:localIP,port:socket.address().port});
            if(!verified || !await enabled(stamp) || network!==addresses().join())return;
            const link=current(verified.peer);
            if(!link?.ready && (!link || link.address!==verified.address || link.port!==verified.port))
              connect(verified);
          }
        }catch{/* A socket may disappear during an interface change. */}
      });
    }
    if(plan.links.some(link=>link.listener===self)){
      const socket=createSocket({type:'udp4',reuseAddr:true});
      listener=socket;
      receive(socket,true);
      socket.bind(discoveryPort,'0.0.0.0',()=>{
        if(stamp!==generation)return;
        let joined=false;
        for(const ip of ips)try{socket.addMembership(destination,ip);joined=true;}catch{/* Try other interfaces. */}
        if(!joined)fail();
      });
    }
    for(const ip of ips){
      const socket=createSocket('udp4');
      senders.set(ip,socket);
      receive(socket,false,ip);
      socket.bind(0,ip,()=>{
        if(stamp!==generation)return;
        try{
          socket.setMulticastInterface(ip);
          socket.setMulticastTTL(1);
          ask(ip,socket);
        }catch{fail();}
      });
    }
  }
  function ask(ip,socket){
    if(!alive(generation) || !mayConnect())return;
    try{
      const local={address:ip,port:socket.address().port};
      for(const options of plan.links){
        if(options.listener===self || current(options.peer)?.ready)continue;
        const packet=book.ask(options.peer,local);
        if(packet)socket.send(packet,discoveryPort,destination,()=>{});
      }
    }catch{/* Not bound yet; the binding callback sends the first round. */}
  }
  async function tick(){
    if(stopped || !active())return;
    if(!valid(plan,Date.now())){invalidate();return;}
    if(busy)return;
    busy=true;
    try{
      if(!await enabled(generation))return;
      const ips=addresses(),changed=network!==ips.join();
      if(changed)bind(ips);
      for(const options of plan.links){
        const link=current(options.peer),host=options.listener===self;
        if(!ips.length || (host && link && !ips.includes(link.address))){
          if(link)disconnect(options.peer);
          if(!ips.length)continue;
        }
        if(!current(options.peer)){
          const address=host?bestAddress(ips,options.address):options.address;
          if(localOnly ? address==='127.0.0.1' : isLocalIPv4(address))connect({...options,address});
        }
      }
      if(!changed)for(const [ip,socket] of senders)ask(ip,socket);
    }finally{busy=false;}
  }
  const refresh=()=>{void tick().catch(invalidate);};
  const timer=setInterval(refresh,2000).unref();
  function close(){
    if(stopped)return;
    stopped=true;
    clearInterval(timer);
    reset();
  }
  refresh();
  return {close};
}
