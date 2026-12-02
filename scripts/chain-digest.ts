// Produce a signed digest of the observation chain's head (chain-digest.ts). Run daily (cron) so the
// digests pin the whole history as it grows.
//
//   SIGNING_KEY_PATH=/etc/hosannaith/signing-2026-11.pem \
//     node_modules/.bin/tsx scripts/chain-digest.ts [--log data/observations.jsonl] \
//     [--dir data/chain-digests] [--date YYYY-MM-DD] [--out <file>]
//
// It streams the log, refuses to sign unless the chain is intact, signs { head, chained, ... } with
// the oracle key, and writes <dir>/<date>.json and <dir>/latest.json (and --out, if given). The API
// serves the directory at /chain/latest.json and /chain/<date>.json.
import { config as loadEnv } from 'dotenv';
loadEnv();
import { createReadStream, mkdirSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { join } from 'node:path';
import { loadSigner } from '../src/attest/keyset.js';
import { attest } from '../src/attest/sign.js';
import { ChainVerifier } from '../src/checks/reliability/chain.js';
import { buildChainDigestBody } from '../src/checks/reliability/chain-digest.js';
import type { Observation } from '../src/checks/reliability/store.js';

function arg(name: string, fallback: string): string {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}
const logPath = arg('log', './data/observations.jsonl');
const dir = arg('dir', './data/chain-digests');
const date = arg('date', new Date().toISOString().slice(0, 10));
const outPath = process.argv.indexOf('--out') >= 0 ? arg('out', '') : null;

const signer = loadSigner();
if (!signer) {
  console.error('chain-digest: SIGNING_KEY_PATH is not set (or its key is not published active), so the digest cannot be signed.');
  process.exit(1);
}

const verifier = new ChainVerifier();
let coversUpTo: string | null = null;
for await (const line of createInterface({ input: createReadStream(logPath, 'utf8'), crlfDelay: Infinity })) {
  if (!line.trim()) continue;
  let record: Observation;
  try {
    record = JSON.parse(line) as Observation;
  } catch {
    continue;
  }
  verifier.push(record);
  if (record.chain && typeof record.at === 'string') coversUpTo = record.at;
}

const v = verifier.result();
if (v.chained === 0) {
  console.error(`chain-digest: no chained observations in ${logPath}; nothing to sign yet.`);
  process.exit(1);
}
if (!v.ok || !v.head) {
  console.error(`chain-digest: the chain is broken at record ${v.breakAt} (${v.reason}); refusing to sign a broken chain.`);
  process.exit(1);
}

const body = buildChainDigestBody({ head: v.head, chained: v.chained, firstSeq: v.firstSeq, coversUpTo });
const digest = attest(signer, body);
const json = JSON.stringify(digest, null, 2);

mkdirSync(dir, { recursive: true });
const dated = join(dir, `${date}.json`);
writeFileSync(dated, json);
writeFileSync(join(dir, 'latest.json'), json);
if (outPath) writeFileSync(outPath, json);

console.log(`Signed digest for ${date}: head seq ${v.head.seq}, hash ${v.head.hash} (${v.chained} links), key ${signer.kid}.`);
console.log(`Wrote ${dated} and ${join(dir, 'latest.json')}${outPath ? ` and ${outPath}` : ''}.`);
