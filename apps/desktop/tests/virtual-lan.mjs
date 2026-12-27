// SPDX-License-Identifier: MPL-2.0
// Child-only test fixture. Route simulated LAN traffic over loopback, retaining
// real TLS, authentication, UDP discovery messages and desktop worker lifetimes.
import os from 'node:os';
import net from 'node:net';
import tls from 'node:tls';
import dgram from 'node:dgram';
import { syncBuiltinESMExports } from 'node:module';
import { readFileSync, existsSync } from 'node:fs';

const loop = '127.0.0.1';
const base = process.env.MR_TEST_LAN;
if (!base) throw Error('Missing isolated LAN fixture');
const myRole = process.env.MR_TEST_ROLE;
const peer = myRole === 'host' ? 'guest' : 'host';
function addresses(role) {
  return readFileSync(base + '/' + role + '.net','utf8').trim().split(/ +/).filter(Boolean);
}
os.networkInterfaces = () => ({test: addresses(myRole).map(address => ({address, internal:false, family:'IPv4'}))});
const listen = net.Server.prototype.listen;
net.Server.prototype.listen = function(port, address, ...rest) {
  if (typeof address === 'string' && address !== loop) {
    if (!addresses(myRole).includes(address)) throw Error('Binding stale IP');
    address = loop;
  }
  return listen.call(this,port,address,...rest);
};
const connect = tls.connect;
tls.connect = function(options, ...rest) {
  if (!options.host?.startsWith('192.168.88.')) throw Error('Unexpected test destination');
  const localAddress = addresses(myRole)[0], remoteAddress = options.host;
  const reachable = localAddress && addresses(peer).includes(remoteAddress);
  const socket = connect.call(this,{...options,host:loop,port:reachable ? options.port : 1},...rest);
  Object.defineProperties(socket,{remoteAddress:{value:remoteAddress},localAddress:{value:localAddress}});
  return socket;
};
const create = dgram.createSocket;
dgram.createSocket = (...args) => {
  const socket = create(...args);
  const bind = socket.bind.bind(socket), send = socket.send.bind(socket), emit = socket.emit.bind(socket);
  const discoveryPort = Number(process.env.CROSSSCREEN_DESKTOP_SHARED_PORT) + 2;
  const presencePort=role=>discoveryPort+(role==='host'?1:2);
  socket.bind = (port, address, cb) => bind(port===39512 ? presencePort(myRole) : port ? discoveryPort : 0, loop, cb);
  socket.addMembership = socket.setMulticastInterface = () => {};
  socket.send = (data, port, address, cb) => {
    if (existsSync(base+'/no-multicast')) return cb();
    return send(data, address === '239.255.39.12' ? presencePort(peer) : address === '239.255.39.11' ? discoveryPort : port, loop, cb);
  };
  socket.emit = (event, ...values) => {
    if (event === 'message') values[1].address = addresses(peer)[0];
    return emit(event,...values);
  };
  return socket;
};
syncBuiltinESMExports();
