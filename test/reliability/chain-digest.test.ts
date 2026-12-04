// src/checks/reliability/chain-digest.ts: the signed-digest body, reading a digest's head, matching
// it against the chain, and a full sign-then-verify roundtrip.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync } from 'node:crypto';
import { breaksFingerprint, buildChainDigestBody, ChainPrefixHasher, CHAIN_DIGEST_TYPE, CoveredNoiseCounter, digestBreaks, digestBreaksSha256, digestHead, digestNoise, digestPrefix, matchDigestBreaks, matchDigestHead, matchDigestNoise, matchDigestPrefix, parseLogLine } from '../../src/checks/reliability/chain-digest.js';
import { CHAIN_VERSION } from '../../src/checks/reliability/chain.js';
import { attest, createSigner } from '../../src/attest/sign.js';
import { publicJwk, thumbprint } from '../../src/attest/keys.js';
import { verifyAttestation, type KeySet } from '../../src/attest/verify.js';

// Prefix commitment over no unchained lines (chaining was on from the first observation).
const EMPTY_PREFIX = { lines: 0, sha256: createHash('sha256').digest('hex') };
// Break fingerprint over no breaks (an intact chain).
const NO_BREAKS = breaksFingerprint([]);

test('the digest body carries the head, the version, the counts, and the prefix commitment', () => {
  const body = buildChainDigestBody({ head: { seq: 1200, hash: 'abc' }, chained: 1201, firstSeq: 0, coversUpTo: '2026-12-02T18:00:00.000Z', prefix: EMPTY_PREFIX, breaks: 0, breaksSha256: NO_BREAKS, noise: 0 });
  assert.equal(body.type, CHAIN_DIGEST_TYPE);
  assert.equal(body.chain_version, CHAIN_VERSION);
  assert.deepEqual(body.head, { seq: 1200, hash: 'abc' });
  assert.equal(body.chained, 1201);
  assert.equal(body.first_seq, 0);
  assert.equal(body.covers_up_to, '2026-12-02T18:00:00.000Z');
  assert.deepEqual(body.prefix, EMPTY_PREFIX);
  assert.equal(body.breaks_before_head, 0);
  assert.equal(body.breaks_sha256, NO_BREAKS);
  assert.equal(body.noise_before_head, 0);
});

test('parseLogLine classifies every non-blank line so none slips past both the verifier and the noise count', () => {
  // A chained observation: a record, chained, not noise.
  const chained = parseLogLine('{"chain":{"seq":0,"hash":"h"},"at":"2026-01-01T00:00:00.000Z"}');
  assert.ok(chained.record);
  assert.equal(chained.isChained, true);
  assert.equal(chained.isNonJson, false);

  // A valid unchained observation: a record, not chained, not noise (fed to the verifier, never scored).
  const unchained = parseLogLine('{"at":"2026-01-01T00:00:00.000Z"}');
  assert.ok(unchained.record);
  assert.equal(unchained.isChained, false);
  assert.equal(unchained.isNonJson, false);

  // Not valid JSON: no record (verifier skips it), counted as noise.
  const garbage = parseLogLine('{not json');
  assert.equal(garbage.record, null);
  assert.equal(garbage.isChained, false);
  assert.equal(garbage.isNonJson, true);

  // The gap this fix closes: valid-but-FALSY JSON carries no observation. Each must be no record (so the
  // verifier skips it) AND non-JSON (so it is counted as noise) — never neither, which left it uncovered.
  for (const falsy of ['0', 'false', '""', 'null']) {
    const r = parseLogLine(falsy);
    assert.equal(r.record, null, `${falsy}: no record`);
    assert.equal(r.isChained, false, `${falsy}: not chained`);
    assert.equal(r.isNonJson, true, `${falsy}: counted as noise`);
  }

  // A TRUTHY non-observation (e.g. 42) stays a record and is fed to the verifier, where it surfaces as a
  // break — intentionally NOT reclassified as noise, so this behaviour is unchanged.
  const number = parseLogLine('42');
  assert.ok(number.record);
  assert.equal(number.isChained, false);
  assert.equal(number.isNonJson, false);
});

