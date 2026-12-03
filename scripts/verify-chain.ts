// Walk the observation log and check the tamper-evident chain (chain.ts). Read-only; streams the
// log line by line, so it is safe on a large file.
//
//   node_modules/.bin/tsx scripts/verify-chain.ts [--log data/observations.jsonl] [--head]
//
// Prints whether the chain is intact, how many links were checked, the first and last seq, and the
// head hash. If the chain is broken it prints EVERY break it found (where and why), not just the
// first. Exit 0 if intact (or no chain yet), 1 if broken, 2 if the log cannot be read.
//
// --head prints just the verified head as `seq <n> hash <h>` (for seeding or comparing a signed
// chain digest). It exits 0 only when the chain is intact and has a head; otherwise it says so on
// stderr and exits 1, so a digest is never made from a broken or empty chain.
import { createReadStream } from 'node:fs';
import { createInterface } from 'node:readline';
import type { Observation } from '../src/checks/reliability/store.js';
import { ChainVerifier } from '../src/checks/reliability/chain.js';

function arg(name: string, fallback: string): string {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}
const logPath = arg('log', './data/observations.jsonl');
const headOnly = process.argv.includes('--head');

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
let lines = 0;
let malformed = 0;
for await (const line of createInterface({ input: stream, crlfDelay: Infinity })) {
  if (!line.trim()) continue;
  lines++;
  let record: Observation;
  try {
    record = JSON.parse(line) as Observation;
  } catch {
    malformed++;
    continue; // a malformed JSON line is not a chain record; the verifier is not fed it
  }
  verifier.push(record);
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
if (v.chained === 0 && v.ok) {
  console.log(`No chained observations in ${logPath} (${lines} line(s)). The chain begins once the monitor runs with chaining on.`);
  process.exit(0);
}
if (v.ok) {
  console.log(`Chain intact: ${v.chained} link(s), seq ${v.firstSeq}..${v.head!.seq}.`);
  console.log(`Head: seq ${v.head!.seq}, hash ${v.head!.hash}`);
  process.exit(0);
}
console.error(`Chain BROKEN: ${v.breaks.length} break(s), ${v.chained} link(s) verified across the intact segments.`);
for (const b of v.breaks) console.error(`  record ${b.at} (after seq ${b.afterSeq ?? 'none'}): ${b.reason}`);
console.error(`Last verified link: ${v.head ? `seq ${v.head.seq}, hash ${v.head.hash}` : 'none'}.`);
process.exit(1);
