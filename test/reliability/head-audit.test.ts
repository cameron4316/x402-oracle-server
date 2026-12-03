// src/checks/reliability/head-audit.ts: the verdict for a target from its unpaid GET and HEAD, and
// (end to end, with fetch faked) that probeMethod actually sends a HEAD and a 200-on-HEAD over a
// 402-on-GET is flagged.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { probeMethod, type Resolver } from '../../src/checks/reliability/monitor.js';
import type { Observation } from '../../src/checks/reliability/store.js';
import { classifyHeadAudit, cleanHeader, summarizeHeadAudit } from '../../src/checks/reliability/head-audit.js';

const obs = (over: Partial<Observation>): Observation => ({
  target: 'https://api.example.com/x402',
  at: '2026-12-02T12:00:00.000Z',
  reachable: true,
  httpStatus: 402,
  demandedPayment: true,
  latencyMs: 120,
  ...over,
});
const down = (error: string): Observation => obs({ reachable: false, httpStatus: null, demandedPayment: false, latencyMs: null, error });

test('cleanHeader strips control characters and caps the length', () => {
  assert.equal(cleanHeader(null), null);
  assert.equal(cleanHeader(undefined), null);
  assert.equal(cleanHeader('application/json'), 'application/json');
  // Control chars (newlines, escapes, DEL) are removed so nothing is injected into a terminal or log.
  assert.equal(cleanHeader('text/html\r\n\x1b[31mX\x7f'), 'text/html[31mX');
  // Capped at 100 characters.
  assert.equal(cleanHeader('a'.repeat(500))?.length, 100);
});

test('a flag records sanitized HEAD headers', () => {
  const r = classifyHeadAudit('t', obs({}), obs({ httpStatus: 200, demandedPayment: false, contentType: 'application/json\r\nX', contentLength: '512' }));
  assert.equal(r.verdict, 'served-unpaid');
  assert.equal(r.headContentType, 'application/jsonX'); // CRLF removed
  assert.equal(r.headContentLength, '512');
});

test('GET 402 then HEAD 402 is no bypass; HEAD 2xx is the flag', () => {
  assert.equal(classifyHeadAudit('t', obs({}), obs({})).verdict, 'asks-payment');
  for (const status of [200, 201, 204, 299]) {
    const r = classifyHeadAudit('t', obs({}), obs({ httpStatus: status, demandedPayment: false }));
    assert.equal(r.verdict, 'served-unpaid', `HEAD ${status}`);
    assert.equal(r.getStatus, 402);
    assert.equal(r.headStatus, status);
  }
});

test('HEAD 405 or 501 is a deliberate rejection, not a bypass', () => {
  assert.equal(classifyHeadAudit('t', obs({}), obs({ httpStatus: 405, demandedPayment: false })).verdict, 'method-rejected');
  assert.equal(classifyHeadAudit('t', obs({}), obs({ httpStatus: 501, demandedPayment: false })).verdict, 'method-rejected');
});

test('a HEAD that followed a redirect is inconclusive, never a flag', () => {
  // The probe downgrades a 303 HEAD to GET and any redirect lands on a different URL than the gated
  // one, so a 2xx after redirects is not a bypass.
  const r = classifyHeadAudit('t', obs({}), obs({ httpStatus: 200, demandedPayment: false, redirects: 1 }));
  assert.equal(r.verdict, 'inconclusive');
  assert.match(r.note ?? '', /redirect/);
});

test('served-unpaid records the HEAD content-type and length for the operator', () => {
  const r = classifyHeadAudit('t', obs({}), obs({ httpStatus: 200, demandedPayment: false, contentType: 'application/json', contentLength: '512' }));
  assert.equal(r.verdict, 'served-unpaid');
  assert.equal(r.headContentType, 'application/json');
  assert.equal(r.headContentLength, '512');
});

