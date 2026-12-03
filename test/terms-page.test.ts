// src/terms-page.ts: the terms render and plain-text form.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { renderTermsPage, termsText, TERMS_PAGE_HEADERS, TERMS_UPDATED, TERMS_VERSION } from '../src/terms-page.js';

test('the terms page states its version, the key honest points, and loads nothing external', () => {
  const html = renderTermsPage();
  assert.ok(html.includes(TERMS_VERSION) && html.includes(TERMS_UPDATED));
  assert.match(html, /measurement at the stated time, not a guarantee/);
  assert.match(html, /without warranties of any kind/);
  assert.match(html, /no uptime guarantee/);
  assert.match(html, /receive-only/);
  // In force from the stated date, acceptance by use.
  assert.match(html, /in force from/);
  assert.match(html, /you accept the version in force at the time of use/);
  // A real refund route, not just "not refundable".
  assert.match(html, /refunded to the paying address/);
  // A what-we-record section, honest about the full audit line (second review):
  assert.match(html, /What we record/);
  assert.match(html, /the endpoint asked about \(without its query string\)/);
  assert.match(html, /paying address, transaction, and network/);
  assert.match(html, /not on-chain/); // which endpoint an address checked is kept by the service
  assert.match(html, /access log, which includes callers’ network addresses, for about two weeks/);
  assert.match(html, /does not record payment payloads, query strings/);
  // Acceptable use must not forbid the product itself: checking a public endpoint you do not own.
  assert.match(html, /publicly offered for use/);
  assert.doesNotMatch(html, /probe endpoints you are not authorised to test/);
  assert.doesNotMatch(html, /<script/i);
  // Only this page's own <style>, by hash.
  const style = html.slice(html.indexOf('<style>') + 7, html.indexOf('</style>'));
  const hash = `'sha256-${createHash('sha256').update(style, 'utf8').digest('base64')}'`;
  assert.ok(TERMS_PAGE_HEADERS['Content-Security-Policy'].includes(`style-src ${hash}`));
  assert.match(TERMS_PAGE_HEADERS['Content-Security-Policy'], /^default-src 'none'/);
});

test('the plain-text terms carry the same version and headings', () => {
  const text = termsText();
  assert.ok(text.includes(`Version ${TERMS_VERSION}`)); // exact substring: no regex to escape
  assert.match(text, /WHAT A SCORE IS, AND IS NOT/);
  assert.match(text, /NO WARRANTY/);
  assert.ok(!text.includes('<')); // genuinely plain text
});
