#!/usr/bin/env node
// HTTP smoke test for a running Hosannaith API. Read-only and UNPAID: it never sends a payment, so
// it never settles anything (safe to run against production).
//
//   node scripts/smoke-free-routes.mjs http://localhost:4021        # CI, testnet config
//   node scripts/smoke-free-routes.mjs https://api.hosannaith.com   # after a deploy
//
// Checks the free contract routes, Problem Details errors, that the paid routes still answer an
// unpaid request with 402 + a PAYMENT-REQUIRED header (i.e. the payment gate is untouched), and that
// targets we refuse to probe get a 400 before any payment is asked for.

const base = (process.argv[2] ?? '').replace(/\/+$/, '');
if (!/^https?:\/\//.test(base)) {
  console.error('usage: node scripts/smoke-free-routes.mjs <base-url>');
  process.exit(2);
}

// A server that was just restarted takes a few seconds to listen; until then a reverse proxy
// answers 502. Wait (up to 30 s) for /health before checking, so a deploy-then-check sequence
// doesn't report a false outage.
async function waitForHealth(timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  let announced = false;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(base + '/health');
      if (res.status === 200) return true;
    } catch {
      // not listening yet
    }
    if (!announced) {
      console.log('waiting for the server to come up...');
      announced = true;
    }
    await new Promise((r) => setTimeout(r, 1000));
  }
  return false;
}
if (!(await waitForHealth())) {
  console.log('FAIL  server did not answer /health with 200 within 30 s (is the service running?)');
  process.exit(1);
}

let failures = 0;
async function check(name, fn) {
  try {
    await fn();
    console.log(`ok    ${name}`);
  } catch (e) {
    failures++;
    console.log(`FAIL  ${name}: ${e.message}`);
  }
}
function expect(cond, msg) {
  if (!cond) throw new Error(msg);
}
async function get(path, init) {
  return fetch(base + path, { redirect: 'manual', ...init });
}
const ctype = (res) => (res.headers.get('content-type') ?? '').split(';')[0].trim();

await check('GET /health -> 200 {ok:true}', async () => {
  const res = await get('/health');
  expect(res.status === 200, `status ${res.status}`);
  expect((await res.json()).ok === true, 'ok !== true');
});

await check('GET /openapi.json -> OpenAPI 3.1 with x402 terms on both paid operations', async () => {
  const res = await get('/openapi.json');
  expect(res.status === 200, `status ${res.status}`);
  const doc = await res.json();
  expect(doc.openapi === '3.1.0', `openapi ${doc.openapi}`);
  const single = doc.paths?.['/reliability']?.get?.['x-x402'];
  const batch = doc.paths?.['/reliability/batch']?.post?.['x-x402'];
  expect(single && /^\d+$/.test(single.amount), 'missing x-x402 on GET /reliability');
  expect(batch && /^\d+$/.test(batch.amount), 'missing x-x402 on POST /reliability/batch');
});

for (const name of ['check-result', 'batch-result', 'problem']) {
  await check(`GET /schema/${name}.json -> application/schema+json with matching $id`, async () => {
    const res = await get(`/schema/${name}.json`);
    expect(res.status === 200, `status ${res.status}`);
    expect(ctype(res) === 'application/schema+json', `content-type ${ctype(res)}`);
    const s = await res.json();
    expect(s.$id === `https://api.hosannaith.com/schema/${name}.json`, `$id ${s.$id}`);
  });
}

await check('GET /.well-known/hosannaith-keys.json -> public key set, no private material', async () => {
  const res = await get('/.well-known/hosannaith-keys.json');
  expect(res.status === 200, `status ${res.status}`);
  const ks = await res.json();
  expect(Array.isArray(ks.keys) && Array.isArray(ks.revoked_keys), 'keys[] and revoked_keys[] expected');
  for (const k of ks.keys) {
    expect(typeof k.kid === 'string' && k.alg === 'ES256' && k.use === 'sig', `bad key entry ${JSON.stringify(k)}`);
    expect(!('d' in k), `key ${k.kid} exposes private material`);
  }
});

