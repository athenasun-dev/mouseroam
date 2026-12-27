// SPDX-License-Identifier: MPL-2.0
import {joinGroup,listenGroup,memberId} from './group-transport.mjs';
import {createHmac} from 'node:crypto';

// The bootstrap sends one secret per pair. Separate the control and file keys.
export async function meshLink({listener,address,port=0,identity,pair,announce,receive,changed}) {
  const auth={cert:pair.cert,token:createHmac('sha256',Buffer.from(pair.token,'hex')).update('MouseRoam mesh 2').digest('hex')};
  const id=memberId(auth);
  let server,client,closed=false,retry,online=false,dialing=false,controller;
  function state(value,endpoint){
    if(!closed && online!==value){online=value;changed(value,endpoint);}
  }
  if(listener){
    const listen=port=>listenGroup({address,port,identity,capacity:2,lookup:key=>key===id && auth,
      connected:(_,endpoint)=>state(true,endpoint),disconnected:()=>state(false),receive:(_,msg)=>receive(msg)});
    try {server=await listen(port);}
    catch(error){
      // A cached rendezvous port can be occupied. Discovery signs the actual port.
      if(!port || error.code!=='EADDRINUSE')throw error;
      server=await listen(0);
    }
    announce(server.port);
  }
  async function dial(port){
    if(closed || client || dialing || listener || !Number.isInteger(port)||port<1||port>65535)return;
    dialing=true;
    controller=new AbortController();
    clearTimeout(retry);
    const reconnect=()=>{
      client=undefined;state(false);
      if(!closed)retry=setTimeout(()=>dial(port),1500).unref();
    };
    try {
      client=await joinGroup({address,port,pair:auth,receive,disconnected:reconnect,signal:controller.signal});
      if(closed)client.close();else state(true,client.endpoint);
    } catch {reconnect();} finally {dialing=false;}
  }
  return {dial,send:msg=>online && (listener?server.send(id,msg):client?.send(msg)),
    close(){closed=true;clearTimeout(retry);controller?.abort();client?.close();void server?.close();}};
}
