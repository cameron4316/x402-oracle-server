import { Hono, type Context } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { serve } from '@hono/node-server';
import { paymentMiddleware, x402ResourceServer } from '@x402/hono';
import { HTTPFacilitatorClient } from '@x402/core/server';
import type { ResourceServerExtension } from '@x402/core/types';
import { ExactAvmScheme } from '@x402/avm/exact/server';
import { bazaarResourceServerExtension } from '@x402-avm/extensions';

import { CONFIG } from './config.js';
import { routes } from './routes.config.js';
import { getCheck } from './checks/registry.js';
import { MAX_BATCH_TARGETS, reliabilityBatch } from './checks/reliability/batch.js';
import { checkTarget, describeRefusedTargets, TargetRejectedError } from './checks/reliability/target-url.js';
import { parseWindowHours, WINDOW_HOURS_ALLOWED } from './checks/reliability/window.js';
import { PUBLISHED_SCHEMAS } from './contract/schema.js';
import { buildOpenApi, type PaidRouteLike } from './contract/openapi.js';
import { PROBLEM_CONTENT_TYPE, problem } from './contract/problem.js';
import { loadKeyHistory, loadSigner, publishedKeySet } from './attest/keyset.js';
import { attest, attestBatch } from './attest/sign.js';
import { REPORT_ID_PATTERN } from './attest/report.js';
import { securityTxt } from './security-txt.js';
import { REPORT_PAGE_HEADERS, reportIndexPage, reportPage } from './report-page.js';
import { buildStatus, latestDigestStatus, latestObservationAt, loadIncidents, renderStatusPage, STATUS_PAGE_HEADERS } from './status-page.js';
import { renderTermsPage, termsText, TERMS_PAGE_HEADERS } from './terms-page.js';
import { reliabilityTargetRegistry } from './checks/reliability/index.js';
import { isExactRoute } from './paid-route-guard.js';
import { AuditLog } from './mcp-audit.js';
import { describePaidCall, isPaidArea, type PaidCallRecord } from './paid-call-log.js';
import { pinnedDispatcher } from './checks/reliability/pinned-fetch.js';
import { CHAIN_DATED_ROUTE } from './checks/reliability/chain-digest.js';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

// --- x402 resource server wiring (mirrors the official Algorand tutorial) ---
const facilitatorClient = new HTTPFacilitatorClient({ url: CONFIG.facilitatorUrl });
const server = new x402ResourceServer(facilitatorClient);
// Both Algorand network id forms are offered (spec form first); see the CAIP-2 note in config.ts.
for (const network of CONFIG.caip2Offered) server.register(network, new ExactAvmScheme());
server.registerExtension(bazaarResourceServerExtension as unknown as ResourceServerExtension);

// Signed attestations (docs/attestation.md). Unsigned until SIGNING_KEY_PATH is set; refuses to
// start if it is set but the key is not published as active in attest/jwks-history.json.
const keyHistory = loadKeyHistory();
const signer = loadSigner(process.env.SIGNING_KEY_PATH, keyHistory);
console.log(signer ? `[attest] signing results with key ${signer.kid}` : '[attest] SIGNING_KEY_PATH not set: results are unsigned');

const app = new Hono();

// Our own error bodies are RFC 9457 Problem Details (application/problem+json).
function problemResponse(c: Context, status: 400 | 404 | 405 | 500, detail?: string) {
  return c.body(JSON.stringify(problem(status, detail)), status, { 'Content-Type': PROBLEM_CONTENT_TYPE });
}

// Unhandled errors -> 500 Problem Details. Any error that carries its own response (an
// HTTPException, possibly from another copy of hono inside a dependency) keeps that exact response,
// matching hono's default handler, so this never reshapes anything the payment middleware returns.
app.onError((err, c) => {
  if (err instanceof HTTPException || 'getResponse' in err) {
    const res = (err as HTTPException).getResponse();
    return c.newResponse(res.body, res);
  }
  console.error('[hosannaith] unhandled error:', err);
  return problemResponse(c, 500);
});
app.notFound((c) => problemResponse(c, 404, `No route for ${c.req.method} ${c.req.path}`));

