// Walk the observation log and check the tamper-evident chain (chain.ts). Read-only; streams the
// log line by line, so it is safe on a large file.
//
//   node_modules/.bin/tsx scripts/verify-chain.ts [--log data/observations.jsonl]
//
// Prints whether the chain is intact, how many links were checked, the first and last seq, and the
// head hash. If the chain is broken it prints where and why. Exit 0 if intact (or no chain yet),
// 1 if broken, 2 if the log cannot be read.
import { createReadStream } from 'node:fs';
import { createInterface } from 'node:readline';
import type { Observation } from '../src/checks/reliability/store.js';
import { ChainVerifier } from '../src/checks/reliability/chain.js';

function arg(name: string, fallback: string): string {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}
const logPath = arg('log', './data/observations.jsonl');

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
if (malformed > 0) console.warn(`note: ${malformed} line(s) were not valid JSON and were skipped.`);
if (v.chained === 0) {
  console.log(`No chained observations in ${logPath} (${lines} line(s)). The chain begins once the monitor runs with chaining on.`);
  process.exit(0);
}
if (v.ok) {
  console.log(`Chain intact: ${v.chained} link(s), seq ${v.firstSeq}..${v.head!.seq}.`);
  console.log(`Head: seq ${v.head!.seq}, hash ${v.head!.hash}`);
  process.exit(0);
}
console.error(`Chain BROKEN at record ${v.breakAt}: ${v.reason}.`);
console.error(`Last good link before the break: ${v.head ? `seq ${v.head.seq}, hash ${v.head.hash}` : 'none'}.`);
process.exit(1);
