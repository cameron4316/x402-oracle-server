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
import { CHAIN_VERSION, type ChainBreakKind } from './chain.js';
import type { Observation } from './store.js';

const sha256hex = (s: string): string => createHash('sha256').update(s, 'utf8').digest('hex');

export const CHAIN_DIGEST_TYPE = 'hosannaith.observation-chain-digest';

/**
 * One break, in the form the digest commits to. Signing only the NUMBER of breaks can be gamed: an
 * attacker can edit the uncovered unchained line that caused the break, or remove one break and add
 * another, leaving the count the same. So the digest fingerprints each break — where it followed
 * (after_seq), its kind, and the SHA-256 of the raw line of the record at the break — and signs a
 * hash over the ordered list. Any change to the covered breaks changes the fingerprint.
 */
export interface BreakFingerprintEntry {
  after_seq: number | null;
  kind: ChainBreakKind;
  line_sha256: string;
}

/** A stable, domain-separated hash over an ordered list of break fingerprints. */
export function breaksFingerprint(entries: readonly BreakFingerprintEntry[]): string {
  const body = entries.map((e) => `${e.after_seq ?? 'none'}\t${e.kind}\t${e.line_sha256}`).join('\n');
  return sha256hex(`hosannaith.chain-breaks.v1\n${body}`);
}

/** The SHA-256 of a raw log line, as used in a break fingerprint entry. */
export function lineSha256(rawLine: string): string {
  return sha256hex(rawLine);
}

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
  // How many breaks the chain had up to this head when it was signed, and a fingerprint over them
  // (breaksFingerprint). A single unchained line — the store's own fail-safe when a write cannot be
  // chained — is a permanent break the log cannot undo, so refusing to sign on any break would stop
  // digests for good. Signing the breaks (not just their number) lets a later verification confirm
  // that the exact same breaks, over the exact same lines, are still the only ones in the covered
  // history — catching a change that keeps the count but alters which break, or edits the uncovered
  // line behind one.
  breaks_before_head: number;
  breaks_sha256: string;
  // Count of non-JSON lines in the covered range (first chained record .. head). Optional on read for
  // backward-compatibility: a digest signed before this field existed simply isn't checked for it.
  noise_before_head?: number;
}

export function buildChainDigestBody(input: {
  head: { seq: number; hash: string };
  chained: number;
  firstSeq: number | null;
  coversUpTo: string | null;
  prefix: ChainPrefixCommitment;
  breaks: number;
  breaksSha256: string;
  noise: number;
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
    breaks_sha256: input.breaksSha256,
    noise_before_head: input.noise,
  };
}

/**
 * Parse one raw, non-blank log line the way the digest signer and verifier must classify it the same
 * way. `record` is the parsed observation, or null when the line carries none — either it is not valid
 * JSON, or it is valid but FALSY JSON (`0`, `false`, `""`, `null`), which holds no observation. `isNonJson`
 * marks a line that yields no record, so it is counted as noise rather than slipping past both sides:
 * without folding falsy JSON in here, such a line is skipped by the verifier (`if (!record)`) and also
 * missed by a `record === null` noise test, covered by nothing. `isChained` is true only for a parsed
 * chained observation. A TRUTHY non-observation (e.g. `42`) keeps `record` truthy and is still fed to the
 * verifier, where it surfaces as a break — that is intentional and unchanged.
 */
export function parseLogLine(rawLine: string): { record: Observation | null; isChained: boolean; isNonJson: boolean } {
  let parsed: unknown = null;
  try {
    parsed = JSON.parse(rawLine);
  } catch {
    parsed = null;
  }
  const record = (parsed ? parsed : null) as Observation | null;
  return { record, isChained: !!record?.chain, isNonJson: !record };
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

/**
 * Counts non-JSON lines that sit in the COVERED range — between the first chained record and the head
 * — and so are not covered by the chain (the verifier skips them), the break fingerprint (those are
 * valid-JSON records), or the prefix commitment (that is only the lines before the chain). They are
 * harmless (no reader treats a non-JSON line as an observation), but signing their count lets a later
 * check catch garbage inserted into or removed from the covered history.
 *
 * Feed every NON-BLANK line in order (skip blank lines before calling). `isChainedRecord` is true for
 * a line that parses as a chained observation; `isNonJson` is true for a line that does not parse as
 * JSON. `isHead` marks the chained record the digest commits to — counting stops after it, so noise
 * appended later (as the log grows) never changes an earlier digest's count. Non-JSON lines before the
 * first chained record are the prefix's concern and are not counted here.
 */
export class CoveredNoiseCounter {
  private firstChained = false;
  private pending = 0; // noise since the last chained record; flushed only when another chained record follows
  private total = 0;
  private stopped = false;

  observe(isChainedRecord: boolean, isNonJson: boolean, isHead = false): void {
    if (this.stopped) return;
    if (isNonJson) {
      if (this.firstChained) this.pending++; // tentatively in range; counts only if a chained record follows
      return;
    }
    if (isChainedRecord) {
      if (this.firstChained) this.total += this.pending;
      else this.firstChained = true; // noise before the first chained line is prefix, not covered-range noise
      this.pending = 0;
      if (isHead) this.stopped = true; // the digest's head: don't count anything after it
    }
    // a valid-JSON but unchained observation is neither noise nor a flush point
  }

  result(): number {
    return this.total;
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

/** The signed break fingerprint of a well-formed digest, or null if it carries none. */
export function digestBreaksSha256(value: unknown): string | null {
  if (!value || typeof value !== 'object') return null;
  const s = (value as Partial<ChainDigestBody>).breaks_sha256;
  return typeof s === 'string' ? s : null;
}

/**
 * Does the covered history still have exactly the breaks the digest signed? On a chain with a break
 * a digest stays checkable: the verifier rebuilds the fingerprint from the breaks up to the digest's
 * head (their after_seq, kind, and the SHA-256 of each break record's raw line) and compares BOTH the
 * count and the fingerprint. Equal → no break was added, removed, or swapped, and no uncovered line
 * behind one was edited, since signing. Signing the count alone would miss a swap that keeps the
 * count or an edit to the unchained line that caused a break.
 */
export function matchDigestBreaks(digest: unknown, actualBreaksBeforeHead: number, actualFingerprint: string): 'matches' | 'changed' | 'malformed' {
  const signedCount = digestBreaks(digest);
  const signedFingerprint = digestBreaksSha256(digest);
  if (signedCount === null || signedFingerprint === null) return 'malformed';
  return signedCount === actualBreaksBeforeHead && signedFingerprint === actualFingerprint ? 'matches' : 'changed';
}

/** The signed non-JSON-line count of a digest, or null if it carries none. */
export function digestNoise(value: unknown): number | null {
  if (!value || typeof value !== 'object') return null;
  const n = (value as Partial<ChainDigestBody>).noise_before_head;
  return typeof n === 'number' ? n : null;
}

/**
 * Does the count of non-JSON lines in the covered range still match what was signed? 'absent' when the
 * digest predates this field — the verifier does not fail an older digest, it just can't check this.
 */
export function matchDigestNoise(digest: unknown, actualNoise: number): 'matches' | 'changed' | 'absent' {
  const signed = digestNoise(digest);
  if (signed === null) return 'absent';
  return signed === actualNoise ? 'matches' : 'changed';
}