// First of all, around everything else: record every request to the paid routes, and raise the alarm
// if one is ever answered below 400 without a successful settlement (see paid-call-log.ts). It only
// reads the finished response; it never changes one, and a failure to log never fails a request.
const paidCalls = new AuditLog<PaidCallRecord>(CONFIG.paidCallLog, CONFIG.paidCallLogMaxBytes, (err) => console.error('[paid-calls] write failed:', err));
app.use(async (c, next) => {
  if (!isPaidArea(c.req.url)) return next();
  const started = Date.now();
  try {
    await next();
  } finally {
    try {
      const record = describePaidCall({
        now: Date.now(),
        started,
        method: c.req.method,
        url: c.req.url,
        status: c.res.status,
        paymentHeader: c.req.header('payment-signature') ?? c.req.header('x-payment'),
        settlementHeader: c.res.headers.get('payment-response') ?? c.res.headers.get('x-payment-response'),
      });
      paidCalls.write(record);
      if (record.served_unpaid) {
        console.error(`[paid-calls] SERVED WITHOUT SETTLEMENT: ${record.method} ${record.path} answered ${record.status}. This must never happen; see data/paid-calls.jsonl.`);
      }
    } catch (err) {
      console.error('[paid-calls] could not record a request:', err);
    }
  }
});

// Targets we will not probe (not http(s), too long, credentials, private or reserved addresses: see
// checks/reliability/target-url.ts) are rejected BEFORE the payment gate, so nobody pays for them.
// A request with no target at all still gets the 402, so discovery crawlers that call the bare
// resource URL keep seeing the payment requirements.
//
// Before anything else: only the exact method and path the payment gate is configured for may go
// further (see paid-route-guard.ts). The router also sends HEAD requests here, and the gate does not
// treat HEAD as GET, so without this a HEAD request ran the paid check unpaid.
function refuseOffRoute(c: Context, method: 'GET' | 'POST', path: string) {
  if (isExactRoute(c.req.method, c.req.url, method, path)) return null;
  c.header('Allow', method);
  return problemResponse(c, 405, `Use ${method} ${path}.`);
}
app.get('/reliability', async (c, next) => {
  const off = refuseOffRoute(c, 'GET', '/reliability');
  if (off) return off;
  const target = c.req.query('target');
  if (target !== undefined) {
    const checked = checkTarget(target);
    if (!checked.ok) return problemResponse(c, 400, `Target not accepted: ${checked.reason}.`);
  }
  const window = parseWindowHours(c.req.query('windowHours'));
  if (!window.ok) return problemResponse(c, 400, `${window.reason}.`);
  await next();
});
// Same for a batch, from a clone of the body (the handler still reads the original). Only bodies
// with a declared length up to PRECHECK_MAX_BYTES are parsed before payment, so an unpaid caller
// cannot make us parse arbitrarily large JSON; anything else goes on to the payment gate, and the
// paid handler applies the same rules. A 400 from the paid handler is never charged: the x402
// middleware settles only responses below 400.
const PRECHECK_MAX_BYTES = 256 * 1024;
app.post('/reliability/batch', async (c, next) => {
  const off = refuseOffRoute(c, 'POST', '/reliability/batch');
  if (off) return off;
  const length = Number(c.req.header('content-length') ?? NaN);
  if (Number.isFinite(length) && length > 0 && length <= PRECHECK_MAX_BYTES) {
    let targets: unknown;
    let windowHours: unknown;
    try {
      const parsed = (await c.req.raw.clone().json()) as { targets?: unknown; windowHours?: unknown } | null;
      targets = parsed?.targets;
      windowHours = parsed?.windowHours;
    } catch {
      targets = undefined; // malformed: left to the handler, as before
    }
    const window = parseWindowHours(windowHours);
    if (!window.ok) return problemResponse(c, 400, `${window.reason}.`);
    if (Array.isArray(targets)) {
      const refused = describeRefusedTargets(targets);
      if (refused) return problemResponse(c, 400, refused);
    }
  }
  await next();
});

// Payment gate for the declared paid routes.
app.use(paymentMiddleware(routes, server));