test('CoveredNoiseCounter counts only non-JSON lines strictly inside the covered range', () => {
  // prefix noise (before the first chained line) is not counted; noise between chained records is;
  // trailing noise after the last chained record is not (it is never followed by a chained record).
  const c = new CoveredNoiseCounter();
  c.observe(false, true); // prefix noise (no chained record yet) — ignored
  c.observe(true, false); // first chained record
  c.observe(false, true); // in-range noise (pending)
  c.observe(false, true); // in-range noise (pending)
  c.observe(true, false); // next chained record → flush: +2
  c.observe(false, true); // trailing noise (pending, never flushed)
  assert.equal(c.result(), 2);

  // Stops at the head: noise after the head record is not counted.
  const h = new CoveredNoiseCounter();
  h.observe(true, false); // first chained
  h.observe(false, true); // in-range noise
  h.observe(true, false, true); // the head → flush (+1), then stop
  h.observe(false, true); // after the head — ignored
  h.observe(true, false); // after the head — ignored
  assert.equal(h.result(), 1);
});

test('matchDigestNoise compares the count, and is absent for an older digest', () => {
  const digest = buildChainDigestBody({ head: { seq: 9, hash: 'h' }, chained: 9, firstSeq: 0, coversUpTo: null, prefix: EMPTY_PREFIX, breaks: 0, breaksSha256: NO_BREAKS, noise: 2 });
  assert.equal(digestNoise(digest), 2);
  assert.equal(matchDigestNoise(digest, 2), 'matches');
  assert.equal(matchDigestNoise(digest, 3), 'changed'); // a non-JSON line inserted into covered history
  assert.equal(matchDigestNoise(digest, 1), 'changed'); // one removed
  assert.equal(matchDigestNoise({ type: 'old-digest-no-field' }, 0), 'absent'); // predates the field: not failed
});

test('breaksFingerprint changes with after_seq, kind, or the line hash', () => {
  const base = [{ after_seq: 2, kind: 'unchained' as const, line_sha256: 'aaa' }];
  const fp = breaksFingerprint(base);
  assert.equal(breaksFingerprint([{ after_seq: 2, kind: 'unchained', line_sha256: 'aaa' }]), fp, 'same input, same fingerprint');
  assert.notEqual(breaksFingerprint([{ after_seq: 3, kind: 'unchained', line_sha256: 'aaa' }]), fp, 'after_seq changed');
  assert.notEqual(breaksFingerprint([{ after_seq: 2, kind: 'hash-mismatch', line_sha256: 'aaa' }]), fp, 'kind changed');
  assert.notEqual(breaksFingerprint([{ after_seq: 2, kind: 'unchained', line_sha256: 'bbb' }]), fp, 'line hash changed');
  assert.notEqual(breaksFingerprint([]), fp, 'empty vs non-empty');
});

test('matchDigestBreaks compares both the count and the fingerprint', () => {
  // A digest signed over a chain that had 1 break up to its head stays verifiable, but only if the
  // breaks are the SAME ones — same count and same fingerprint.
  const fp = breaksFingerprint([{ after_seq: 4, kind: 'unchained', line_sha256: 'L1' }]);
  const digest = buildChainDigestBody({ head: { seq: 9, hash: 'h' }, chained: 9, firstSeq: 0, coversUpTo: null, prefix: EMPTY_PREFIX, breaks: 1, breaksSha256: fp, noise: 0 });
  assert.equal(digestBreaks(digest), 1);
  assert.equal(digestBreaksSha256(digest), fp);
  assert.equal(matchDigestBreaks(digest, 1, fp), 'matches'); // same break, still the only one
  assert.equal(matchDigestBreaks(digest, 2, breaksFingerprint([])), 'changed'); // a new break appeared
  const swapped = breaksFingerprint([{ after_seq: 4, kind: 'hash-mismatch', line_sha256: 'L2' }]);
  assert.equal(matchDigestBreaks(digest, 1, swapped), 'changed'); // same count, a DIFFERENT break
  assert.equal(matchDigestBreaks({ type: 'nope' }, 0, NO_BREAKS), 'malformed');
});

test('digestHead reads a well-formed digest and rejects anything else', () => {
  assert.deepEqual(digestHead(buildChainDigestBody({ head: { seq: 5, hash: 'h' }, chained: 6, firstSeq: 0, coversUpTo: null, prefix: EMPTY_PREFIX, breaks: 0, breaksSha256: NO_BREAKS, noise: 0 })), { seq: 5, hash: 'h' });
  assert.equal(digestHead({ type: 'something-else', head: { seq: 5, hash: 'h' } }), null);
  assert.equal(digestHead({ type: CHAIN_DIGEST_TYPE, head: { seq: 'x', hash: 'h' } }), null);
  assert.equal(digestHead(null), null);
  assert.equal(digestHead('x'), null);
});

