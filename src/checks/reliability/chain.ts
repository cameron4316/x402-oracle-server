// Tamper-evidence for the observation history.
//
// The observation log cannot be backfilled: it is the record a reliability score rests on. Chaining
// makes that record tamper-evident. Each observation written while chaining is on carries a link:
//
//   chain = { seq, prev, hash }
//   hash  = SHA-256( prev + "\n" + seq + "\n" + JCS(the observation without its chain field) )
//   prev  = the previous link's hash   (the first link's prev is a fixed genesis tag)
//
// Because each hash folds in the previous hash and the observation's own canonical bytes, changing
// any past observation, reordering two, or dropping one changes that link's hash and therefore every
// later link's hash. A digest that signs a link's { seq, hash } at a point in time (chain-digest,
// a later change) then fixes the whole history up to that point: anyone can later walk the log and
// confirm the same seq still has the same hash.
//
// This proves the history was not rewritten AFTER it was recorded. It does not prove a single server
// recorded the truth at the time; a second probe location and an on-chain anchor (both planned)
// strengthen that. The verifier is honest about a break: it reports where and why.
import { createHash } from 'node:crypto';
import { canonicalize } from '../../attest/jcs.js';
import type { Observation } from './store.js';

export const CHAIN_VERSION = 'hosannaith.observation-chain.v1';
const sha256hex = (s: string): string => createHash('sha256').update(s, 'utf8').digest('hex');

/** The first link's `prev`: a fixed domain tag, so a chain cannot be spliced onto another's genesis. */
export const GENESIS_PREV = sha256hex(CHAIN_VERSION);

export interface ChainLink {
  seq: number;
  prev: string;
  hash: string;
}
/** The newest link: the seq and hash to build the next link from. Null means no link yet (genesis). */
export type ChainHead = { seq: number; hash: string } | null;

/** The observation without its chain field: exactly what a link's hash commits to. */
export function chainBody(obs: Observation): Omit<Observation, 'chain'> {
  const { chain: _omit, ...body } = obs;
  return body;
}

export function linkHash(prev: string, seq: number, body: unknown): string {
  return sha256hex(`${prev}\n${seq}\n${canonicalize(body)}`);
}

/** The link for the next observation body, given the current head. */
export function nextLink(head: ChainHead, body: unknown): ChainLink {
  const seq = head ? head.seq + 1 : 0;
  const prev = head ? head.hash : GENESIS_PREV;
  return { seq, prev, hash: linkHash(prev, seq, body) };
}

const isLink = (v: unknown): v is ChainLink =>
  !!v && typeof v === 'object' && typeof (v as ChainLink).seq === 'number' && typeof (v as ChainLink).prev === 'string' && typeof (v as ChainLink).hash === 'string';

export interface ChainVerdict {
  ok: boolean;
  chained: number; // how many chained observations were checked
  firstSeq: number | null;
  head: ChainHead; // the last valid link, or null if none / broken before the first
  breakAt: number | null; // index of the record where the chain first broke, or null
  reason?: string;
}

/**
 * Checks observations one at a time, in log order, so a huge log can be streamed rather than held in
 * memory. Leading records with no chain (written before chaining was enabled) are allowed and
 * skipped. Once a chained record is seen, the chain has begun: from there every record must be
 * chained, its seq must increase by one, its prev must equal the previous link's hash, and its hash
 * must recompute. After the first break, later records are not checked (the verdict names where).
 *
 * `from` continues a chain whose earlier part was already checked (e.g. a tail against a known head).
 * Null (the default) requires the first link to be genesis (seq 0, prev GENESIS_PREV).
 */
export class ChainVerifier {
  private head: ChainHead;
  private started: boolean;
  private index = -1;
  private chained = 0;
  private firstSeq: number | null = null;
  private broken: { at: number; reason: string } | null = null;

  constructor(from: ChainHead = null) {
    this.head = from;
    this.started = from !== null;
  }

  push(record: Observation): void {
    this.index++;
    if (this.broken) return;
    const i = this.index;
    const link = record.chain;
    if (!this.started) {
      if (link === undefined) return; // still in the pre-chain prefix
      this.started = true;
      if (!isLink(link)) return this.fail(i, 'first link is malformed');
      if (link.seq !== 0 || link.prev !== GENESIS_PREV) return this.fail(i, 'chain does not begin at genesis');
      if (linkHash(GENESIS_PREV, 0, chainBody(record)) !== link.hash) return this.fail(i, 'first link hash does not match');
      this.accept(link);
      return;
    }
    if (link === undefined) return this.fail(i, 'an unchained observation appears after the chain began');
    if (!isLink(link)) return this.fail(i, 'malformed link');
    const head = this.head as { seq: number; hash: string };
    if (link.seq !== head.seq + 1) return this.fail(i, `seq ${link.seq}, expected ${head.seq + 1}`);
    if (link.prev !== head.hash) return this.fail(i, 'prev does not match the previous hash');
    if (linkHash(link.prev, link.seq, chainBody(record)) !== link.hash) return this.fail(i, 'hash does not match the observation');
    this.accept(link);
  }

  private accept(link: ChainLink): void {
    this.head = { seq: link.seq, hash: link.hash };
    if (this.firstSeq === null) this.firstSeq = link.seq;
    this.chained++;
  }
  private fail(at: number, reason: string): void {
    this.broken = { at, reason };
  }

  result(): ChainVerdict {
    return this.broken
      ? { ok: false, chained: this.chained, firstSeq: this.firstSeq, head: this.head, breakAt: this.broken.at, reason: this.broken.reason }
      : { ok: true, chained: this.chained, firstSeq: this.firstSeq, head: this.head, breakAt: null };
  }
}

/** Verify a chain held in memory. For a large log, stream through ChainVerifier instead. */
export function verifyChain(records: readonly Observation[], from: ChainHead = null): ChainVerdict {
  const v = new ChainVerifier(from);
  for (const r of records) v.push(r);
  return v.result();
}