// --- Paid handler: reliability score for a target endpoint ---
app.get('/reliability', async (c) => {
  // Checked again here, so the paid work never depends on the order of the handlers above.
  const off = refuseOffRoute(c, 'GET', '/reliability');
  if (off) return off;
  const target = c.req.query('target');
  if (!target) {
    return problemResponse(c, 400, 'Missing required query param: target');
  }
  const check = getCheck('reliability');
  if (!check) return problemResponse(c, 500, 'reliability check not registered');
  const window = parseWindowHours(c.req.query('windowHours'));
  if (!window.ok) return problemResponse(c, 400, `${window.reason}.`);
  let result;
  try {
    result = await check.run(target, { windowHours: window.hours });
  } catch (err) {
    // A target the probe itself refused (its host resolves to a private address or to this machine).
    // Nothing was stored or enrolled, and a 400 is never charged.
    if (err instanceof TargetRejectedError) return problemResponse(c, 400, `Target not accepted: ${err.reason}.`);
    throw err;
  }
  // Signed after payment and after the check: the payment middleware is not involved.
  return c.json(signer ? attest(signer, result) : result);
});

// --- Paid handler: batch reliability — score up to 50 endpoints in one call ---
// The middleware has verified the payment before this runs, but settles it only if this returns a
// status below 400. So a 400 here (a malformed body, or targets we will not probe, in a request the
// pre-payment check above did not get to read) costs the caller nothing.
app.post('/reliability/batch', async (c) => {
  const off = refuseOffRoute(c, 'POST', '/reliability/batch');
  if (off) return off;
  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    return problemResponse(c, 400, 'Expected a JSON body: { "targets": ["<endpoint-url>", ...] }');
  }
  const targets = (body as { targets?: unknown } | null)?.targets;
  if (!Array.isArray(targets)) {
    return problemResponse(c, 400, 'Body must be { "targets": ["<endpoint-url>", ...] }');
  }
  const window = parseWindowHours((body as { windowHours?: unknown } | null)?.windowHours);
  if (!window.ok) return problemResponse(c, 400, `${window.reason}.`);
  // Refuse rather than skip: nobody pays for a batch in which some targets were silently dropped.
  const refused = describeRefusedTargets(targets);
  if (refused) return problemResponse(c, 400, refused);
  let result;
  try {
    result = await reliabilityBatch(targets, window.hours);
  } catch (err) {
    // New targets whose host resolves to a private address or to this machine: nothing enrolled, not charged.
    if (err instanceof TargetRejectedError) return problemResponse(c, 400, err.reason);
    throw err;
  }
  return c.json(signer ? attestBatch(signer, result) : result);
});

// Free, unpaid health check for your OWN uptime monitoring (not payment-gated).
app.get('/health', (c) => c.json({ ok: true, network: CONFIG.network }));

// --- Agent discovery (free, unpaid): let autonomous agents find and understand this oracle ---
const API_BASE = 'https://api.hosannaith.com';

// Machine-readable x402 discovery document, generated from the live route config so it never
// drifts. Shape follows the x402 v2 discovery convention (name / description / resources[]).
function wellKnownX402() {
  const resources = Object.entries(routes).map(([route, cfg]) => {
    const [method, path] = route.split(' ');
    const accept = (cfg as { accepts: Array<Record<string, any>> }).accepts[0];
    const dollars = Number(String(accept.price).replace(/[^0-9.]/g, '')) || 0;
    const amount = String(Math.round(dollars * 1_000_000)); // USDC has 6 decimals
    return {
      url: `${API_BASE}${path}`,
      method,
      description: (cfg as { description: string }).description,
      network: accept.network,
      asset: String(accept.extra.asset),
      amount,
      payTo: accept.payTo,
      extra: { tag: accept.extra.tag, route },
    };
  });
  return {
    x402Version: 2,
    name: 'Hosannaith',
    description:
      "Reliability oracle for x402 endpoints on Algorand — verify an endpoint's uptime, " +
      'correct-402 behaviour and latency before you route USDC to it. ' +
      'Call GET /reliability?target=<x402-endpoint-url>.',
    resources,
  };
}
app.get('/.well-known/x402', (c) => c.json(wellKnownX402()));

// Public keys for verifying signed results: a JWKS (keys[]) plus revoked_keys[]. Free.
const publishedKeys = publishedKeySet(keyHistory);
app.get('/.well-known/hosannaith-keys.json', (c) => c.json(publishedKeys));

// Where to report a vulnerability (RFC 9116). Free; plain text as the RFC requires.
app.get('/.well-known/security.txt', (c) =>
  c.body(securityTxt(), 200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'public, max-age=3600' }),
);

