// Walk the observation log and check the tamper-evident chain (chain.ts). Read-only; streams the
// log line by line, so it is safe on a large file.
//
//   node_modules/.bin/tsx scripts/verify-chain.ts [--log data/observations.jsonl] [--head] [--digest <file>]
//
// Prints whether the chain is intact, how many links were checked, the first and last seq, and the
// head hash. If the chain is broken it prints EVERY break it found (where and why), not just the
// first. Exit 0 if intact (or no chain yet), 1 if broken, 2 if the log cannot be read.
//
// --head prints just the verified head as `seq <n> hash <h>` (for seeding or comparing a signed
// chain digest). It exits 0 only when the chain is intact and has a head; otherwise it says so on
// stderr and exits 1, so a digest is never made from a broken or empty chain.
//
// With --digest <file> (a signed chain-digest.json), it also verifies the digest's signature against
// the published keys and confirms the chain still has the digest's committed { seq, hash } — i.e. the
// history up to that seq was not rewritten after the digest was signed. Exit 1 if that check fails.
import { createReadStream, readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import type { Observation } from '../src/checks/reliability/store.js';
import { ChainVerifier } from '../src/checks/reliability/chain.js';
import { breaksFingerprint, ChainPrefixHasher, CoveredNoiseCounter, digestBreaks, digestHead, digestNoise, lineSha256, matchDigestBreaks, matchDigestHead, matchDigestNoise, matchDigestPrefix } from '../src/checks/reliability/chain-digest.js';
import { loadKeyHistory, publishedKeySet } from '../src/attest/keyset.js';
import { verifyAttestation } from '../src/attest/verify.js';

function arg(name: string, fallback: string): string {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}
const logPath = arg('log', './data/observations.jsonl');
const headOnly = process.argv.includes('--head');
const digestPath = process.argv.indexOf('--digest') >= 0 ? arg('digest', '') : null;

let digest: unknown = null;
let digestSeq: number | null = null;
if (digestPath) {
  try {
    digest = JSON.parse(readFileSync(digestPath, 'utf8'));
  } catch (err) {
    console.error(`cannot read digest ${digestPath}: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(2);
  }
  const head = digestHead(digest);
  if (!head) {
    console.error(`${digestPath} is not a chain digest.`);
    process.exit(1);
  }
  digestSeq = head.seq;
}

let stream;
try {
  stream = createReadStream(logPath, 'utf8');
} catch (err) {
  console.error(`cannot read ${logPath}: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(2);
}
stream.on('error', (err) => {
  console.error(`cannot read ${logPath}: ${err.message}`);
  process.exit(2);
});

const verifier = new ChainVerifier();
const prefix = new ChainPrefixHasher();
const noise = new CoveredNoiseCounter();
let lines = 0;
let malformed = 0;
let hashAtDigestSeq: string | undefined;
let digestRecordIndex: number | null = null; // the verifier index of the record at the digest's seq
let fed = 0; // records fed to the verifier; equals the index it assigns each break
const lineAt = new Map<number, string>(); // raw line of each record that caused a break, by index
let capturedBreaks = 0;
for await (const line of createInterface({ input: stream, crlfDelay: Infinity })) {
  const blank = !line.trim();
  let record: Observation | null = null;
  if (!blank) {
    lines++;
    try {
      record = JSON.parse(line) as Observation;
    } catch {
      malformed++;
      record = null; // a malformed JSON line is not a chain record; the verifier is not fed it
    }
  }
  // Recompute the prefix commitment the same way the signer did.
  prefix.observe(line, !!record?.chain);
  // Count non-JSON lines in the covered range, stopping at the digest's head record (same as signer).
  if (!blank) noise.observe(!!record?.chain, record === null, digestSeq !== null && !!record?.chain && record.chain!.seq === digestSeq);
  if (!record) continue;
  verifier.push(record);
  while (capturedBreaks < verifier.breakCount) {
    lineAt.set(fed, line); // the break(s) just produced are at index `fed`; keep its raw line
    capturedBreaks++;
  }
  if (digestSeq !== null && record.chain && record.chain.seq === digestSeq) {
    hashAtDigestSeq = record.chain.hash;
    digestRecordIndex = fed;
  }
  fed++;
}

const v = verifier.result();

if (headOnly) {
  // Machine-friendly: a single head line only when the chain is intact and non-empty.
  if (v.ok && v.head) {
    console.log(`seq ${v.head.seq} hash ${v.head.hash}`);
    process.exit(0);
  }
  console.error(v.chained === 0 ? 'no chained observations yet' : `chain broken (${v.breaks.length} break(s)); refusing to report a head`);
  process.exit(1);
}

if (malformed > 0) console.warn(`note: ${malformed} line(s) were not valid JSON and were skipped.`);
if (v.chained === 0 && !digest) {
  console.log(`No chained observations in ${logPath} (${lines} line(s)). The chain begins once the monitor runs with chaining on.`);
  process.exit(0);
}

// Report the chain's own integrity either way. A break no longer stops a digest from being checked:
// a digest committed to a head before a break, or to a chain that already had breaks when it was
// signed, is still verifiable below.
if (v.ok) {
  console.log(`Chain intact: ${v.chained} link(s), seq ${v.firstSeq}..${v.head ? v.head.seq : '-'}.`);
  if (v.head) console.log(`Head: seq ${v.head.seq}, hash ${v.head.hash}`);
} else {
  console.error(`Chain BROKEN: ${v.breaks.length} break(s), ${v.chained} link(s) verified across the intact segments.`);
  for (const b of v.breaks) console.error(`  record ${b.at} (after seq ${b.afterSeq ?? 'none'}): ${b.reason}`);
  console.error(`Last verified link: ${v.head ? `seq ${v.head.seq}, hash ${v.head.hash}` : 'none'}.`);
}

if (digest) {
  const sig = verifyAttestation(digest, publishedKeySet(loadKeyHistory()));
  if (!sig.ok) {
    console.error(`Digest signature NOT valid: ${sig.reason}.`);
    process.exit(1);
  }
  const match = matchDigestHead(digest, hashAtDigestSeq);
  if (match !== 'matches') {
    const why =
      match === 'absent'
        ? `the chain does not reach seq ${digestSeq} (it is shorter than the digest claims)`
        : match === 'rewritten'
          ? `seq ${digestSeq} now has a DIFFERENT hash than the digest signed — the history was changed after signing`
          : 'the digest is malformed';
    console.error(`Digest does NOT match the chain: ${why}.`);
    process.exit(1);
  }
  // The chained head matches; also confirm the unchained prefix before the chain is unchanged.
  const prefixMatch = matchDigestPrefix(digest, prefix.result());
  if (prefixMatch === 'altered') {
    console.error(`Digest head matches, but the unchained lines BEFORE the chain were altered since signing (the digest committed to ${(digest as { prefix?: { lines?: number } }).prefix?.lines} prefix line(s)).`);
    process.exit(1);
  }
  // And confirm the breaks in the history up to the digest's head are the exact ones signed — same
  // count AND same fingerprint (each break's after_seq, kind, and the SHA-256 of its record's raw
  // line). This catches a break added, removed, or swapped for another, and an edit to an uncovered
  // line (e.g. the unchained line) that signing the count alone would miss.
  const cut = digestRecordIndex ?? -1;
  const coveredBreaks = v.breaks.filter((b) => b.at <= cut);
  const breakEntries = coveredBreaks.map((b) => ({ after_seq: b.afterSeq, kind: b.kind, line_sha256: lineSha256(lineAt.get(b.at) ?? '') }));
  const breaksMatch = matchDigestBreaks(digest, coveredBreaks.length, breaksFingerprint(breakEntries));
  if (breaksMatch === 'changed') {
    console.error(
      `Digest head matches, but the breaks in the history up to it differ from the ${digestBreaks(digest)} signed (now ${coveredBreaks.length}, or the same count over different records) — part of the covered history was altered since signing.`,
    );
    process.exit(1);
  }
  // And confirm the count of non-JSON lines in the covered range is unchanged — catching garbage
  // inserted into or removed from the covered history. 'absent' means an older digest without the
  // field; it is not failed, just noted.
  const noiseMatch = matchDigestNoise(digest, noise.result());
  if (noiseMatch === 'changed') {
    console.error(`Digest head matches, but the covered history now has ${noise.result()} non-JSON line(s), not the ${digestNoise(digest)} signed — lines were inserted or removed since signing.`);
    process.exit(1);
  }
  const prefixNote = prefixMatch === 'malformed' ? ' (no prefix commitment)' : '';
  const breakNote = breaksMatch === 'malformed' ? ' (no break fingerprint)' : coveredBreaks.length > 0 ? `, past ${coveredBreaks.length} break(s) that were there when it was signed` : '';
  const noiseNote = noiseMatch === 'absent' ? ' (no non-JSON-line count)' : '';
  console.log(`Digest confirmed: signed by ${sig.kid}; seq ${digestSeq} still has the digest's hash, the pre-chain prefix is unchanged${prefixNote}${breakNote}${noiseNote}. The history up to there was not rewritten after signing.`);
  process.exit(0);
}
process.exit(v.ok ? 0 : 1);
