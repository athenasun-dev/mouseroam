// SPDX-License-Identifier: MPL-2.0
import assert from 'node:assert/strict';
import { createHash, webcrypto } from 'node:crypto';
import { test } from 'node:test';
import { makeIdentity } from '../pairing.mjs';
import { meshSecret, signGrant, verifyGrant } from '../mesh-grant.mjs';
import { BasicConstraintsExtension, SubjectAlternativeNameExtension, X509CertificateGenerator } from '@peculiar/x509';

const hour = 60 * 60 * 1000;
const id = index => index === 0 ? 'first' : index.toString(16).padStart(32, '0');
const member = (identity, index) => ({ id: id(index), cert: identity.cert, ip: '127.0.0.1' });
const administrator = await makeIdentity();
const identities = await Promise.all(Array.from({ length: 8 }, makeIdentity));
const members = identities.slice(0, 7).map(member);
const issued = Date.now();
const config = { epoch: 21, issued, free: true, members };
const pinned = { cert: administrator.cert.replaceAll('\n', '\r\n'), groupMember: true };
const envelope = signGrant(administrator, config);

test('one administrator and seven members can verify the same snapshot after JSON serialization', () => {
  const grant = JSON.parse(JSON.stringify(envelope));
  const reorder = object => Object.fromEntries(Object.entries(object).reverse());
  grant.body.members = grant.body.members.map(reorder);
  grant.body = reorder(grant.body);
  const body = verifyGrant(pinned, grant, { minEpoch: 21, minIssued: issued, now: issued });
  assert.deepEqual(body, envelope.body);
  assert.equal(body.expires, issued + 24 * hour);
  assert.equal(body.members.length, 7);
  assert.equal(JSON.stringify(grant).includes('PRIVATE KEY'), false);
  grant.body.members[0].id = 'hub';
  assert.equal(body.members[0].id, 'first', 'verification must detach the snapshot from the incoming object');
  const empty = signGrant(administrator, { ...config, epoch: 22, members: [], free: false });
  assert.deepEqual(verifyGrant(pinned, empty).members, []);
  assert.equal(verifyGrant(pinned, empty).free, false);
});

test('rejects rollback, forged future time, expired snapshots, different authorities and tampering', () => {
  for (const constraints of [{ minEpoch: 22 }, { minIssued: issued + 1 }, { now: issued - 1 },
    { now: issued + 24 * hour }, { minIssued: Number.NaN }, { minEpoch: -1 }, { now: Infinity }]) {
    assert.equal(verifyGrant(pinned, envelope, constraints), null);
  }
  assert.ok(verifyGrant(pinned, envelope, { now: issued + 24 * hour - 1 }));
  assert.equal(verifyGrant(identities[7], envelope), null);
  for (const mutate of [
    g => { g.body.v++; }, g => { g.body.epoch++; }, g => { g.body.issued--; g.body.expires--; },
    g => { g.body.expires++; }, g => { g.body.authority = 'a'.repeat(64); },
    g => { g.body.free = false; }, g => { g.body.members.pop(); }, g => { g.body.members.reverse(); },
    g => { g.body.members[0].cert = identities[7].cert; }, g => { g.body.members[0].ip = '192.168.0.1'; },
    g => { g.body.members[0].id = id(8); }, g => { g.body.members[0].admin = true; },
    g => { g.signature = (g.signature[0] === 'a' ? 'b' : 'a') + g.signature.slice(1); },
    g => { g.signature += '='; }, g => { g.body.unknown = true; }, g => { g.body = null; },
  ]) {
    const modified = structuredClone(envelope);
    mutate(modified);
    assert.equal(verifyGrant(pinned, modified), null);
  }
  for (const malformed of [null, false, 1, {}, [], 'grant']) assert.equal(verifyGrant(pinned, malformed), null);
});