// Service status (free): live API health, how fresh the monitor's observations are, whether signing
// is on, how many endpoints are watched, and any incidents recorded in public-status/incidents.json.
// It reports current state honestly; it is not an uptime guarantee (see /terms).
const INCIDENTS_FILE = fileURLToPath(new URL('../public-status/incidents.json', import.meta.url));
async function collectStatus() {
  const [latest, targets, incidents, digest] = await Promise.all([
    latestObservationAt(CONFIG.observationLog),
    reliabilityTargetRegistry.list(),
    loadIncidents(INCIDENTS_FILE),
    latestDigestStatus(join(dirname(CONFIG.observationLog), 'chain-digests', 'latest.json')),
  ]);
  return buildStatus({
    now: Date.now(),
    network: CONFIG.network,
    apiUptimeSeconds: process.uptime(),
    signingKid: signer?.kid ?? null,
    targetsMonitored: targets.length,
    latestObservationAt: latest,
    incidents,
    digest,
  });
}
app.get('/status.json', async (c) => c.json(await collectStatus()));
app.get('/status', async (c) => c.body(renderStatusPage(await collectStatus()), 200, STATUS_PAGE_HEADERS));

// Service terms (free): HTML and plain text. See src/terms-page.ts.
app.get('/terms', (c) => c.body(renderTermsPage(), 200, TERMS_PAGE_HEADERS));
app.get('/terms.txt', (c) => c.body(termsText(), 200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'public, max-age=3600' }));

