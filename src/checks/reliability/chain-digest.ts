// A signed commitment to the observation chain's head at a moment in time.
//
// The chain (chain.ts) makes the history tamper-evident, but on its own it is checked against itself:
// a holder of the log could in principle rebuild the whole chain from an altered history. A digest
// closes that: it signs { seq, hash } of the chain head with the oracle's key. Anyone who records a
// digest can later walk the log and confirm the same seq still has the same hash — so the history up
// to that seq was not rewritten after the digest was signed. Published daily, the digests pin the
// whole history as it grows.
//
// This module is the pure parts: the body that gets signed, and checking a digest against the chain.
// Signing (scripts/chain-digest.ts) reuses attest(); verifying a signature reuses verifyAttestation.
import { createHash } from 'node:crypto';
import { CHAIN_VERSION } from './chain.js';

export const CHAIN_DIGEST_TYPE = 'hosannaith.observation-chain-digest';

// hono route for a dated digest. The `.json` MUST live inside the `:param{regex}` group: hono does
// not match literal text after the closing brace, so `/chain/:date{...}.json` never matches. The
// whole file name (date plus extension) is one param, and the pattern rules out any other value, so
// it is safe to use as a file name. Shared so the server and its test use the exact same pattern.
export const CHAIN_DATED_ROUTE = '/chain/:file{\\d{4}-\\d{2}-\\d{2}\\.json}';

/**
 * A commitment to the UNCHAINED lines at the head of the log — observations written before chaining
 * was enabled. The chain's hashes do not cover them, so without this an attacker could alter those
 * old lines without breaking the chain or the digest. We count them and hash their lines, so a
 * verifier can confirm the pre-chain history is unchanged too. When chaining was on from the first
 * observation there is no prefix: lines is 0 and sha256 is the hash of the empty input.
 */
export interface ChainPrefixCommitment {
  lines: number;
  sha256: string;
}

export interface ChainDigestBody {
  type: typeof CHAIN_DIGEST_TYPE;
  chain_version: string;
  head: { seq: number; hash: string };
  chained: number; // links checked to reach the head
  first_seq: number | null; // seq of the first chained observation (genesis is 0)
  covers_up_to: string | null; // the `at` of the last chained observation
  prefix: ChainPrefixCommitment; // commitment to the unchained lines before the chain
  // How many breaks the chain had up to this head when it was signed. A single unchained line — the
  // store's own fail-safe when a write cannot be chained — is a permanent break the log cannot undo.
  // Signing the break count lets the digest still be made and still be checked afterwards: a later
  // verification confirms no NEW break appeared in the history up to the head, rather than refusing
  // outright the moment one unavoidable break exists.
  breaks_before_head: number;
}

export function buildChainDigestBody(input: {
  head: { seq: number; hash: string };
  chained: number;
  firstSeq: number | null;
  coversUpTo: string | null;
  prefix: ChainPrefixCommitment;
  breaks: number;
}): ChainDigestBody {
  return {
    type: CHAIN_DIGEST_TYPE,
    chain_version: CHAIN_VERSION,
    head: { seq: input.head.seq, hash: input.head.hash },
    chained: input.chained,
    first_seq: input.firstSeq,
    covers_up_to: input.coversUpTo,
    prefix: { lines: input.prefix.lines, sha256: input.prefix.sha256 },
    breaks_before_head: input.breaks,
  };
}

/**
 * Accumulates the prefix commitment while a log is streamed line by line, in the same way whether
 * signing or verifying. Feed every raw line, in order, with whether that line is a chained record;
 * lines are counted and hashed until the first chained line, which ends the prefix. Using the same
 * line-reader on both sides makes the result deterministic (robust to trailing-newline differences).
 */
export class ChainPrefixHasher {
  private readonly h = createHash('sha256');
  private lines = 0;
  private inPrefix = true;
  private done = false;

  observe(rawLine: string, isChained: boolean): void {
    if (this.done) return;
    if (this.inPrefix && isChained) this.inPrefix = false;
    if (this.inPrefix) {
      this.h.update(rawLine + '\n');
      this.lines++;
    }
  }

  result(): ChainPrefixCommitment {
    this.done = true;
    return { lines: this.lines, sha256: this.h.digest('hex') };
  }
}

/** The prefix commitment of a well-formed digest, or null if it carries none. */
export function digestPrefix(value: unknown): ChainPrefixCommitment | null {
  if (!value || typeof value !== 'object') return null;
  const p = (value as Partial<ChainDigestBody>).prefix;
  if (!p || typeof p.lines !== 'number' || typeof p.sha256 !== 'string') return null;
  return { lines: p.lines, sha256: p.sha256 };
}

/** Does a digest's prefix commitment match the prefix the log actually has now? */
export function matchDigestPrefix(digest: unknown, actual: ChainPrefixCommitment): 'matches' | 'altered' | 'malformed' {
  const p = digestPrefix(digest);
  if (!p) return 'malformed';
  return p.lines === actual.lines && p.sha256 === actual.sha256 ? 'matches' : 'altered';
}

/** The committed head of a well-formed digest, or null if the value is not a chain digest. */
export function digestHead(value: unknown): { seq: number; hash: string } | null {
  if (!value || typeof value !== 'object') return null;
  const d = value as Partial<ChainDigestBody>;
  if (d.type !== CHAIN_DIGEST_TYPE || !d.head || typeof d.head.seq !== 'number' || typeof d.head.hash !== 'string') return null;
  return { seq: d.head.seq, hash: d.head.hash };
}

export type DigestMatch =
  | 'matches' // the chain has the digest's seq with the same hash
  | 'absent' // the chain does not reach the digest's seq (shorter, or that seq was never chained)
  | 'rewritten' // the chain has that seq with a DIFFERENT hash: the history was changed after signing
  | 'malformed'; // not a chain digest

/** Compare a digest's committed head with the hash the chain actually has at that seq. */
export function matchDigestHead(digest: unknown, actualHashAtSeq: string | undefined): DigestMatch {
  const head = digestHead(digest);
  if (!head) return 'malformed';
  if (actualHashAtSeq === undefined) return 'absent';
  return actualHashAtSeq === head.hash ? 'matches' : 'rewritten';
}

/** The signed break count of a well-formed digest, or null if it carries none. */
export function digestBreaks(value: unknown): number | null {
  if (!value || typeof value !== 'object') return null;
  const b = (value as Partial<ChainDigestBody>).breaks_before_head;
  return typeof b === 'number' ? b : null;
}

/**
 * Does the number of breaks in the history up to the digest's head still match what was signed? Even
 * on a chain with a break, a digest stays checkable: if `actualBreaksBeforeHead` (breaks at records up
 * to and including the digest's head) equals the signed count, no NEW break was introduced in that
 * stretch since signing; if it grew, part of the history the digest covers was altered.
 */
export function matchDigestBreaks(digest: unknown, actualBreaksBeforeHead: number): 'matches' | 'changed' | 'malformed' {
  const signed = digestBreaks(digest);
  if (signed === null) return 'malformed';
  return signed === actualBreaksBeforeHead ? 'matches' : 'changed';
}
