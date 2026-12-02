// src/status-page.ts: the status object from inputs, the rendered page, and the two IO helpers.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  buildStatus,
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
};
const tmp = () => join(mkdtempSync(join(tmpdir(), 'status-')), 'f');

test('a recent observation is operational; a stale or missing one is monitoring_delayed', () => {
  const ok = buildStatus(base);
  assert.equal(ok.status, 'operational');
  assert.equal(ok.monitor.healthy, true);
  assert.equal(ok.monitor.secondsSinceLatest, 120);
  assert.equal(ok.api.up, true);
  assert.equal(ok.signing.enabled, true);

  const stale = buildStatus({ ...base, latestObservationAt: new Date(now - MONITOR_STALE_AFTER_MS - 1000).toISOString() });
  assert.equal(stale.status, 'monitoring_delayed');
  assert.equal(stale.monitor.healthy, false);

  const none = buildStatus({ ...base, latestObservationAt: null });
  assert.equal(none.status, 'monitoring_delayed');
  assert.equal(none.monitor.secondsSinceLatest, null);
  // Exactly at the threshold is still healthy.
  assert.equal(buildStatus({ ...base, latestObservationAt: new Date(now - MONITOR_STALE_AFTER_MS).toISOString() }).monitor.healthy, true);
});

test('signing off is reported as off, not as an incident', () => {
  const s = buildStatus({ ...base, signingKid: null });
  assert.equal(s.signing.enabled, false);
  assert.equal(s.signing.kid, null);
  assert.equal(s.status, 'operational'); // signing is a config state, not degraded
});

test('the page renders the banner, counts, and incidents, and escapes incident text', () => {
  const s = buildStatus({
    ...base,
    incidents: [{ date: '2026-12-02', title: 'HEAD bypass <fixed>', status: 'resolved', summary: 'A & B', url: 'https://example.com/n' }],
  });
  const html = renderStatusPage(s);
  assert.match(html, /All systems operational\./);
  assert.match(html, /83/);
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

test('a delayed monitor shows the warning banner', () => {
  const html = renderStatusPage(buildStatus({ ...base, latestObservationAt: null }));
  assert.match(html, /Monitoring is delayed/);
  assert.match(html, /no observations yet/);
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

  const bad = tmp();
  writeFileSync(bad, '{ not json');
  assert.deepEqual(await loadIncidents(bad), []);
  writeFileSync(bad, JSON.stringify({ not: 'an array' }));
  assert.deepEqual(await loadIncidents(bad), []);
  assert.deepEqual(await loadIncidents(join(tmpdir(), 'missing-' + Date.now())), []);
});