// Signed public reports (free): dated, citable snapshots committed to public-reports/ in the repo.
// Read on each request, so publishing a new report needs no restart. The id pattern rules out paths.
const PUBLIC_REPORTS_DIR = fileURLToPath(new URL('../public-reports/', import.meta.url));
app.get('/reports/:file{[a-z0-9-]+\\.json}', async (c) => {
  const file = c.req.param('file');
  if (!REPORT_ID_PATTERN.test(file.replace(/\.json$/, ''))) return problemResponse(c, 404, `No report named ${file}`);
  try {
    const body = await readFile(PUBLIC_REPORTS_DIR + file, 'utf8');
    return c.body(body, 200, { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=300' });
  } catch {
    return problemResponse(c, 404, `No report named ${file}`);
  }
});

// The same reports as pages a person can read (free): /reports lists them, /reports/<id> shows one.
// A page shows figures only when the report's signature verifies against the published keys, and its
// script checks the signature again in the reader's browser (src/report-page.ts).
app.get('/reports', async (c) => c.body(await reportIndexPage(PUBLIC_REPORTS_DIR, publishedKeys), 200, REPORT_PAGE_HEADERS));
app.get('/reports/:id{[a-z0-9-]+}', async (c) => {
  const id = c.req.param('id');
  const page = await reportPage(PUBLIC_REPORTS_DIR, id, publishedKeys);
  if (!page) return problemResponse(c, 404, `No report named ${id}`);
  // 500 when the report's signature did not verify: the page says so and shows no figures.
  return c.body(page.html, page.status, page.headers);
});

// Signed daily digests of the observation chain head (free). Written by scripts/chain-digest.ts to
// the digests directory next to the observation log; served here read-only. A digest lets anyone
// record "at seq N the chain hash was H" and later confirm the history up to N was not rewritten.
const CHAIN_DIGESTS_DIR = join(dirname(CONFIG.observationLog), 'chain-digests');
async function serveDigest(c: Context, file: string) {
  try {
    const body = await readFile(join(CHAIN_DIGESTS_DIR, file), 'utf8');
    return c.body(body, 200, { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=300' });
  } catch {
    return problemResponse(c, 404, `No chain digest ${file}`);
  }
}
app.get('/chain/latest.json', (c) => serveDigest(c, 'latest.json'));
// The dated-digest route pattern (CHAIN_DATED_ROUTE) keeps the `.json` inside the regex group so it
// actually matches; the pattern rules out any value but <YYYY-MM-DD>.json, so the param is safe to
// use as a file name. Shared with its test so both exercise the exact same pattern.
app.get(CHAIN_DATED_ROUTE, (c) => serveDigest(c, c.req.param('file')));

// --- Machine-readable contract (free, unpaid): OpenAPI 3.1 + JSON Schemas of every response shape ---
const openApiDoc = buildOpenApi(routes as unknown as Record<string, PaidRouteLike>, {
  maxBatchTargets: MAX_BATCH_TARGETS,
  signed: signer !== null,
});
app.get('/openapi.json', (c) => c.json(openApiDoc));
app.get('/schema/:name{[a-z-]+\\.json}', (c) => {
  const name = c.req.param('name').replace(/\.json$/, '');
  // Own-property check: names like "constructor" match the pattern but are not schemas.
  if (!Object.hasOwn(PUBLISHED_SCHEMAS, name)) return problemResponse(c, 404, `No schema named ${name}`);
  const schema = PUBLISHED_SCHEMAS[name as keyof typeof PUBLISHED_SCHEMAS];
  return c.body(JSON.stringify(schema), 200, { 'Content-Type': 'application/schema+json' });
});

// Agent-facing guide (served as text/plain): what this is, how to pay it, how to read the result.
// Described only when this server actually signs, so the guide never promises what it doesn't do.
const signedSection = signer
  ? `## Signed results
Every result is signed (and every batch, as a whole). Each carries:
  "spec_version": "1.0.0", "generated_at": "<RFC 3339 UTC>",
  "signature": { "alg": "ES256", "kid": "<RFC 7638 thumbprint>", "sig": "<base64url r||s>" }
Current signing key: ${signer.kid}
The signature covers the RFC 8785 canonical JSON of the object without its own "signature".
In a batch, each result is signed on its own (so it can be forwarded and still verify) and the
batch signature also covers every per-result signature. Verify against the key with that kid in
/.well-known/hosannaith-keys.json; reject keys listed in revoked_keys.

`
  : '';

app.get('/llms.txt', (c) =>
  c.text(`# Hosannaith — x402 reliability oracle

Reliability scoring for x402 endpoints on Algorand. Hosannaith independently and continuously
monitors other x402 endpoints and sells a verified reliability score — uptime, correct-402
behaviour, and latency percentiles — so an agent can decide whether an endpoint is safe to pay
before routing USDC to it. Hosannaith is itself an x402 endpoint.

Website: https://hosannaith.com
API base: ${API_BASE}
Discovery: ${API_BASE}/.well-known/x402

## Network
- Protocol: x402 v2
- Chain: Algorand mainnet
- Facilitator: ${CONFIG.facilitatorUrl}
- Network (CAIP-2): ${CONFIG.caip2}
  (every 402 also offers the legacy full-hash form ${CONFIG.caip2Legacy} as a second, otherwise
  identical option, for clients built before @x402/avm 2.29; pay the first one if you can)
- Asset: USDC, ASA ${CONFIG.usdcAsaId} (6 decimals)
- payTo: ${CONFIG.avmAddress}
- Challenge tag: ${CONFIG.competitionTag} (present on every paid 402)

## How to pay (x402 flow)
1. GET the paid endpoint with no payment -> HTTP 402 Payment Required, with a PAYMENT-REQUIRED
   header describing the requirement.
2. Pay the advertised requirement with any x402 client (exact scheme on the Algorand AVM).
3. Retry the same request with the PAYMENT-SIGNATURE header.
4. On success -> HTTP 200 with the JSON result below, settled in USDC on Algorand mainnet.

## Paid endpoints
GET /reliability?target=<x402-endpoint-url>   -   $1.00 (1000000 uUSDC)
Score the reliability of a target x402 endpoint.

Request
- target (query, required): full http(s) URL of the x402 endpoint to score (max 2048 characters).
  Refused with a 400 BEFORE payment: private, loopback, link-local and reserved addresses, internal
  host names (localhost, *.local, *.internal, ...), URLs with credentials, and non-http(s) URLs.
- windowHours (query, optional): history window, one of ${WINDOW_HOURS_ALLOWED.join(' | ')} hours.
  24 = last day (default); 168 = rolling 7 days and 720 = rolling 30 days, the windows FINOS OpenEAGO
  Appendix D uses for reliability_score / error_rate / latency_p99_ms and availability_pct.
  The batch route takes the same value as "windowHours" in its JSON body. Other values: 400, before payment.

Response (application/json)
{
  "target": "<url>",
  "checkId": "reliability",
  "status": "pass" | "degraded" | "fail" | "unknown",
  "score": <number 0-100 | null>,
  "detail": {
    "observations": <int>,
    "windowHours": 24,
    "uptimePct": <number 0-100 | null>,
    "correct402Pct": <number 0-100 | null>,
    "p50LatencyMs": <int | null>,
    "p95LatencyMs": <int | null>,
    "p99LatencyMs": <int | null>,
    "confidence": "history" | "one-shot",
    "availability_pct": <number 0-100 | null>,
    "error_rate_pct": <number 0-100 | null>,
    "protocol_conformance_pct": <number 0-100 | null>,
    "score_normalized": <number 0-1 | null>,
    "paymentRequirementsSamples": <int>,
    "mainnetPayablePct": <number 0-100 | null>,
    "discoverablePct": <number 0-100 | null>,
    "acceptedNetworks": [<network id>, ...] | null,
    "currentSdkPayablePct": <number 0-100 | null>,
    "algorandIdForm": "spec" | "legacy" | "both" | null
  },
  "observedAt": "<RFC 3339 UTC timestamp>"
}

Field notes
- uptimePct: probes where the endpoint was serving (reachable and not 5xx).
- correct402Pct: of probes where the endpoint made a payment decision (402, or an unpaid 2xx),
  the share that answered 402. Other 4xx are indeterminate for an unpaid probe and excluded.
- p99LatencyMs is null below 20 latency samples; below 20 samples p95LatencyMs is the slowest one.
- OpenEAGO SLO aliases (same numbers, null when their source is null):
  availability_pct = uptimePct; error_rate_pct = 100 - uptimePct (5xx or unreachable);
  protocol_conformance_pct = correct402Pct; score_normalized = score / 100.
- Payment signals (informational, NOT part of the score), over the 402s that recorded their x402
  payment requirements (paymentRequirementsSamples): mainnetPayablePct = share whose requirements
  parse and name a known mainnet (a 402 can be testnet-only); discoverablePct = share carrying the
  x402 bazaar discovery extension; acceptedNetworks = networks named, as sent (only well-formed
  network ids are repeated: the monitored endpoint chooses that text, so anything else is left out);
  currentSdkPayablePct = share payable on a mainnet in a form the current x402 SDK accepts (2.29+
  refuses Algorand's legacy full-hash id); algorandIdForm = spec | legacy | both | null.
- Responses are additive-only: new optional fields may appear; existing ones never change.

How to use the result
- status: pass = score >= 90, degraded = 60-89, fail = < 60, unknown = not enough data yet.
- confidence: "history" = backed by accumulated monitoring; "one-shot" = first sighting, a single
  live probe (score may be null). A target queried for the first time is enrolled for ongoing
  monitoring, so confidence improves on subsequent calls.
  It stays monitored while it keeps asking for payment; one that has not asked for payment in
  14 days is dropped until it is queried again.
- Decision rule for agents: before routing USDC to an unfamiliar x402 endpoint, call this first.
  If status is "fail" or the score is low, treat the endpoint as risky.

POST /reliability/batch   -   $7.00 (7000000 uUSDC), up to 50 targets
Score up to 50 x402 endpoints in one call. Flat price (x402 declares the price before the body is
seen, so it can't scale with count).

Request (application/json)
{ "targets": ["<x402-endpoint-url>", ...] }   // max 50

Response (application/json)
{
  "count": <int>,
  "requested": <int>,
  "capped": <bool>,
  "observedAt": "<RFC 3339 UTC timestamp>",
  "results": [ <same per-target shape as GET /reliability above> ]
}
Monitored targets return a history-based score; unmonitored targets return "unknown" and are
enrolled for ongoing monitoring.

## Free endpoints
GET /health                     - liveness check: {"ok":true,...}
GET /                           - service info (send Accept: application/json for JSON)
GET /.well-known/x402           - machine-readable discovery document
GET /.well-known/hosannaith-keys.json - public keys for verifying signed results
GET /.well-known/security.txt   - where to report a security issue (RFC 9116)
GET /reports/<id>.json          - signed, dated public reliability reports (free)
GET /reports/<id>               - the same report as a page for people; GET /reports lists them
GET /status                     - service status page; GET /status.json for the machine-readable form
GET /terms                      - service terms; GET /terms.txt for plain text
GET /chain/latest.json          - latest signed digest of the tamper-evident observation history
GET /chain/<YYYY-MM-DD>.json    - the signed chain digest for a given UTC day
GET /openapi.json               - OpenAPI 3.1 description (paid terms in each operation's x-x402)
GET /schema/check-result.json   - JSON Schema of a reliability result
GET /schema/batch-result.json   - JSON Schema of a batch result
GET /schema/problem.json        - JSON Schema of an error body
GET /llms.txt                   - this file

${signedSection}## Errors
Errors from this server are RFC 9457 Problem Details (application/problem+json):
{ "type": "about:blank", "title": "Bad Request", "status": 400, "detail": "...", "error": "..." }
The 402 Payment Required response is the x402 protocol's own (see "How to pay").
`),
);

// Root route: free, unpaid. Nothing in the x402 payment flow calls `/`, so it's safe to default
// to the human/crawler-facing HTML page (with Open Graph tags — the GoPlausible facilitator
// dashboard scrapes these for merchant branding, and sends Accept: */*, so HTML must be the
// default rather than something only served for an explicit text/html Accept). JSON is opt-in via
// an explicit Accept: application/json, for API tooling that wants the small info object instead.
app.get('/', (c) => {
  const accept = c.req.header('Accept') ?? '';
  if (accept.includes('application/json')) {
    return c.json({
      service: 'Hosannaith',
      description:
        "x402 reliability oracle on Algorand — verify any x402 endpoint's reliability before you pay it.",
      usage: 'GET /reliability?target=<x402-endpoint-url>',
      docs: 'https://hosannaith.com',
    });
  }
  return c.html(`<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>Hosannaith — x402 Reliability Oracle</title>
<meta name="description" content="Verify any x402 endpoint's reliability — uptime, correct-402 behaviour, latency — before you route USDC to it. Live on Algorand Mainnet.">
<meta property="og:site_name" content="Hosannaith">
<meta property="og:title" content="Hosannaith — x402 Reliability Oracle">
<meta property="og:description" content="Verify any x402 endpoint's reliability — uptime, correct-402 behaviour, latency — before you route USDC to it. Live on Algorand Mainnet.">
<meta property="og:image" content="https://api.hosannaith.com/og-image.png">
<meta property="og:url" content="https://api.hosannaith.com/">
<meta property="og:type" content="website">
<style>
  body { margin: 0; padding: 64px 24px; background: #1A1229; color: #F4EFE6;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
    text-align: center; }
  h1 { color: #D4AF37; font-size: 1.75rem; margin-bottom: 12px; }
  p { color: #C7BFD6; max-width: 520px; margin: 0 auto 28px; line-height: 1.6; }
  a { color: #D4AF37; }
</style>
</head>
<body>
  <h1>Hosannaith</h1>
  <p>x402 reliability oracle on Algorand — verify any x402 endpoint's reliability before you pay it.</p>
  <p><a href="https://hosannaith.com">hosannaith.com</a> &middot; <code>GET /reliability?target=&lt;x402-endpoint-url&gt;</code></p>
</body>
</html>`);
});

// OG image, served same-origin from this host so the GoPlausible facilitator's scraper (which
// fetches api.hosannaith.com/ for merchant branding) can pull the logo without a cross-origin hop
// to the apex site. The asset itself lives on the apex; mirror it once into memory and serve it
// here, falling back to a redirect if the apex is briefly unreachable at boot.
const OG_IMAGE_SOURCE = 'https://hosannaith.com/og-image.png';
let ogImageCache: { body: ArrayBuffer; type: string } | null = null;
async function loadOgImage(): Promise<void> {
  try {
    const res = await fetch(OG_IMAGE_SOURCE);
    if (res.ok) {
      ogImageCache = {
        body: await res.arrayBuffer(),
        type: res.headers.get('content-type') ?? 'image/png',
      };
    }
  } catch {
    // leave the cache empty; the route redirects to the source until a later load succeeds
  }
}
void loadOgImage();

app.get('/og-image.png', async (c) => {
  if (!ogImageCache) await loadOgImage();
  if (!ogImageCache) return c.redirect(OG_IMAGE_SOURCE, 302);
  c.header('Content-Type', ogImageCache.type);
  c.header('Cache-Control', 'public, max-age=86400');
  return c.body(ogImageCache.body);
});

// A first-time target is probed from this process, so refuse to start if probe connections cannot
// be pinned to the addresses that were checked (checks/reliability/pinned-fetch.ts).
await pinnedDispatcher();

serve({ fetch: app.fetch, port: CONFIG.port }, () => {
  console.log(
    `x402 oracle server listening on http://localhost:${CONFIG.port} (network=${CONFIG.network})`,
  );
  console.log('Reminder: run `pnpm monitor` in a separate terminal so observation history accrues.');
});
