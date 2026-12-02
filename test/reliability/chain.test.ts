// src/checks/reliability/chain.ts and chain-store.ts: the link math, the verifier's honesty about a
// break, the serialized writer, and head recovery from a log's tail.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readFileSync } from 'node:fs';
import type { Observation, ObservationStore } from '../../src/checks/reliability/store.js';
import { ApiObservationStore, JsonlObservationStore } from '../../src/checks/reliability/store.js';
import { chainBody, GENESIS_PREV, linkHash, nextLink, verifyChain } from '../../src/checks/reliability/chain.js';
import { ChainedObservationStore, healTornTail, latestChainHead } from '../../src/checks/reliability/chain-store.js';

const obs = (i: number, over: Partial<Observation> = {}): Observation => ({
  target: `https://e${i}.example/x402`,
  at: `2026-12-02T12:${String(i % 60).padStart(2, '0')}:00.000Z`,
  reachable: true,
  httpStatus: 402,
  demandedPayment: true,
  latencyMs: 100 + i,
  ...over,
});

/** A chain built the way the writer builds it. */
function chainOf(n: number): Observation[] {
  const out: Observation[] = [];
  let head = null as null | { seq: number; hash: string };
  for (let i = 0; i < n; i++) {
    const body = obs(i);
    const link = nextLink(head, body);
    out.push({ ...body, chain: link });
    head = { seq: link.seq, hash: link.hash };
  }
  return out;
}

// --- the link math and the verifier ---

test('the first link is genesis; each next link folds in the previous hash', () => {
  const a = nextLink(null, obs(0));
  assert.equal(a.seq, 0);
  assert.equal(a.prev, GENESIS_PREV);
  assert.equal(a.hash, linkHash(GENESIS_PREV, 0, obs(0)));
  const b = nextLink({ seq: a.seq, hash: a.hash }, obs(1));
  assert.equal(b.seq, 1);
  assert.equal(b.prev, a.hash);
});

test('a well-formed chain verifies, and the head is the last link', () => {
  const chain = chainOf(25);
  const v = verifyChain(chain);
  assert.equal(v.ok, true);
  assert.equal(v.chained, 25);
  assert.equal(v.firstSeq, 0);
  assert.deepEqual(v.head, { seq: 24, hash: chain[24].chain!.hash });
  assert.equal(v.breakAt, null);
  assert.deepEqual(v.breaks, []);
});

test('a non-finite number in an observation does not falsely break the chain', () => {
  // A broken endpoint can report x402Version as 1e999 (→ Infinity). JSON cannot hold it: the stored
  // line writes null. The hash must commit to that same null, not to Infinity, so the chain verifies.
  const weird = obs(0, { x402Version: Infinity as unknown as number });
  const link = nextLink(null, chainBody(weird));
  const record = JSON.parse(JSON.stringify({ ...weird, chain: link })) as Observation; // as it is stored and re-read
  assert.equal(record.x402Version, null);
  const v = verifyChain([record]);
  assert.equal(v.ok, true, v.reason ?? 'chain should verify');
  assert.equal(v.chained, 1);
});

test('leading unchained observations (written before chaining) are allowed and skipped', () => {
  const chain = [obs(0), obs(1), ...chainOf(5)]; // two old lines, then the chain
  const v = verifyChain(chain);
  assert.equal(v.ok, true);
  assert.equal(v.chained, 5);
  assert.equal(v.head!.seq, 4);
});

test('editing a past observation breaks the chain at that observation', () => {
  const chain = chainOf(10);
  chain[4] = { ...chain[4], latencyMs: 999 }; // same stored link, changed body
  const v = verifyChain(chain);
  assert.equal(v.ok, false);
  assert.equal(v.breakAt, 4);
  assert.match(v.reason!, /hash does not match/);
});

