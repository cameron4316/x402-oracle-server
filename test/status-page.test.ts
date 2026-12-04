// src/status-page.ts: the status object from inputs, the rendered page, and the two IO helpers.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  buildStatus,
  DIGEST_STALE_AFTER_MS,
  latestDigestStatus,
  latestObservationAt,
  loadIncidents,
  MONITOR_STALE_AFTER_MS,
  renderStatusPage,
  STATUS_PAGE_HEADERS,
  type StatusInput,
} from '../src/status-page.js';

const now = Date.parse('2026-12-02T18:00:00.000Z');
const base: StatusInput = {
  now,
  network: 'mainnet',
  apiUptimeSeconds: 90_000,
  signingKid: 'tva-5LvOz8DrLJKcj3pYlryzOtKpgAcos-56dyWRA-k',
  targetsMonitored: 83,
  latestObservationAt: new Date(now - 120_000).toISOString(),
  incidents: [],
  digest: { signedAt: new Date(now - 3_600_000).toISOString(), headSeq: 248 }, // signed an hour ago
};
const tmp = () => join(mkdtempSync(join(tmpdir(), 'status-')), 'f');

test('all components healthy is operational; a stale or missing observation is degraded', () => {
  const ok = buildStatus(base);
  assert.equal(ok.status, 'operational');
  assert.deepEqual(ok.degraded, []);
  assert.equal(ok.monitor.healthy, true);
  assert.equal(ok.monitor.secondsSinceLatest, 120);
  assert.equal(ok.api.up, true);
  assert.equal(ok.signing.enabled, true);

  const stale = buildStatus({ ...base, latestObservationAt: new Date(now - MONITOR_STALE_AFTER_MS - 1000).toISOString() });
  assert.equal(stale.status, 'degraded');
  assert.equal(stale.monitor.healthy, false);
  assert.match(stale.degraded.join(' '), /monitor/);

  const none = buildStatus({ ...base, latestObservationAt: null });
  assert.equal(none.status, 'degraded');
  assert.equal(none.monitor.secondsSinceLatest, null);
  // Exactly at the threshold is still healthy.
  assert.equal(buildStatus({ ...base, latestObservationAt: new Date(now - MONITOR_STALE_AFTER_MS).toISOString() }).monitor.healthy, true);
});

test('signing off is degraded, not operational, and says why', () => {
  const s = buildStatus({ ...base, signingKid: null });
  assert.equal(s.signing.enabled, false);
  assert.equal(s.signing.kid, null);
  assert.equal(s.status, 'degraded'); // unsigned results cannot be independently verified
  assert.match(s.degraded.join(' '), /unsigned/);
});

test('a fresh digest is reported and does not degrade; the fields are surfaced', () => {
  const s = buildStatus(base);
  assert.equal(s.digest.present, true);
  assert.equal(s.digest.stale, false);
  assert.equal(s.digest.headSeq, 248);
  assert.equal(s.digest.ageSeconds, 3600);
  assert.deepEqual(s.degraded, []);
});

test('a missing or stale digest degrades the status (when signing is on) and says which', () => {
  // No digest produced yet.
  const none = buildStatus({ ...base, digest: null });
  assert.equal(none.digest.present, false);
  assert.equal(none.digest.stale, true);
  assert.equal(none.status, 'degraded');
  assert.match(none.degraded.join(' '), /no signed chain digest/);

  // A digest older than 48h.
  const stale = buildStatus({ ...base, digest: { signedAt: new Date(now - DIGEST_STALE_AFTER_MS - 1000).toISOString(), headSeq: 248 } });
  assert.equal(stale.digest.stale, true);
  assert.equal(stale.status, 'degraded');
  assert.match(stale.degraded.join(' '), /stale/);

  // Exactly at the threshold is still fresh.
  assert.equal(buildStatus({ ...base, digest: { signedAt: new Date(now - DIGEST_STALE_AFTER_MS).toISOString(), headSeq: 1 } }).digest.stale, false);
});

test('a missing digest is NOT a separate reason when signing is off (no double-degrade)', () => {
  const s = buildStatus({ ...base, signingKid: null, digest: null });
  assert.equal(s.status, 'degraded');
  // Only the unsigned reason — the missing digest is expected when signing is off.
  assert.match(s.degraded.join(' '), /unsigned/);
  assert.doesNotMatch(s.degraded.join(' '), /chain digest/);
  assert.equal(s.digest.stale, false); // staleness only applies when signing is on
});