test('matchDigestHead compares the committed head with what the chain actually has', () => {
  const digest = buildChainDigestBody({ head: { seq: 10, hash: 'HEADHASH' }, chained: 11, firstSeq: 0, coversUpTo: null, prefix: EMPTY_PREFIX, breaks: 0, breaksSha256: NO_BREAKS, noise: 0 });
  assert.equal(matchDigestHead(digest, 'HEADHASH'), 'matches');
  assert.equal(matchDigestHead(digest, 'DIFFERENT'), 'rewritten'); // seq 10 now hashes to something else
  assert.equal(matchDigestHead(digest, undefined), 'absent'); // chain never reached seq 10
  assert.equal(matchDigestHead({ type: 'nope' }, 'HEADHASH'), 'malformed');
});

test('ChainPrefixHasher counts and hashes only the lines before the first chained record', () => {
  const h = new ChainPrefixHasher();
  h.observe('{"old":1}', false); // unchained prefix line
  h.observe('{"old":2}', false); // unchained prefix line
  h.observe('{"chain":{"seq":0}}', true); // first chained line: ends the prefix
  h.observe('{"chain":{"seq":1}}', true); // chained: not part of the prefix
  const got = h.result();
  assert.equal(got.lines, 2);
  const expected = createHash('sha256').update('{"old":1}\n').update('{"old":2}\n').digest('hex');
  assert.equal(got.sha256, expected);

  // A log chained from the very first line has an empty prefix.
  const none = new ChainPrefixHasher();
  none.observe('{"chain":{"seq":0}}', true);
  assert.deepEqual(none.result(), EMPTY_PREFIX);
});

test('matchDigestPrefix detects an altered pre-chain prefix', () => {
  const prefix = { lines: 2, sha256: 'PREFIXHASH' };
  const digest = buildChainDigestBody({ head: { seq: 3, hash: 'h' }, chained: 4, firstSeq: 0, coversUpTo: null, prefix, breaks: 0, breaksSha256: NO_BREAKS, noise: 0 });
  assert.deepEqual(digestPrefix(digest), prefix);
  assert.equal(matchDigestPrefix(digest, { lines: 2, sha256: 'PREFIXHASH' }), 'matches');
  assert.equal(matchDigestPrefix(digest, { lines: 2, sha256: 'DIFFERENT' }), 'altered'); // same count, changed bytes
  assert.equal(matchDigestPrefix(digest, { lines: 3, sha256: 'PREFIXHASH' }), 'altered'); // a line was added/removed
  assert.equal(matchDigestPrefix({ type: 'nope' }, { lines: 0, sha256: 'x' }), 'malformed');
});

test('a signed digest verifies against the published key and survives extraction', () => {
  const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const signer = createSigner(privateKey);
  const jwk = publicJwk(privateKey);
  const keySet: KeySet = { keys: [{ ...jwk, kid: thumbprint(jwk), alg: 'ES256', use: 'sig', status: 'active' }], revoked_keys: [] };

  const digest = attest(signer, buildChainDigestBody({ head: { seq: 42, hash: 'deadbeef' }, chained: 43, firstSeq: 0, coversUpTo: '2026-12-02T00:00:00.000Z', prefix: EMPTY_PREFIX, breaks: 0, breaksSha256: NO_BREAKS, noise: 0 }));
  assert.equal(verifyAttestation(digest, keySet).ok, true);

  // Tampering with the committed head breaks the signature.
  const edited = JSON.parse(JSON.stringify(digest));
  edited.head.hash = 'cafebabe';
  assert.equal(verifyAttestation(edited, keySet).ok, false);

  // So does tampering with the prefix commitment — it is part of the signed body.
  const editedPrefix = JSON.parse(JSON.stringify(digest));
  editedPrefix.prefix.lines = 7;
  assert.equal(verifyAttestation(editedPrefix, keySet).ok, false);

  // And the break count and fingerprint are signed too: neither can be changed after the fact.
  const editedBreaks = JSON.parse(JSON.stringify(digest));
  editedBreaks.breaks_before_head = 3;
  assert.equal(verifyAttestation(editedBreaks, keySet).ok, false);
  const editedFp = JSON.parse(JSON.stringify(digest));
  editedFp.breaks_sha256 = 'deadbeef';
  assert.equal(verifyAttestation(editedFp, keySet).ok, false);
  const editedNoise = JSON.parse(JSON.stringify(digest));
  editedNoise.noise_before_head = 9;
  assert.equal(verifyAttestation(editedNoise, keySet).ok, false);

  // A digest signed by another key does not verify against this key set.
  const other = createSigner(generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey);
  assert.equal(verifyAttestation(attest(other, buildChainDigestBody({ head: { seq: 1, hash: 'h' }, chained: 2, firstSeq: 0, coversUpTo: null, prefix: EMPTY_PREFIX, breaks: 0, breaksSha256: NO_BREAKS, noise: 0 })), keySet).ok, false);
});
