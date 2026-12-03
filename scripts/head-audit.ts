// Read-only sweep: does any monitored x402 endpoint serve its paid GET route to an unpaid HEAD?
// (The bug fixed in Hosannaith itself, PR #53 — likely present in other sellers on the same stacks.)
//
//   node_modules/.bin/tsx scripts/head-audit.ts [--targets data/targets.json] [--out data/head-audit.json] [--all]
//
// For each target: one unpaid GET; if it answers 402, one unpaid HEAD to the same URL. Nothing else.
// It writes no observations and enrolls nothing. Both requests go through the same pinned-address
// safety as the monitor (private/own addresses refused). By default it prints only flagged targets
// (served-unpaid) and the summary; --all prints every target. The full JSON is always written to
// data/head-audit.json (git-ignored); --out <path> changes where.
//
// A "served-unpaid" flag is a question for the operator, not proof of loss: a HEAD has no body, so
// whether anything is actually served depends on the operator's handler (see head-audit.ts). Treat
// the result as the basis for a private, careful note — never a public accusation.
import { readFileSync, writeFileSync } from 'node:fs';
import { probeMethod } from '../src/checks/reliability/monitor.js';
import { checkTarget } from '../src/checks/reliability/target-url.js';
import { classifyHeadAudit, summarizeHeadAudit, type HeadAuditResult } from '../src/checks/reliability/head-audit.js';

function arg(name: string, fallback: string): string {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}
const targetsPath = arg('targets', './data/targets.json');
const outPath = arg('out', './data/head-audit.json');
const showAll = process.argv.includes('--all');

const targets = JSON.parse(readFileSync(targetsPath, 'utf8')) as string[];
const results: HeadAuditResult[] = [];

for (const target of targets) {
  if (!checkTarget(target).ok) continue; // never probe a target the rules refuse
  const get = await probeMethod(target, 'GET');
  const head = get.reachable && get.httpStatus === 402 ? await probeMethod(target, 'HEAD') : null;
  const result = classifyHeadAudit(target, get, head);
  results.push(result);
  if (showAll || result.verdict === 'served-unpaid') {
    const g = result.getStatus ?? get.error ?? 'down';
    const h = result.headStatus ?? (head ? head.error ?? 'down' : '-');
    const mark = result.verdict === 'served-unpaid' ? 'FLAG ' : '     ';
    // On a flag, show the HEAD's content-type/length: they are what tells the operator whether a
    // body would have been served (a HEAD has none of its own).
    const body =
      result.verdict === 'served-unpaid'
        ? ` [type=${result.headContentType ?? '-'} len=${result.headContentLength ?? '-'}]`
        : '';
    console.log(`${mark}${result.verdict.padEnd(15)} GET=${String(g).padEnd(5)} HEAD=${String(h).padEnd(5)} ${target}${body}`);
  }
}

const flagged = results.filter((r) => r.verdict === 'served-unpaid');
console.log(`\n${results.length} targets: ${summarizeHeadAudit(results)}.`);
if (flagged.length > 0) {
  console.log(`\n${flagged.length} endpoint(s) answered a HEAD without asking for payment. Tell each operator privately before anything public.`);
}
writeFileSync(outPath, JSON.stringify({ at: new Date().toISOString(), summary: summarizeHeadAudit(results), results }, null, 2));
console.log(`Full result written to ${outPath}.`);
