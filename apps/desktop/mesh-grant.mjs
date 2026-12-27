// SPDX-License-Identifier: MPL-2.0
import 'reflect-metadata';
import { X509Certificate as PortableCertificate } from '@peculiar/x509';
import { createHash, createPrivateKey, diffieHellman, hkdfSync, sign, verify, X509Certificate } from 'node:crypto';
import { isLocalIPv4 } from './discovery.mjs';

const lifetime = 24 * 60 * 60 * 1000;
const grantDomain = 'MouseRoam offline grant v1';
const secretDomain = 'MouseRoam member direct link v1';
const positive = value => Number.isSafeInteger(value) && value > 0;
const validId = id => typeof id === 'string' && /^(?:first|[a-f0-9]{32})$/.test(id);
const fields = (value, names) => value && typeof value === 'object' && !Array.isArray(value)
  && Object.keys(value).length === names.length && names.every(name => Object.hasOwn(value, name));
const reject = () => { throw new Error('Invalid mesh credentials'); };

function certificate(pem, now, issued = now, authority = false) {
  if (typeof pem !== 'string' || pem.length > 4096) reject();
  const cert = new X509Certificate(pem);
  if (cert.toString().trim() !== pem.replaceAll('\r\n', '\n').trim()
    || !(cert.validFromDate.getTime() <= issued && now < cert.validToDate.getTime())
    || (!authority && cert.ca) || cert.subject !== cert.issuer
    || !cert.checkHost('cross-screen-prototype', { subject: 'never', wildcards: false })
    || cert.publicKey.asymmetricKeyType !== 'ec' || cert.publicKey.asymmetricKeyDetails.namedCurve !== 'prime256v1'
    || !cert.verify(cert.publicKey)) reject();
  // Node 22 builds without signatureAlgorithmOid use the same X.509 parser as pairing.
  if (cert.signatureAlgorithmOid === undefined) {
    const algorithm = new PortableCertificate(cert.raw).signatureAlgorithm;
    if (algorithm.name !== 'ECDSA' || algorithm.hash?.name !== 'SHA-256') reject();
  } else if (cert.signatureAlgorithmOid !== '1.2.840.10045.4.3.2') reject();
  const { x, y } = cert.publicKey.export({ format: 'jwk' });
  return { cert, point: x + '.' + y, fingerprint: createHash('sha256').update(cert.raw).digest('hex') };
}

function privateKey(identity, certificate) {
  if (typeof identity.key !== 'string' || identity.key.length > 4096) reject();
  const key = createPrivateKey(identity.key);
  if (!certificate.cert.checkPrivateKey(key)) reject();
  return key;
}

function memberList(members) {
  if (!Array.isArray(members) || members.length > 7) reject();
  const ids = new Set();
  return Array.from(members, member => {
    if (!fields(member, ['id', 'cert', 'ip'])) reject();
    const { id, cert, ip } = member;
    if (!validId(id) || ids.has(id) || !isLocalIPv4(ip, true) || typeof cert !== 'string' || cert.length > 4096) reject();
    ids.add(id);
    return { id, cert, ip };
  });
}

function checkIdentities(authority, body, now) {
  const points = new Set([authority.point]);
  for (const member of body.members) {
    const peer = certificate(member.cert, now, body.issued);
    if (points.has(peer.point)) reject();
    points.add(peer.point);
  }
}

// Fixed-position tuples keep the bytes independent of object key insertion order,
// locale and platform. Only the public member records enter the signed message.
function payload({ v, authority, epoch, issued, expires, free, members }) {
  return Buffer.from(JSON.stringify([grantDomain, v, authority, epoch, issued, expires, free,
    members.map(({ id, cert, ip }) => [id, cert, ip])]), 'utf8');
}

function snapshot(authority, { epoch, issued, free, members }, now) {
  if (!positive(epoch) || !positive(issued) || !positive(now) || issued > now
    || !positive(issued + lifetime) || now >= issued + lifetime || typeof free !== 'boolean') reject();
  return { v: 1, authority: authority.fingerprint, epoch, issued, expires: issued + lifetime,
    free, members: memberList(members) };
}

export function signGrant(pair, options) {
  if (pair?.groupMember) reject();
  const now = Date.now();
  const authority = certificate(pair.cert, now, options.issued, true);
  const key = privateKey(pair, authority);
  const body = snapshot(authority, options, now);
  checkIdentities(authority, body, now);
  const signature = sign('sha256', payload(body), { key, dsaEncoding: 'ieee-p1363' });
  return { body, signature: signature.toString('base64url') };
}

export function verifyGrant(pair, grant, { minEpoch = 0, minIssued = 0, now = Date.now() } = {}) {
  try {
    if (!fields(grant, ['body', 'signature']) || typeof grant.signature !== 'string'
      || !/^[A-Za-z0-9_-]{86}$/.test(grant.signature)
      || !Number.isSafeInteger(minEpoch) || minEpoch < 0 || !Number.isSafeInteger(minIssued) || minIssued < 0
      || !fields(grant.body, ['v', 'authority', 'epoch', 'issued', 'expires', 'free', 'members'])) return null;
    const input = grant.body;
    if (input.v !== 1 || input.epoch < minEpoch || input.issued < minIssued) return null;
    const authority = certificate(pair.cert, now, input.issued, true);
    const body = snapshot(authority, input, now);
    if (body.authority !== input.authority || body.expires !== input.expires) return null;
    const signature = Buffer.from(grant.signature, 'base64url');
    if (signature.toString('base64url') !== grant.signature || !verify('sha256', payload(body),
      { key: authority.cert.publicKey, dsaEncoding: 'ieee-p1363' }, signature)) return null;
    checkIdentities(authority, body, now);
    return body;
  } catch { return null; }
}

// The caller first verifies the signed roster and looks up both member IDs there.
// Network addresses can change without changing the member's identity.
export function meshSecret(identity, self, otherMember, authorityCert, epoch) {
  if (!validId(self) || !positive(epoch)) reject();
  const [other] = memberList([otherMember]);
  if (self === other.id) reject();
  const now = Date.now();
  const authority = certificate(authorityCert, now, now, true);
  const local = certificate(identity.cert, now);
  const peer = certificate(other.cert, now);
  if (new Set([authority.point, local.point, peer.point]).size !== 3) reject();
  const endpoints = [[self, local.fingerprint], [other.id, peer.fingerprint]];
  if (self > other.id) endpoints.reverse();
  const context = Buffer.from(JSON.stringify([secretDomain, epoch, ...endpoints]), 'utf8');
  const shared = diffieHellman({ privateKey: privateKey(identity, local), publicKey: peer.cert.publicKey });
  try {
    const secret = Buffer.from(hkdfSync('sha256', shared, Buffer.from(authority.fingerprint, 'hex'), context, 32));
    try { return secret.toString('hex'); } finally { secret.fill(0); }
  } finally { shared.fill(0); }
}