async function expectProblem(res, status) {
  expect(res.status === status, `status ${res.status}`);
  expect(ctype(res) === 'application/problem+json', `content-type ${ctype(res)}`);
  const p = await res.json();
  expect(p.type === 'about:blank' && p.status === status && typeof p.title === 'string', JSON.stringify(p));
}

await check('GET /.well-known/security.txt -> text/plain with Contact and a future Expires', async () => {
  const res = await get('/.well-known/security.txt');
  expect(res.status === 200, `status ${res.status}`);
  expect(ctype(res) === 'text/plain', `content-type ${ctype(res)}`);
  const text = await res.text();
  expect(/^Contact: mailto:security@hosannaith\.com$/m.test(text), 'no Contact line');
  const expires = /^Expires: (.+)$/m.exec(text)?.[1];
  expect(expires && Date.parse(expires) > Date.now(), `Expires ${expires}`);
});

await check('GET /status.json -> live status, API up', async () => {
  const res = await get('/status.json');
  expect(res.status === 200, `status ${res.status}`);
  expect(ctype(res) === 'application/json', `content-type ${ctype(res)}`);
  const s = await res.json();
  expect(s.service === 'hosannaith', `service ${s.service}`);
  expect(s.api && s.api.up === true, 'api.up !== true');
  expect(s.status === 'operational' || s.status === 'degraded', `status ${s.status}`);
  expect(Array.isArray(s.degraded), 'degraded not an array');
  expect(typeof s.monitor.targetsMonitored === 'number', 'targetsMonitored not a number');
  expect(s.digest && typeof s.digest.present === 'boolean' && typeof s.digest.stale === 'boolean', 'digest section missing');
});