test('the page renders the banner, counts, and incidents, and escapes incident text', () => {
  const s = buildStatus({
    ...base,
    incidents: [{ date: '2026-12-02', title: 'HEAD bypass <fixed>', status: 'resolved', summary: 'A & B', url: 'https://example.com/n' }],
  });
  const html = renderStatusPage(s);
  assert.match(html, /Operational\. The API is up, the monitor is writing observations, and results are signed\./);
  assert.doesNotMatch(html, /All systems operational/);
  assert.match(html, /83/);
  assert.match(html, /Signed digest/);
  assert.match(html, /head seq 248/);
  assert.match(html, /HEAD bypass &lt;fixed&gt;/);
  assert.match(html, /A &amp; B/);
  assert.ok(html.includes('<meta name="robots" content="noindex">'));
  assert.ok(html.includes('<meta http-equiv="refresh" content="60">'));
  assert.doesNotMatch(html, /<script/i);
  // CSP allows exactly the page's own <style>, by hash.
  const style = html.slice(html.indexOf('<style>') + 7, html.indexOf('</style>'));
  const hash = `'sha256-${createHash('sha256').update(style, 'utf8').digest('base64')}'`;
  assert.ok(STATUS_PAGE_HEADERS['Content-Security-Policy'].includes(`style-src ${hash}`));
  assert.match(STATUS_PAGE_HEADERS['Content-Security-Policy'], /^default-src 'none'/);
});

test('a delayed monitor shows the degraded banner naming the reason', () => {
  const html = renderStatusPage(buildStatus({ ...base, latestObservationAt: null }));
  assert.match(html, /Degraded\. The API is up, but/);
  assert.match(html, /monitor has not recorded an observation recently/);
  assert.match(html, /no observations yet/);
});

test('signing off shows the degraded banner naming unsigned results', () => {
  const html = renderStatusPage(buildStatus({ ...base, signingKid: null }));
  assert.match(html, /Degraded\. The API is up, but/);
  assert.match(html, /results are being served unsigned/);
});

test('latestDigestStatus reads generated_at and head seq, and is null when missing or malformed', async () => {
  const file = tmp();
  writeFileSync(file, JSON.stringify({ type: 'hosannaith.observation-chain-digest', head: { seq: 248, hash: 'h' }, generated_at: '2026-12-03T04:00:00.000Z', signature: 'x' }));
  assert.deepEqual(await latestDigestStatus(file), { signedAt: '2026-12-03T04:00:00.000Z', headSeq: 248 });

  assert.equal(await latestDigestStatus(join(mkdtempSync(join(tmpdir(), 'status-')), 'missing.json')), null);

  const bad = tmp();
  writeFileSync(bad, '{ not json');
  assert.equal(await latestDigestStatus(bad), null);

  const partial = tmp();
  writeFileSync(partial, JSON.stringify({ head: { seq: 1 } })); // no generated_at
  assert.equal(await latestDigestStatus(partial), null);
});

test('latestObservationAt reads the last timestamp from the tail, even when the window cuts a line', async () => {
  const file = tmp();
  const lines = Array.from({ length: 50 }, (_, i) => JSON.stringify({ target: `https://e${i}.example/x`.padEnd(60, 'x'), at: `2026-12-02T10:${String(i).padStart(2, '0')}:00.000Z` }));
  writeFileSync(file, lines.join('\n') + '\n');
  // A small tail window begins part-way through a line; the partial first line must be skipped.
  assert.equal(await latestObservationAt(file, 200), '2026-12-02T10:49:00.000Z');
  assert.equal(await latestObservationAt(file), '2026-12-02T10:49:00.000Z');
});

test('latestObservationAt is null for an empty or missing file', async () => {
  const file = tmp();
  writeFileSync(file, '');
  assert.equal(await latestObservationAt(file), null);
  assert.equal(await latestObservationAt(join(tmpdir(), 'no-such-' + Date.now(), 'x')), null);
});

test('loadIncidents reads valid entries newest first, and never breaks on bad input', async () => {
  const file = tmp();
  writeFileSync(file, JSON.stringify([
    { date: '2026-11-01', title: 'Older', status: 'resolved' },
    { date: '2026-12-02', title: 'Newer', status: 'resolved', summary: 'x', url: 'https://e/x' },
    { title: 'no date' }, // dropped: not a valid incident
    42,
  ]));
  const got = await loadIncidents(file);
  assert.deepEqual(got.map((i) => i.title), ['Newer', 'Older']);
  assert.equal(got[0].summary, 'x');
  assert.equal(got[0].url, 'https://e/x');

  // Only https links survive: a non-https url is dropped rather than rendered on the page.
  const scheme = tmp();
  writeFileSync(scheme, JSON.stringify([
    { date: '2026-12-02', title: 'http', status: 'resolved', url: 'http://e/x' },
    { date: '2026-12-01', title: 'js', status: 'resolved', url: 'javascript:alert(1)' },
    { date: '2026-11-30', title: 'ok', status: 'resolved', url: 'https://e/y' },
  ]));
  const kept = await loadIncidents(scheme);
  assert.equal(kept.find((i) => i.title === 'http')?.url, undefined);
  assert.equal(kept.find((i) => i.title === 'js')?.url, undefined);
  assert.equal(kept.find((i) => i.title === 'ok')?.url, 'https://e/y');

  const bad = tmp();
  writeFileSync(bad, '{ not json');
  assert.deepEqual(await loadIncidents(bad), []);
  writeFileSync(bad, JSON.stringify({ not: 'an array' }));
  assert.deepEqual(await loadIncidents(bad), []);
  assert.deepEqual(await loadIncidents(join(tmpdir(), 'missing-' + Date.now())), []);
});
