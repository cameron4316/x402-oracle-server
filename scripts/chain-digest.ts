// Produce a signed digest of the observation chain's head (chain-digest.ts). Run daily (cron) so the
// digests pin the whole history as it grows.
//
//   SIGNING_KEY_PATH=/etc/hosannaith/signing-2026-11.pem \
//     node_modules/.bin/tsx scripts/chain-digest.ts [--log data/observations.jsonl] \
//     [--dir data/chain-digests] [--date YYYY-MM-DD] [--out <file>]
//
// It streams the log, signs { head, chained, breaks_before_head, ... } with the oracle key, and
// writes <dir>/<date>.json and <dir>/latest.json (and --out, if given). The API serves the directory
// at /chain/latest.json and /chain/<date>.json.
//
// It signs even when the chain has a break — the store writes one unchained line if a write cannot be
// chained, and the append-only log can never undo it, so refusing on any break would stop digests for
// good. The signed break count lets a later check confirm no NEW break appeared in the covered
// history instead. It still refuses only when there is no chained head to sign at all.
import { config as loadEnv } from 'dotenv';
loadEnv();
import { createReadStream, mkdirSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { join } from 'node:path';
import { loadSigner } from '../src/attest/keyset.js';
import { attest } from '../src/attest/sign.js';
import { ChainVerifier } from '../src/checks/reliability/chain.js';
import { breaksFingerprint, buildChainDigestBody, ChainPrefixHasher, CoveredNoiseCounter, lineSha256, parseLogLine } from '../src/checks/reliability/chain-digest.js';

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
const prefix = new ChainPrefixHasher();
const noise = new CoveredNoiseCounter();
let coversUpTo: string | null = null;
const lineAt = new Map<number, string>(); // raw line of each record that caused a break, by index
let fed = 0;
let capturedBreaks = 0;
for await (const line of createInterface({ input: createReadStream(logPath, 'utf8'), crlfDelay: Infinity })) {
  const blank = !line.trim();
  const { record, isChained, isNonJson } = parseLogLine(line);
  // Commit to every raw line before the first chained record, so the unchained prefix is pinned too.
  prefix.observe(line, isChained);
  // Count non-JSON lines inside the covered range (signer: no head, so it counts to the last chained).
  // A valid-but-falsy JSON line (0, false, "", null) carries no observation, so parseLogLine marks it
  // non-JSON: it is counted here and skipped below, never left uncovered.
  if (!blank) noise.observe(isChained, isNonJson);
  if (!record) continue;
  verifier.push(record);
  // Any break(s) this record just produced are at index `fed`; remember its raw line to fingerprint.
  while (capturedBreaks < verifier.breakCount) {
    lineAt.set(fed, line);
    capturedBreaks++;
  }
  if (record.chain && typeof record.at === 'string') coversUpTo = record.at;
  fed++;
}

const v = verifier.result();
if (v.chained === 0 || !v.head) {
  console.error(`chain-digest: no chained observations in ${logPath}; nothing to sign yet.`);
  process.exit(1);
}
if (!v.ok) {
  // Sign anyway, recording the breaks (count and fingerprint). A break is a permanent fact of an
  // append-only log; the digest's job is to let a later check tell whether anything NEW changed.
  console.error(`chain-digest: note — the chain has ${v.breaks.length} break(s) (first at record ${v.breakAt}: ${v.reason}); signing the head with the full break fingerprint.`);
}

const breakEntries = v.breaks.map((b) => ({ after_seq: b.afterSeq, kind: b.kind, line_sha256: lineSha256(lineAt.get(b.at) ?? '') }));
const body = buildChainDigestBody({
  head: v.head,
  chained: v.chained,
  firstSeq: v.firstSeq,
  coversUpTo,
  prefix: prefix.result(),
  breaks: v.breaks.length,
  breaksSha256: breaksFingerprint(breakEntries),
  noise: noise.result(),
});
const digest = attest(signer, body);
const json = JSON.stringify(digest, null, 2);

mkdirSync(dir, { recursive: true });
const dated = join(dir, `${date}.json`);
// A day's digest is immutable: once written it is never overwritten (that is the point of pinning
// the head at a moment in time). wx fails if the file already exists.
try {
  writeFileSync(dated, json, { flag: 'wx' });
} catch (err) {
  if ((err as NodeJS.ErrnoException).code === 'EEXIST') {
    console.error(`chain-digest: ${dated} already exists; a day's digest is immutable and is not overwritten. Nothing to do.`);
    process.exit(0);
  }
  throw err;
}
writeFileSync(join(dir, 'latest.json'), json);
if (outPath) writeFileSync(outPath, json);

console.log(`Signed digest for ${date}: head seq ${v.head.seq}, hash ${v.head.hash} (${v.chained} links, ${v.breaks.length} break(s)), key ${signer.kid}.`);
console.log(`Wrote ${dated} and ${join(dir, 'latest.json')}${outPath ? ` and ${outPath}` : ''}.`);