await check('GET /status -> a page with a locked-down CSP', async () => {
  const res = await get('/status');
  expect(res.status === 200, `status ${res.status}`);
  expect(ctype(res) === 'text/html', `content-type ${ctype(res)}`);
  const csp = res.headers.get('content-security-policy') ?? '';
  expect(csp.startsWith("default-src 'none'") && /style-src 'sha256-/.test(csp), `CSP ${csp}`);
  expect(!/<script/i.test(await res.text()), 'status page must carry no script');
});

await check('GET /terms and /terms.txt -> the service terms', async () => {
  const html = await get('/terms');
  expect(html.status === 200 && ctype(html) === 'text/html', `/terms ${html.status} ${ctype(html)}`);
  expect(/not a guarantee/.test(await html.text()), '/terms missing the measurement-not-guarantee line');
  const txt = await get('/terms.txt');
  expect(txt.status === 200 && ctype(txt) === 'text/plain', `/terms.txt ${txt.status} ${ctype(txt)}`);
});

await check('GET /schema/constructor.json -> 404 Problem Details (no prototype lookup)', async () => {
  await expectProblem(await get('/schema/constructor.json'), 404);
});

await check('GET /reports/no-such-report.json -> 404 Problem Details', async () => {
  await expectProblem(await get('/reports/no-such-report.json'), 404);
});

await check('GET /reports -> a page that lists the published reports', async () => {
  const res = await get('/reports');
  expect(res.status === 200, `status ${res.status}`);
  expect(ctype(res) === 'text/html', `content-type ${ctype(res)}`);
  expect((await res.text()).includes('href="/reports/a-identity-2026-11"'), 'the A-Identity report is not listed');
});

await check('GET /reports/a-identity-2026-11 -> the report as a page, signature verified, locked-down CSP', async () => {
  const res = await get('/reports/a-identity-2026-11');
  expect(res.status === 200, `status ${res.status}`);
  expect(ctype(res) === 'text/html', `content-type ${ctype(res)}`);
  const csp = res.headers.get('content-security-policy') ?? '';
  expect(csp.startsWith("default-src 'none'") && /script-src 'sha256-[^']+'/.test(csp), `CSP ${csp}`);
  const html = await res.text();
  expect(html.includes('Signature valid.'), 'the page does not say the signature is valid');
  // The page and the signed file must be the same report: the page carries the file's signature.
  const file = await (await get('/reports/a-identity-2026-11.json')).json();
  expect(html.includes(`data-sig="${file.signature.sig}"`), 'the page was not built from the signed file');
});

await check('GET /reports/no-such-report -> 404 Problem Details', async () => {
  await expectProblem(await get('/reports/no-such-report'), 404);
});

await check('GET /chain/<date>.json -> JSON digest, or 404 Problem Details when absent', async () => {
  // In CI no digest has been produced, so the route is wired and 404s cleanly. On the droplet,
  // once scripts/chain-digest.ts has run, /chain/latest.json serves the signed digest.
  const latest = await get('/chain/latest.json');
  if (latest.status === 200) {
    expect(ctype(latest) === 'application/json', `content-type ${ctype(latest)}`);
    const d = await latest.json();
    expect(d.type === 'hosannaith.observation-chain-digest' && d.signature, 'not a signed chain digest');
  } else {
    await expectProblem(latest, 404);
  }
  await expectProblem(await get('/chain/2020-01-01.json'), 404);
});

await check('GET /no-such-route -> 404 Problem Details', async () => {
  await expectProblem(await get('/no-such-route'), 404);
});

await check('GET /llms.txt documents the SLO fields', async () => {
  const res = await get('/llms.txt');
  expect(res.status === 200, `status ${res.status}`);
  const text = await res.text();
  for (const f of ['p99LatencyMs', 'availability_pct', 'error_rate_pct', 'protocol_conformance_pct', 'score_normalized', '/openapi.json']) {
    expect(text.includes(f), `missing ${f}`);
  }
});

await check('GET /reliability (unpaid) -> 402 with PAYMENT-REQUIRED header', async () => {
  const res = await get('/reliability?target=' + encodeURIComponent('https://example.com/x402'));
  expect(res.status === 402, `status ${res.status}`);
  expect(res.headers.get('payment-required'), 'no PAYMENT-REQUIRED header');
});

// Decodes the x402 v2 PAYMENT-REQUIRED header (base64 JSON).
function paymentRequired(res) {
  return JSON.parse(Buffer.from(res.headers.get('payment-required') ?? '', 'base64').toString('utf8'));
}

await check('402 offers both Algorand network ids, spec form first, otherwise identical', async () => {
  const pr = paymentRequired(await get('/reliability'));
  const nets = (pr.accepts ?? []).map((a) => a.network);
  expect(nets.length === 2, `accepts networks ${JSON.stringify(nets)}`);
  expect(/^algorand:[A-Za-z0-9_-]{32}$/.test(nets[0]), `first network is not the spec form: ${nets[0]}`);
  expect(nets[1].startsWith(nets[0]) && nets[1].length > nets[0].length, `second is not the legacy form of the first: ${nets[1]}`);
  const strip = ({ network, ...rest }) => JSON.stringify(rest);
  expect(strip(pr.accepts[0]) === strip(pr.accepts[1]), 'the two options differ in more than the network');
});

await check('402 for GET /reliability: https resource URL + `target` declared for discovery', async () => {
  const pr = paymentRequired(await get('/reliability'));
  expect(/^https:\/\/[^/]+\/reliability$/.test(pr.resource?.url ?? ''), `resource.url ${pr.resource?.url}`);
  const input = pr.extensions?.bazaar?.info?.input ?? {};
  expect(typeof input.queryParams?.target === 'string', `queryParams ${JSON.stringify(input.queryParams)}`);
});

await check('POST /reliability/batch (unpaid) -> 402: https resource URL + JSON body declared', async () => {
  const res = await get('/reliability/batch', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ targets: ['https://example.com/x402'] }),
  });
  expect(res.status === 402, `status ${res.status}`);
  expect(res.headers.get('payment-required'), 'no PAYMENT-REQUIRED header');
  const pr = paymentRequired(res);
  expect(/^https:\/\/[^/]+\/reliability\/batch$/.test(pr.resource?.url ?? ''), `resource.url ${pr.resource?.url}`);
  const input = pr.extensions?.bazaar?.info?.input ?? {};
  expect(input.bodyType === 'json' && Array.isArray(input.body?.targets), `input ${JSON.stringify(input)}`);
});

await check('GET /reliability with a private target -> 400 Problem Details before payment', async () => {
  const res = await get('/reliability?target=' + encodeURIComponent('http://169.254.169.254/latest/meta-data'));
  expect(res.status === 400, `status ${res.status}`);
  expect(!res.headers.get('payment-required'), 'a refused target must not get a payment requirement');
  expect(ctype(res) === 'application/problem+json', `content-type ${ctype(res)}`);
  expect(/not accepted/.test((await res.json()).detail ?? ''), 'detail does not explain the refusal');
});