test('reordering, dropping, or unchaining a record is caught', () => {
  const reordered = chainOf(6);
  [reordered[2], reordered[3]] = [reordered[3], reordered[2]];
  assert.equal(verifyChain(reordered).ok, false);

  const dropped = chainOf(6);
  dropped.splice(3, 1); // remove a link
  const d = verifyChain(dropped);
  assert.equal(d.ok, false);
  assert.equal(d.breakAt, 3);

  const unchained = chainOf(6);
  unchained[4] = chainBody(unchained[4]); // strip the link from a record after the chain began
  const u = verifyChain(unchained);
  assert.equal(u.ok, false);
  assert.match(u.reason!, /unchained observation appears after the chain began/);
});

test('a chain that does not begin at genesis is rejected; a tail slice can continue a known head', () => {
  const chain = chainOf(8);
  assert.match(verifyChain(chain.slice(3)).reason ?? '', /does not begin at genesis/);
  // Given the head before index 3, the slice from 3 verifies.
  const head = { seq: chain[2].chain!.seq, hash: chain[2].chain!.hash };
  const v = verifyChain(chain.slice(3), head);
  assert.equal(v.ok, true);
  assert.equal(v.head!.seq, 7);
});

// --- the writer ---

class ArrayStore implements ObservationStore {
  written: Observation[] = [];
  async append(o: Observation): Promise<void> {
    this.written.push(o);
  }
  async readForTarget(): Promise<Observation[]> {
    return [];
  }
}

test('the writer chains every observation, and keeps one strict order under concurrent appends', async () => {
  const inner = new ArrayStore();
  const store = new ChainedObservationStore(inner, join(tmpdir(), 'no-such-' + Date.now()));
  // Fire many without awaiting each: the lock must still produce 0..19 in order.
  await Promise.all(Array.from({ length: 20 }, (_, i) => store.append(obs(i))));
  assert.equal(inner.written.length, 20);
  assert.deepEqual(inner.written.map((o) => o.chain!.seq), Array.from({ length: 20 }, (_, i) => i));
  assert.equal(verifyChain(inner.written).ok, true);
  assert.deepEqual(await store.currentHead(), { seq: 19, hash: inner.written[19].chain!.hash });
});

test('the writer recovers the head from the log tail and continues the chain', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'chain-'));
  const logPath = join(dir, 'observations.jsonl');
  const existing = [obs(0), obs(1), ...chainOf(5)]; // old lines then a 5-link chain
  writeFileSync(logPath, existing.map((o) => JSON.stringify(o)).join('\n') + '\n');

  const inner = new ArrayStore();
  const store = new ChainedObservationStore(inner, logPath);
  await store.append(obs(100));
  await store.append(obs(101));
  // The new links continue from the file's head (seq 4), not from genesis.
  assert.deepEqual(inner.written.map((o) => o.chain!.seq), [5, 6]);
  assert.equal(inner.written[0].chain!.prev, existing[existing.length - 1].chain!.hash);
  // The whole thing, file lines plus the new ones, is one valid chain.
  assert.equal(verifyChain([...existing, ...inner.written]).ok, true);
});

test('latestChainHead reads the last link from the tail, or null when there is none', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'chain-'));
  const chained = join(dir, 'a.jsonl');
  const chain = chainOf(30);
  writeFileSync(chained, chain.map((o) => JSON.stringify(o)).join('\n') + '\n');
  assert.deepEqual(await latestChainHead(chained), { seq: 29, hash: chain[29].chain!.hash });
  assert.deepEqual(await latestChainHead(chained, 2000), { seq: 29, hash: chain[29].chain!.hash }, 'a tail window narrower than the file still finds the last link');

  const plain = join(dir, 'b.jsonl');
  writeFileSync(plain, [obs(0), obs(1)].map((o) => JSON.stringify(o)).join('\n') + '\n');
  assert.equal(await latestChainHead(plain), null, 'no links yet: genesis');
  assert.equal(await latestChainHead(join(dir, 'missing.jsonl')), null);
});

