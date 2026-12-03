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
// later link's hash.
//
// Be precise about what this shows. On its own a chain that checks out is only INTERNALLY consistent:
// whoever can write the log could rewrite it whole and recompute a fresh, equally consistent chain.
// What makes a rewrite detectable is an externally held reference — a signed digest of a link's
// { seq, hash } saved elsewhere at a point in time (chain-digest) — against which anyone can confirm
// the same seq still has the same hash. Even then this only shows the history was not rewritten after
// that digest; it does not prove a single server recorded the truth at the time (a second probe
// location and an on-chain anchor, both planned, strengthen that). The verifier is honest about a
// break: it reports where and why, and keeps going.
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

/**
 * The observation without its chain field, in exactly the JSON form it is persisted and re-read as:
 * a link's hash commits to this. The round-trip through JSON.stringify/parse is deliberate — it
 * collapses any value the log cannot hold (a non-finite number such as Infinity or NaN becomes null,
 * an `undefined` field is dropped) to precisely what JsonlObservationStore writes and the verifier
 * later parses. Without it, the hash could commit to bytes that differ from the stored line, and a
 * chain would read as broken when it is not.
 */
export function chainBody(obs: Observation): Omit<Observation, 'chain'> {
  const { chain: _omit, ...body } = obs;
  return JSON.parse(JSON.stringify(body)) as Omit<Observation, 'chain'>;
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

/** The category of a break, stable enough to sign (unlike the human `reason` text). */
export type ChainBreakKind =
  | 'unchained' // a record with no chain link appeared after the chain began
  | 'hash-mismatch' // a record's body does not match its own hash
  | 'seq-gap' // seq did not increase by one, prev did not match, or the chain did not begin at genesis
  | 'malformed-link'; // the chain field is present but not a well-formed link

/** One place the chain did not hold, by record index (0-based over the records fed to the verifier). */
export interface ChainBreak {
  at: number;
  kind: ChainBreakKind;
  reason: string;
  afterSeq: number | null; // the last verified seq before this break (the head the chain continued from), or null
}

export interface ChainVerdict {
  ok: boolean;
  chained: number; // how many links fully verified (break/resync-anchor records are not counted)
  firstSeq: number | null;
  head: ChainHead; // the last verified link, or null if none
  breaks: ChainBreak[]; // every break found, in log order (empty when ok)
  breakAt: number | null; // breaks[0]?.at ?? null — the first break, for callers that want just one
  reason?: string; // breaks[0]?.reason
}

/**
 * Checks observations one at a time, in log order, so a huge log can be streamed rather than held in
 * memory. Leading records with no chain (written before chaining was enabled) are allowed and
 * skipped. Once a chained record is seen, the chain has begun: from there every record must be
 * chained, its seq must increase by one, its prev must equal the previous link's hash, and its hash
 * must recompute.
 *
 * A break does NOT stop the check. The verifier records where and why, then resyncs — it adopts the
 * offending record's own link as the start of a new segment (or, if that record has no usable link,
 * waits for the next one) and keeps going. So the verdict names EVERY break in the log, and how much
 * verified after each, instead of hiding everything past the first problem. `chained` counts only the
 * links that fully verified; a resync anchor is not one of them.
 *
 * `from` continues a chain whose earlier part was already checked (e.g. a tail against a known head).
 * Null (the default) requires the first link to be genesis (seq 0, prev GENESIS_PREV).
 */
export class ChainVerifier {
  private head: ChainHead;
  private started: boolean;
  private requireGenesis: boolean;
  private index = -1;
  private chained = 0;
  private firstSeq: number | null = null;
  private breaks: ChainBreak[] = [];

  constructor(from: ChainHead = null) {
    this.head = from;
    this.started = from !== null;
    this.requireGenesis = from === null; // only the very first link of a fresh chain must be genesis
  }

  /** How many breaks so far. Lets a streaming caller map each new break to the line it just fed. */
  get breakCount(): number {
    return this.breaks.length;
  }

  push(record: Observation): void {
    this.index++;
    const i = this.index;
    const link = record.chain;
    if (!this.started) {
      if (link === undefined) return; // pre-chain prefix, or waiting to resync after a break
      if (!isLink(link)) return this.breakAt_(i, 'malformed-link', 'malformed link where a chain segment should begin', record);
      if (this.requireGenesis) {
        if (link.seq !== 0 || link.prev !== GENESIS_PREV) return this.breakAt_(i, 'seq-gap', 'chain does not begin at genesis', record);
        // Genesis link's own hash (prev is fixed): this IS its self-consistency check.
        if (linkHash(GENESIS_PREV, 0, chainBody(record)) !== link.hash) return this.breakAt_(i, 'hash-mismatch', 'first link hash does not match', record, true);
        this.requireGenesis = false;
        this.accept(link); // the genuine genesis link, fully verified → counted
        return;
      }
      // A resync restart after an earlier break: adopt this link as a new segment anchor, checking
      // its OWN hash, but do not count it.
      this.resyncTo(i, record, false);
      return;
    }
    if (link === undefined) return this.breakAt_(i, 'unchained', 'an unchained observation appears after the chain began', record);
    if (!isLink(link)) return this.breakAt_(i, 'malformed-link', 'malformed link', record);
    const head = this.head as { seq: number; hash: string };
    if (link.seq !== head.seq + 1) return this.breakAt_(i, 'seq-gap', `seq ${link.seq}, expected ${head.seq + 1}`, record);
    if (link.prev !== head.hash) return this.breakAt_(i, 'seq-gap', 'prev does not match the previous hash', record);
    // prev == head.hash is confirmed here, so this hash check is also the record's self-consistency.
    if (linkHash(link.prev, link.seq, chainBody(record)) !== link.hash) return this.breakAt_(i, 'hash-mismatch', 'hash does not match the observation', record, true);
    this.accept(link);
  }

  private accept(link: ChainLink): void {
    this.head = { seq: link.seq, hash: link.hash };
    this.started = true;
    if (this.firstSeq === null) this.firstSeq = link.seq;
    this.chained++;
  }

  // Record a break, noting the head it was continuing from, then resync so the rest of the log is
  // still checked. `selfHashChecked` is true when the caller already recomputed this record's own
  // hash (the genesis and the prev==head hash checks), so resyncTo does not repeat it.
  private breakAt_(at: number, kind: ChainBreakKind, reason: string, record: Observation, selfHashChecked = false): void {
    this.breaks.push({ at, kind, reason, afterSeq: this.head ? this.head.seq : null });
    this.resyncTo(at, record, selfHashChecked);
  }

  // Adopt `record`'s own link as the head of a new segment after a break. The link's seq/prev are its
  // own (not the broken head's), so unless the caller already did it, recompute its hash from its own
  // prev+seq+body and record a second break if that fails — this is what catches an edit to the very
  // record the chain resumes at. A resync anchor is never counted in `chained`. With no usable link,
  // wait for the next record that has one.
  private resyncTo(at: number, record: Observation, selfHashChecked: boolean): void {
    this.requireGenesis = false;
    const link = record.chain;
    if (!isLink(link)) {
      this.started = false;
      return;
    }
    if (!selfHashChecked && linkHash(link.prev, link.seq, chainBody(record)) !== link.hash) {
      this.breaks.push({ at, kind: 'hash-mismatch', reason: 'the observation the chain resumes at does not match its own hash', afterSeq: this.head ? this.head.seq : null });
    }
    this.head = { seq: link.seq, hash: link.hash };
    this.started = true;
  }

  result(): ChainVerdict {
    const ok = this.breaks.length === 0;
    return {
      ok,
      chained: this.chained,
      firstSeq: this.firstSeq,
      head: this.head,
      breaks: this.breaks,
      breakAt: ok ? null : this.breaks[0].at,
      ...(ok ? {} : { reason: this.breaks[0].reason }),
    };
  }
}

/** Verify a chain held in memory. For a large log, stream through ChainVerifier instead. */
export function verifyChain(records: readonly Observation[], from: ChainHead = null): ChainVerdict {
  const v = new ChainVerifier(from);
  for (const r of records) v.push(r);
  return v.result();
}