await check('GET /reliability with an odd spelling of an internal address -> 400 before payment', async () => {
  for (const target of ['http://[::ffff:0:169.254.169.254]/metadata/v1.json', 'http://169.254.169.254../metadata/v1.json', 'http://[2002:a9fe:a9fe::1]/']) {
    const res = await get('/reliability?target=' + encodeURIComponent(target));
    await expectProblem(res, 400);
    expect(!res.headers.get('payment-required'), `${target}: a refused target must not get a payment requirement`);
  }
});

await check('POST /reliability/batch with a private target -> 400 Problem Details before payment', async () => {
  const res = await get('/reliability/batch', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ targets: ['https://example.com/x402', 'http://127.0.0.1:4021/health'] }),
  });
  expect(res.status === 400, `status ${res.status}`);
  expect(!res.headers.get('payment-required'), 'a refused target must not get a payment requirement');
  expect(/127\.0\.0\.1/.test((await res.json()).detail ?? ''), 'detail does not name the refused target');
});

// A paid handler may only ever answer the exact method and path the payment gate is configured
// for. The router also sends a HEAD request to a GET handler, so HEAD is the case that matters most;
// the others are here so that a change in the router or the gate cannot open a way round unnoticed.
// The target is one that is already monitored, so nothing is probed or enrolled by these requests.
await check('no unpaid request reaches a paid handler by another method or spelling of the path', async () => {
  const query = '?target=' + encodeURIComponent('https://x402.goplausible.xyz/examples/weather');
  const batch = { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ targets: ['https://x402.goplausible.xyz/examples/weather'] }) };
  const tries = [
    ['HEAD', '/reliability' + query],
    ['HEAD', '/reliability'],
    ['HEAD', '/reliability/batch'],
    ['PUT', '/reliability' + query],
    ['PATCH', '/reliability' + query],
    ['DELETE', '/reliability' + query],
    ['OPTIONS', '/reliability' + query],
    ['POST', '/reliability' + query],
    ['GET', '/reliability/' + query],
    ['GET', '//reliability' + query],
    ['GET', '/RELIABILITY' + query],
    ['GET', '/reliability%2F' + query],
    ['PUT', '/reliability/batch', batch],
    ['POST', '/reliability/batch/', batch],
    ['POST', '//reliability/batch', batch],
  ];
  for (const [method, path, init] of tries) {
    const res = await get(path, { method, redirect: 'manual', ...(init ?? {}) });
    expect(res.status === 402 || res.status >= 400, `${method} ${path} answered ${res.status} without payment`);
    expect(res.status !== 200, `${method} ${path} answered 200 without payment`);
  }
  const head = await get('/reliability' + query, { method: 'HEAD' });
  expect(head.status === 405 || head.status === 402, `HEAD /reliability?target=... status ${head.status} (want 405 or 402)`);
});

await check('windowHours: 168 still gets the 402; 48 gets a 400 before payment', async () => {
  const ok = await get('/reliability?target=' + encodeURIComponent('https://x402.goplausible.xyz/examples/weather') + '&windowHours=168');
  expect(ok.status === 402, `windowHours=168 status ${ok.status}`);
  const bad = await get('/reliability?target=' + encodeURIComponent('https://x402.goplausible.xyz/examples/weather') + '&windowHours=48');
  expect(bad.status === 400, `windowHours=48 status ${bad.status}`);
  expect(!bad.headers.get('payment-required'), 'a refused window must not get a payment requirement');
  expect(/one of 24, 168, 720/.test((await bad.json()).detail ?? ''), 'detail does not list the allowed windows');
  const badBatch = await get('/reliability/batch', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ targets: ['https://example.com/x402'], windowHours: 48 }),
  });
  expect(badBatch.status === 400, `batch windowHours=48 status ${badBatch.status}`);
});

console.log(failures ? `\n${failures} check(s) failed` : '\nall checks passed');
process.exit(failures ? 1 : 0);
