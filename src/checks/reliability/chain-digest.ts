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
import { CHAIN_VERSION } from './chain.js';

export const CHAIN_DIGEST_TYPE = 'hosannaith.observation-chain-digest';

export interface ChainDigestBody {
  type: typeof CHAIN_DIGEST_TYPE;
  chain_version: string;
  head: { seq: number; hash: string };
  chained: number; // links checked to reach the head
  first_seq: number | null; // seq of the first chained observation (genesis is 0)
  covers_up_to: string | null; // the `at` of the last chained observation
}

export function buildChainDigestBody(input: {
  head: { seq: number; hash: string };
  chained: number;
  firstSeq: number | null;
  coversUpTo: string | null;
}): ChainDigestBody {
  return {
    type: CHAIN_DIGEST_TYPE,
    chain_version: CHAIN_VERSION,
    head: { seq: input.head.seq, hash: input.head.hash },
    chained: input.chained,
    first_seq: input.firstSeq,
    covers_up_to: input.coversUpTo,
  };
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
