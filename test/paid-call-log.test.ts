// src/paid-call-log.ts: what is recorded for a request to the paid routes, and the alarm for a paid
// route answered without a settlement.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AuditLog } from '../src/mcp-audit.js';
import { decodeSettlement, describePaidCall, isPaidArea, type PaidCallRecord } from '../src/paid-call-log.js';

const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64');
const base = { now: 1_800_000_001_500, started: 1_800_000_001_000, paymentHeader: null, settlementHeader: null };
const url = 'http://localhost:4021/reliability?target=' + encodeURIComponent('https://user:pw@api.example.com/x402?key=secret#frag');

test('an unpaid request that gets the 402 is recorded, without the query string of its target', () => {
  const r = describePaidCall({ ...base, method: 'GET', url, status: 402 });
  assert.deepEqual(r, {
    ts: '2027-01-15T08:00:01.500Z',
    method: 'GET',
    path: '/reliability',
    status: 402,
    duration_ms: 500,
    payment_presented: false,
    target: 'https://api.example.com/x402',
  });
  assert.ok(!JSON.stringify(r).includes('secret') && !JSON.stringify(r).includes('pw@'));
});

test('a paid, settled request carries its receipt and raises no alarm', () => {
  const settlementHeader = b64({ success: true, transaction: 'TXID', network: 'algorand:wGHE2Pwdvd7S12BL5FaOP20EGYesN73k', payer: 'PAYERADDRESS' });
  const r = describePaidCall({ ...base, method: 'GET', url, status: 200, paymentHeader: 'eyJ4...', settlementHeader });
  assert.equal(r.payment_presented, true);
  assert.deepEqual(r.settlement, { success: true, transaction: 'TXID', network: 'algorand:wGHE2Pwdvd7S12BL5FaOP20EGYesN73k', payer: 'PAYERADDRESS' });
  assert.equal('served_unpaid' in r, false);
  assert.ok(!JSON.stringify(r).includes('eyJ4'), 'the payment payload is never recorded');
});

test('a paid route answered below 400 without a successful settlement is marked', () => {
  // What December 2026 looked like: HEAD, 200, no payment, no receipt.
  assert.equal(describePaidCall({ ...base, method: 'HEAD', url, status: 200 }).served_unpaid, true);
  // A payment header alone proves nothing.
  assert.equal(describePaidCall({ ...base, method: 'GET', url, status: 200, paymentHeader: 'junk' }).served_unpaid, true);
  // Nor does a receipt that says the settlement failed, or one that cannot be read.
  assert.equal(describePaidCall({ ...base, method: 'GET', url, status: 200, settlementHeader: b64({ success: false, errorReason: 'insufficient_funds' }) }).served_unpaid, true);
  assert.equal(describePaidCall({ ...base, method: 'GET', url, status: 204, settlementHeader: 'not base64 json' }).served_unpaid, true);
  assert.equal(describePaidCall({ ...base, method: 'POST', url: 'http://h/reliability/batch', status: 302 }).served_unpaid, true);
  // Refusals are not served.
  for (const status of [400, 402, 404, 405, 500]) {
    assert.equal('served_unpaid' in describePaidCall({ ...base, method: 'GET', url, status }), false, String(status));
  }
});

test('every spelling of a path under the paid routes is in scope; free routes are not', () => {
  for (const path of ['/reliability', '/reliability/batch', '/reliability/', '//reliability', '/RELIABILITY', '/reliabilit%79', '/x/../reliability', '/reliability%0A', '/reliability%zz']) {
    assert.equal(isPaidArea(`https://api.hosannaith.com${path}?target=x`), true, path);
  }
  for (const path of ['/', '/health', '/reports', '/reports/a-identity-2026-11', '/openapi.json', '/llms.txt', '/.well-known/x402']) {
    assert.equal(isPaidArea(`https://api.hosannaith.com${path}`), false, path);
  }
  // A free path with the word only in its query string is out of scope.
  assert.equal(isPaidArea('https://api.hosannaith.com/health?x=reliability'), false);
});

test('a settlement header is read defensively', () => {
  assert.equal(decodeSettlement(null), undefined);
  assert.equal(decodeSettlement(''), undefined);
  assert.equal(decodeSettlement(b64([1, 2])), undefined);
  assert.equal(decodeSettlement(b64('text')), undefined);
  assert.equal(decodeSettlement('x'.repeat(20_000)), undefined);
  assert.deepEqual(decodeSettlement(b64({ success: 'yes', transaction: 5, payer: 'P'.repeat(500) })), { success: false, payer: 'P'.repeat(200) + '…' });
});

test('records are written one per line by the shared bounded writer', async () => {
  const file = join(mkdtempSync(join(tmpdir(), 'paid-calls-')), 'paid-calls.jsonl');
  const log = new AuditLog<PaidCallRecord>(file);
  log.write(describePaidCall({ ...base, method: 'GET', url, status: 402 }));
  log.write(describePaidCall({ ...base, method: 'HEAD', url, status: 405 }));
  await log.flush();
  const lines = readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as PaidCallRecord);
  assert.deepEqual(lines.map((l) => `${l.method} ${l.status}`), ['GET 402', 'HEAD 405']);
});
