// src/checks/reliability/chain-digest.ts: the signed-digest body, reading a digest's head, matching
// it against the chain, and a full sign-then-verify roundtrip.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { buildChainDigestBody, CHAIN_DIGEST_TYPE, digestHead, matchDigestHead } from '../../src/checks/reliability/chain-digest.js';
import { CHAIN_VERSION } from '../../src/checks/reliability/chain.js';
import { attest, createSigner } from '../../src/attest/sign.js';
import { publicJwk, thumbprint } from '../../src/attest/keys.js';
import { verifyAttestation, type KeySet } from '../../src/attest/verify.js';

test('the digest body carries the head, the version, and the counts', () => {
  const body = buildChainDigestBody({ head: { seq: 1200, hash: 'abc' }, chained: 1201, firstSeq: 0, coversUpTo: '2026-12-02T18:00:00.000Z' });
  assert.equal(body.type, CHAIN_DIGEST_TYPE);
  assert.equal(body.chain_version, CHAIN_VERSION);
  assert.deepEqual(body.head, { seq: 1200, hash: 'abc' });
  assert.equal(body.chained, 1201);
  assert.equal(body.first_seq, 0);
  assert.equal(body.covers_up_to, '2026-12-02T18:00:00.000Z');
});

test('digestHead reads a well-formed digest and rejects anything else', () => {
  assert.deepEqual(digestHead(buildChainDigestBody({ head: { seq: 5, hash: 'h' }, chained: 6, firstSeq: 0, coversUpTo: null })), { seq: 5, hash: 'h' });
  assert.equal(digestHead({ type: 'something-else', head: { seq: 5, hash: 'h' } }), null);
  assert.equal(digestHead({ type: CHAIN_DIGEST_TYPE, head: { seq: 'x', hash: 'h' } }), null);
  assert.equal(digestHead(null), null);
  assert.equal(digestHead('x'), null);
});

test('matchDigestHead compares the committed head with what the chain actually has', () => {
  const digest = buildChainDigestBody({ head: { seq: 10, hash: 'HEADHASH' }, chained: 11, firstSeq: 0, coversUpTo: null });
  assert.equal(matchDigestHead(digest, 'HEADHASH'), 'matches');
  assert.equal(matchDigestHead(digest, 'DIFFERENT'), 'rewritten'); // seq 10 now hashes to something else
  assert.equal(matchDigestHead(digest, undefined), 'absent'); // chain never reached seq 10
  assert.equal(matchDigestHead({ type: 'nope' }, 'HEADHASH'), 'malformed');
});

test('a signed digest verifies against the published key and survives extraction', () => {
  const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const signer = createSigner(privateKey);
  const jwk = publicJwk(privateKey);
  const keySet: KeySet = { keys: [{ ...jwk, kid: thumbprint(jwk), alg: 'ES256', use: 'sig', status: 'active' }], revoked_keys: [] };

  const digest = attest(signer, buildChainDigestBody({ head: { seq: 42, hash: 'deadbeef' }, chained: 43, firstSeq: 0, coversUpTo: '2026-12-02T00:00:00.000Z' }));
  assert.equal(verifyAttestation(digest, keySet).ok, true);

  // Tampering with the committed head breaks the signature.
  const edited = JSON.parse(JSON.stringify(digest));
  edited.head.hash = 'cafebabe';
  assert.equal(verifyAttestation(edited, keySet).ok, false);

  // A digest signed by another key does not verify against this key set.
  const other = createSigner(generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey);
  assert.equal(verifyAttestation(attest(other, buildChainDigestBody({ head: { seq: 1, hash: 'h' }, chained: 2, firstSeq: 0, coversUpTo: null })), keySet).ok, false);
});