test('only the administrator may sign, and only valid, unique ordinary members can be authorized', () => {
  assert.throws(() => signGrant(pinned, config));
  assert.throws(() => signGrant({ ...administrator, groupMember: true }, config));
  assert.throws(() => signGrant({ cert: administrator.cert, key: identities[0].key }, config));
  for (const options of [{ epoch: 0 }, { issued: issued + hour }, { epoch: 1.5 }, { free: 'yes' }, { members: {} }]) {
    assert.throws(() => signGrant(administrator, { ...config, ...options }));
  }
  for (const selection of [
    identities.map(member), [members[0], member(identities[1], 0)], [members[0], member(identities[0], 2)],
    [member(administrator, 0)], [{ ...members[1], id: 'hub' }], [{ ...members[0], id: 'g'.repeat(32) }],
    [{ ...members[1], ip: 'example.org' }], [{ ...members[1], ip: '8.8.8.8' }],
    [{ ...members[1], cert: members[1].cert + members[2].cert }], [{ ...members[1], key: 'not public' }],
  ]) assert.throws(() => signGrant(administrator, { ...config, members: selection }));
});

test('requires unexpired, self-signed P-256 peer certificates with separate keys and SHA-256', async () => {
  const keyPair = await webcrypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  async function generate({ keys = keyPair, hash = 'SHA-256', expires = issued + hour, ca = false } = {}) {
    const cert = await X509CertificateGenerator.createSelfSigned({
      keys, name: 'CN=cross-screen-prototype', signingAlgorithm: { name: 'ECDSA', hash },
      notBefore: new Date(issued - hour), notAfter: new Date(expires),
      extensions: [new BasicConstraintsExtension(ca, undefined, true),
        new SubjectAlternativeNameExtension([{ type: 'dns', value: 'cross-screen-prototype' }])],
    });
    return { cert: cert.toString('pem') };
  }
  const wrongCurve = await webcrypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-384' }, true, ['sign', 'verify']);
  for (const change of [{ hash: 'SHA-384' }, { ca: true }, { keys: wrongCurve }, { expires: issued - 120000 }]) {
    const record = member(await generate(change), 1);
    assert.throws(() => signGrant(administrator, { ...config, members: [record] }));
    assert.throws(() => meshSecret(identities[0], 'first', record, administrator.cert, 21));
  }
  const one = member(await generate(), 1);
  const two = member(await generate({ expires: issued + 2 * hour }), 2);
  assert.throws(() => signGrant(administrator, { ...config, members: [one, two] }));
  const grant = signGrant(administrator, { ...config, members: [one] });
  assert.equal(verifyGrant(pinned, grant, { now: issued + 2 * hour }), null);
});

test('both endpoints derive the same isolated secret for each authorized pair without exposing it', () => {
  const digests = new Set();
  const digest = secret => createHash('sha256').update(secret).digest('hex');
  const derive = (a, b) => meshSecret(identities[a], id(a), members[b], administrator.cert, config.epoch);
  for (let a = 0; a < members.length; a++) {
    for (let b = a + 1; b < members.length; b++) {
      const secret = derive(a, b);
      assert.ok(/^[a-f0-9]{64}$/.test(secret));
      assert.ok(secret === derive(b, a));
      digests.add(digest(secret));
    }
  }
  assert.equal(digests.size, 21);
  const original = derive(0, 1);
  const different = (self, other, authority, epoch) => meshSecret(identities[0], self, other, authority, epoch);
  assert.ok(original !== different(id(0), members[1], administrator.cert, 22));
  assert.ok(original !== different(id(0), members[1], identities[7].cert, 21));
  assert.ok(original !== different(id(3), members[1], administrator.cert, 21));
  assert.ok(original === different(id(0), { ...members[1], ip: '10.0.0.1' }, pinned.cert, 21));
  for (const self of ['hub', 'unknown', id(1)]) assert.throws(() => different(self, members[1], administrator.cert, 21));
  assert.throws(() => different(id(0), member(identities[0], 1), administrator.cert, 21));
  assert.throws(() => different(id(0), members[1], identities[1].cert, 21));
  assert.throws(() => different(id(0), members[1], administrator.cert, 0));
  assert.throws(() => meshSecret({ cert: identities[0].cert, key: identities[2].key }, id(0), members[1], administrator.cert, 21));
});