test('anything else about HEAD is inconclusive, never a flag', () => {
  for (const status of [301, 400, 401, 403, 404, 429, 500, 503]) {
    assert.equal(classifyHeadAudit('t', obs({}), obs({ httpStatus: status, demandedPayment: false })).verdict, 'inconclusive', `HEAD ${status}`);
  }
  assert.equal(classifyHeadAudit('t', obs({}), down('fetch failed')).verdict, 'inconclusive');
  assert.equal(classifyHeadAudit('t', obs({}), null).verdict, 'inconclusive'); // HEAD not attempted
});

test('a GET that does not ask for payment means the check does not apply', () => {
  for (const status of [200, 404, 405, 500]) {
    const r = classifyHeadAudit('t', obs({ httpStatus: status, demandedPayment: false }), null);
    assert.equal(r.verdict, 'not-gated', `GET ${status}`);
    assert.equal(r.headStatus, null, 'HEAD is not sent when GET is not 402');
  }
  assert.equal(classifyHeadAudit('t', down('timeout'), null).verdict, 'inconclusive');
});

test('the summary counts every verdict, flagged first', () => {
  const results = [
    classifyHeadAudit('a', obs({}), obs({ httpStatus: 200, demandedPayment: false })),
    classifyHeadAudit('b', obs({}), obs({})),
    classifyHeadAudit('c', obs({ httpStatus: 200, demandedPayment: false }), null),
  ];
  assert.equal(summarizeHeadAudit(results), '1 served-unpaid, 1 asks-payment, 0 method-rejected, 1 not-gated, 0 inconclusive');
});

// --- end to end, with fetch and DNS faked (same approach as probe.test.ts) ---

const publicDns: Resolver = async () => [{ address: '93.184.216.34' }];
function fakeFetch(byMethod: Record<string, number>) {
  const original = globalThis.fetch;
  const methods: string[] = [];
  globalThis.fetch = (async (_input: string | URL, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    methods.push(method);
    const status = byMethod[method] ?? 404;
    const headers: Record<string, string> = status === 402 ? { 'payment-required': Buffer.from(JSON.stringify({ x402Version: 2, accepts: [] })).toString('base64') } : {};
    if (status >= 200 && status < 300) {
      headers['content-type'] = 'application/json';
      headers['content-length'] = '512';
    }
    return new Response(null, { status, headers });
  }) as typeof fetch;
  return { methods, restore: () => (globalThis.fetch = original) };
}

test('probeMethod sends a real HEAD, and a 200-on-HEAD over a 402-on-GET is flagged', async () => {
  const f = fakeFetch({ GET: 402, HEAD: 200 });
  try {
    const target = 'https://api.example.com/x402';
    const get = await probeMethod(target, 'GET', 5000, publicDns);
    const head = await probeMethod(target, 'HEAD', 5000, publicDns);
    assert.deepEqual(f.methods, ['GET', 'HEAD'], 'a GET then a HEAD were actually sent');
    assert.equal(get.httpStatus, 402);
    assert.equal(head.httpStatus, 200);
    assert.equal(head.contentType, 'application/json', 'probeMethod captured the HEAD content-type');
    assert.equal(head.contentLength, '512', 'probeMethod captured the HEAD content-length');
    const r = classifyHeadAudit(target, get, head);
    assert.equal(r.verdict, 'served-unpaid');
    assert.equal(r.headContentLength, '512');
  } finally {
    f.restore();
  }
});

test('probeMethod on a well-behaved endpoint: HEAD also 402, no flag', async () => {
  const f = fakeFetch({ GET: 402, HEAD: 402 });
  try {
    const target = 'https://api.example.com/x402';
    const get = await probeMethod(target, 'GET', 5000, publicDns);
    const head = await probeMethod(target, 'HEAD', 5000, publicDns);
    assert.equal(classifyHeadAudit(target, get, head).verdict, 'asks-payment');
  } finally {
    f.restore();
  }
});