test('an observation is never lost when chaining fails: it is written unchained', async () => {
  // An inner store that rejects the chained write once, then accepts the unchained retry.
  let failedOnce = false;
  const errors: string[] = [];
  const written: Observation[] = [];
  const inner: ObservationStore = {
    async append(o) {
      if (o.chain && !failedOnce) {
        failedOnce = true;
        throw new Error('disk hiccup');
      }
      written.push(o);
    },
    async readForTarget() {
      return [];
    },
  };
  const store = new ChainedObservationStore(inner, join(tmpdir(), 'no-such-' + Date.now()), (m) => errors.push(m));
  await store.append(obs(1));
  assert.equal(written.length, 1);
  assert.equal(written[0].chain, undefined, 'the fallback write carries no link');
  assert.equal(errors.length, 1);
  // The chain continues from genesis on the next write (the failed one advanced nothing).
  await store.append(obs(2));
  assert.equal(written[1].chain!.seq, 0);
});

// --- the verifier reports every break, and keeps checking past each one ---

test('two separate breaks are both reported, and intact segments after them still count', () => {
  const chain = chainOf(12);
  chain[3] = { ...chain[3], latencyMs: 777 }; // break 1: body no longer matches its hash
  chain[8] = { ...chain[8], latencyMs: 888 }; // break 2: a second, independent edit
  const v = verifyChain(chain);
  assert.equal(v.ok, false);
  assert.equal(v.breaks.length, 2);
  assert.deepEqual(v.breaks.map((b) => b.at), [3, 8]);
  assert.equal(v.breakAt, 3); // back-compat: the first
  // Every untouched record after each break still verifies against the resync anchor.
  assert.equal(v.chained, 10); // 12 records, the 2 edited ones are anchors, not counted
  assert.equal(v.head!.seq, 11);
});

// --- a torn final line is healed so the next observation is not glued onto it ---

test('a torn last line (no trailing newline) is healed before the next append', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'chain-'));
  const logPath = join(dir, 'observations.jsonl');
  const existing = chainOf(4);
  // Write 4 good lines, then a torn partial 5th line with NO trailing newline (a crash mid-write).
  const body = existing.map((o) => JSON.stringify(o)).join('\n') + '\n';
  const torn = '{"target":"https://e.example/x402","at":"2026-12-02T12:05:00.00'; // cut off
  writeFileSync(logPath, body + torn);

  await healTornTail(logPath);
  const healed = readFileSync(logPath, 'utf8');
  assert.ok(healed.endsWith('\n'), 'the torn line now ends with a newline');

  // A real append through the store goes on its own clean line, continuing from the recovered head.
  const inner = new JsonlObservationStore(logPath);
  const store = new ChainedObservationStore(inner, logPath);
  await store.append(obs(100));
  const lines = readFileSync(logPath, 'utf8').split('\n').filter((l) => l.trim());
  const last = JSON.parse(lines[lines.length - 1]) as Observation; // the torn bytes did not corrupt it
  assert.equal(last.target, 'https://e100.example/x402');
  assert.equal(last.chain!.seq, 4, 'it continues from the last good head, not genesis');
});

// --- the paid store reads history + one-shot but writes only one-shot ---

test('ApiObservationStore merges both sources on read, and writes only to the one-shot log', async () => {
  const history = new ArrayStore();
  const oneShot = new ArrayStore();
  // Seed the history (as the monitor would) and the one-shot store (an earlier live probe).
  history.written.push(obs(1, { target: 't', at: '2026-12-02T12:01:00.000Z' }));
  oneShot.written.push(obs(2, { target: 't', at: '2026-12-02T12:00:00.000Z' }));
  // Override readForTarget to return this store's own rows (ArrayStore returns [] by default).
  history.readForTarget = async () => history.written;
  oneShot.readForTarget = async () => oneShot.written;

  const api = new ApiObservationStore(history, oneShot);
  const merged = await api.readForTarget('t');
  assert.equal(merged.length, 2);
  assert.deepEqual(merged.map((o) => o.at), ['2026-12-02T12:00:00.000Z', '2026-12-02T12:01:00.000Z'], 'oldest first');

  await api.append(obs(3));
  assert.equal(oneShot.written.length, 2, 'the append landed in the one-shot log');
  assert.equal(history.written.length, 1, 'the chained history log was never written to');
});
