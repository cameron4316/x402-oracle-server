// A plain status page for the service: GET /status (HTML) and GET /status.json (machine-readable).
//
// It reports what can be checked honestly from one small server: is the API up, is the monitor still
// writing observations, is signing on, how many endpoints are watched, and any incidents the operator
// has recorded. It does NOT promise uptime; the service runs on one server with one maintainer, and
// the terms say so. Free and read-only. Assembly is pure (buildStatus); IO is collectStatus.
import { createHash } from 'node:crypto';
import { open, readFile } from 'node:fs/promises';
import { esc, when } from './report-page.js';

const SITE_URL = 'https://hosannaith.com';
const API_URL = 'https://api.hosannaith.com';
const REPO_URL = 'https://github.com/cameron4316/x402-oracle-server';

// The monitor is "writing" if its newest observation is recent. Rounds take a while on a small box,
// so the threshold is generous: a real stall is minutes of silence, not one slow round.
export const MONITOR_STALE_AFTER_MS = 15 * 60 * 1000;
// The signed chain digest is produced daily (cron). More than two days without a fresh one means the
// job has stopped — a reduced state for a service whose point is a tamper-evident, pinned history.
export const DIGEST_STALE_AFTER_MS = 48 * 60 * 60 * 1000;

export interface Incident {
  date: string;
  title: string;
  status: string; // resolved | monitoring | investigating (free text, shown as given)
  summary?: string;
  url?: string;
}

export interface StatusInput {
  now: number;
  network: string;
  apiUptimeSeconds: number;
  signingKid: string | null;
  targetsMonitored: number;
  latestObservationAt: string | null;
  incidents: Incident[];
  // The newest signed chain digest, read from latest.json (its generated_at and head seq), or null
  // when none has been produced yet.
  digest: { signedAt: string; headSeq: number } | null;
}

export interface Status {
  service: 'hosannaith';
  // 'operational' only when every checked component is healthy. 'degraded' when any is not — the
  // monitor has gone quiet, or results are being served unsigned. `degraded` lists the reasons so a
  // consumer need not re-derive them, and the page never claims more than it actually checks.
  status: 'operational' | 'degraded';
  degraded: string[];
  time: string;
  network: string;
  api: { up: true; uptimeSeconds: number };
  monitor: { healthy: boolean; targetsMonitored: number; latestObservationAt: string | null; secondsSinceLatest: number | null };
  signing: { enabled: boolean; kid: string | null };
  // The freshness of the signed chain digest. `stale` is true when signing is on but no digest has
  // been produced, or the newest is over DIGEST_STALE_AFTER_MS old — which also makes the whole
  // status degraded, so a stopped digest job is visible without reading the chain-digests directory.
  digest: { present: boolean; signedAt: string | null; headSeq: number | null; ageSeconds: number | null; stale: boolean };
  incidents: Incident[];
  links: Record<string, string>;
}

/** The status object, from already-collected inputs. Pure. */
export function buildStatus(input: StatusInput): Status {
  const latestMs = input.latestObservationAt ? Date.parse(input.latestObservationAt) : NaN;
  const secondsSinceLatest = Number.isFinite(latestMs) ? Math.max(0, Math.round((input.now - latestMs) / 1000)) : null;
  const healthy = secondsSinceLatest !== null && input.now - latestMs <= MONITOR_STALE_AFTER_MS;
  const signingOn = input.signingKid !== null;
  // Only the components this page actually checks, each stated plainly. Signing counts: unsigned
  // results cannot be independently verified, which for this service is a reduced state, not a
  // detail. The API is always up here — it is serving this page.
  // Digest freshness. Only meaningful when signing is on: an unsigned service has no digest by
  // design, and the 'unsigned' reason below already covers that, so don't also complain about a
  // missing digest. A present-but-unparseable timestamp is treated as stale (freshness can't be
  // confirmed).
  const d = input.digest;
  const digestAgeMs = d ? input.now - Date.parse(d.signedAt) : null;
  const digestAgeValid = digestAgeMs !== null && Number.isFinite(digestAgeMs);
  const digestStale = signingOn && (!d || !digestAgeValid || digestAgeMs > DIGEST_STALE_AFTER_MS);

  const degraded: string[] = [];
  if (!healthy) degraded.push('the monitor has not recorded an observation recently');
  if (!signingOn) degraded.push('results are being served unsigned');
  if (digestStale) degraded.push(!d ? 'no signed chain digest has been produced' : 'the signed chain digest is stale (over 48 hours old)');
  return {
    service: 'hosannaith',
    status: degraded.length === 0 ? 'operational' : 'degraded',
    degraded,
    time: new Date(input.now).toISOString(),
    network: input.network,
    api: { up: true, uptimeSeconds: Math.round(input.apiUptimeSeconds) },
    monitor: { healthy, targetsMonitored: input.targetsMonitored, latestObservationAt: input.latestObservationAt, secondsSinceLatest },
    signing: { enabled: signingOn, kid: input.signingKid },
    digest: {
      present: d !== null,
      signedAt: d ? d.signedAt : null,
      headSeq: d ? d.headSeq : null,
      ageSeconds: digestAgeValid ? Math.max(0, Math.round((digestAgeMs as number) / 1000)) : null,
      stale: digestStale,
    },
    incidents: input.incidents,
    links: {
      site: SITE_URL,
      reports: `${API_URL}/reports`,
      keys: `${API_URL}/.well-known/hosannaith-keys.json`,
      security: `${API_URL}/.well-known/security.txt`,
      terms: `${API_URL}/terms`,
      source: REPO_URL,
    },
  };
}

// --- HTML ---

const STYLE = `
:root { color-scheme: dark; --bg: #0B0908; --panel: #151210; --line: #332D27; --ink: #F7F3EC;
  --soft: #BDB3A4; --gold: #D9B44A; --mark: #B8192F; --good: #8FD6A0; --warn: #F0C36A; }
* { box-sizing: border-box; }
body { margin: 0; background: var(--bg); color: var(--ink);
  font: 16px/1.6 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif; }
main { max-width: 760px; margin: 0 auto; padding: 32px 20px 64px; }
a { color: var(--gold); }
.top { display: flex; justify-content: space-between; align-items: baseline; gap: 16px; flex-wrap: wrap;
  padding-bottom: 16px; border-bottom: 1px solid var(--line); }
.brand { color: var(--mark); font-family: Georgia, "Times New Roman", serif; font-weight: 700; text-decoration: none; font-size: 1.5rem; }
.kind { color: var(--soft); font-size: 0.85rem; letter-spacing: 0.08em; text-transform: uppercase; }
h1 { font-family: Georgia, "Times New Roman", serif; font-size: 2rem; margin: 28px 0 4px; }
h2 { font-family: Georgia, "Times New Roman", serif; font-size: 1.2rem; color: var(--gold); margin: 36px 0 12px; }
.banner { display: flex; align-items: center; gap: 12px; margin: 16px 0 8px; padding: 16px 20px;
  border: 1px solid var(--line); border-radius: 10px; background: var(--panel); font-size: 1.1rem; }
.dot { width: 14px; height: 14px; border-radius: 50%; flex: none; }
.ok .dot { background: var(--good); } .ok { border-color: var(--good); }
.warn .dot { background: var(--warn); } .warn { border-color: var(--warn); }
dl { display: grid; grid-template-columns: repeat(2, 1fr); gap: 12px; margin: 16px 0; }
dl > div { border-top: 1px solid var(--line); padding-top: 8px; }
dt { color: var(--soft); font-size: 0.8rem; }
dd { margin: 0; font-size: 1.1rem; font-weight: 600; }
dd small { display: block; font-size: 0.8rem; font-weight: 400; color: var(--soft); }
code { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 0.92em; }
ul.inc { list-style: none; padding: 0; margin: 0; }
ul.inc li { border-bottom: 1px solid var(--line); padding: 12px 0; }
.soft { color: var(--soft); }
.links { font-size: 0.92rem; display: flex; flex-wrap: wrap; gap: 4px 16px; }
footer { margin-top: 44px; padding-top: 16px; border-top: 1px solid var(--line); color: var(--soft); font-size: 0.9rem; }
@media (max-width: 560px) { dl { grid-template-columns: 1fr; } }
`;

export const STATUS_PAGE_HEADERS: Record<string, string> = {
  'Content-Type': 'text/html; charset=utf-8',
  'Cache-Control': 'public, max-age=30',
  'Content-Security-Policy': [
    "default-src 'none'",
    `style-src 'sha256-${createHash('sha256').update(STYLE, 'utf8').digest('base64')}'`,
    "img-src 'self'",
    "base-uri 'none'",
    "frame-ancestors 'none'",
  ].join('; '),
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
};

function ago(seconds: number | null): string {
  if (seconds === null) return 'no observations yet';
  if (seconds < 90) return `${seconds} seconds ago`;
  if (seconds < 5400) return `${Math.round(seconds / 60)} minutes ago`;
  return `${Math.round(seconds / 3600)} hours ago`;
}

function uptime(seconds: number): string {
  if (seconds < 3600) return `${Math.round(seconds / 60)} min`;
  if (seconds < 172800) return `${Math.round(seconds / 3600)} h`;
  return `${Math.round(seconds / 86400)} days`;
}

export function renderStatusPage(s: Status): string {
  const operational = s.status === 'operational';
  // State exactly what is checked, never a blanket "all systems" claim. When operational, name the
  // three things that are actually true; when degraded, name the problems the service found.
  const banner = operational
    ? 'Operational. The API is up, the monitor is writing observations, and results are signed.'
    : `Degraded. The API is up, but ${s.degraded.join('; ')}.`;
  const incidents = s.incidents
    .map(
      (i) =>
        `<li><strong>${esc(i.title)}</strong> <span class="soft">— ${esc(i.status)}, ${esc(when(i.date, false))}</span>` +
        (i.summary ? `<br>${esc(i.summary)}` : '') +
        (i.url ? ` <a href="${esc(i.url)}">details</a>` : '') +
        `</li>`,
    )
    .join('\n');
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<meta http-equiv="refresh" content="60">
<title>Status | Hosannaith</title>
<meta name="description" content="Live status of the Hosannaith reliability oracle: API, monitoring and signing.">
<meta name="robots" content="noindex">
<style>${STYLE}</style>
</head>
<body>
<main>
<div class="top"><a class="brand" href="${SITE_URL}">Hosannaith</a><span class="kind">Service status</span></div>
<h1>Status</h1>
<div class="banner ${operational ? 'ok' : 'warn'}"><span class="dot"></span>${esc(banner)}</div>
<p class="soft">As of ${esc(when(s.time))}. This page refreshes itself. It reports only what the service can check about itself — the API, the monitor, and signing — and is not a guarantee of future availability. See the <a href="/terms">terms</a>.</p>

<h2>Now</h2>
<dl>
<div><dt>API</dt><dd>Up<small>running ${esc(uptime(s.api.uptimeSeconds))}, ${esc(s.network)}</small></dd></div>
<div><dt>Monitoring</dt><dd>${s.monitor.healthy ? 'Writing' : 'Delayed'}<small>last observation ${esc(ago(s.monitor.secondsSinceLatest))}</small></dd></div>
<div><dt>Endpoints watched</dt><dd>${esc(String(s.monitor.targetsMonitored))}</dd></div>
<div><dt>Signing</dt><dd>${s.signing.enabled ? 'On' : 'Off'}${s.signing.kid ? `<small><code>${esc(s.signing.kid)}</code></small>` : ''}</dd></div>
<div><dt>Signed digest</dt><dd>${s.digest.present ? (s.digest.stale ? 'Stale' : 'Fresh') : 'None'}<small>${s.digest.present ? `head seq ${esc(String(s.digest.headSeq))}, signed ${esc(ago(s.digest.ageSeconds))}` : 'none produced yet'}</small></dd></div>
</dl>

<h2>Incidents</h2>
${s.incidents.length ? `<ul class="inc">\n${incidents}\n</ul>` : '<p class="soft">No incidents recorded.</p>'}

<h2>Machine-readable</h2>
<p class="links"><a href="/status.json">/status.json</a><a href="/health">/health</a><a href="/reports">reports</a><a href="/.well-known/security.txt">security.txt</a></p>

<footer>
<p>Hosannaith, an independent reliability oracle for x402 endpoints. <a href="${SITE_URL}">hosannaith.com</a> · <a href="${REPO_URL}">source</a></p>
</footer>
</main>
</body>
</html>
`;
}

// --- IO ---

/** The newest signed digest's signing time and head seq, from latest.json. Null if none/unreadable. */
export async function latestDigestStatus(path: string): Promise<{ signedAt: string; headSeq: number } | null> {
  let text: string;
  try {
    text = await readFile(path, 'utf8');
  } catch {
    return null; // no digest produced yet
  }
  try {
    const d = JSON.parse(text) as { generated_at?: unknown; head?: { seq?: unknown } };
    const signedAt = typeof d.generated_at === 'string' ? d.generated_at : null;
    const headSeq = d.head && typeof d.head.seq === 'number' ? d.head.seq : null;
    return signedAt !== null && headSeq !== null ? { signedAt, headSeq } : null;
  } catch {
    return null; // malformed digest file
  }
}

/** The timestamp of the newest observation in a JSONL log, read from its tail. Null if none. */
export async function latestObservationAt(path: string, tailBytes = 65536): Promise<string | null> {
  let handle;
  try {
    handle = await open(path, 'r');
  } catch {
    return null;
  }
  try {
    const { size } = await handle.stat();
    if (size === 0) return null;
    const start = Math.max(0, size - tailBytes);
    const { buffer, bytesRead } = await handle.read({ buffer: Buffer.alloc(size - start), position: start });
    const text = buffer.toString('utf8', 0, bytesRead);
    const lines = text.split('\n').filter((l) => l.trim().length > 0);
    for (let i = lines.length - 1; i >= 0; i--) {
      try {
        const at = (JSON.parse(lines[i]) as { at?: unknown }).at;
        if (typeof at === 'string') return at;
      } catch {
        // a partial first line (the tail cut it): keep going upward
      }
    }
    return null;
  } finally {
    await handle.close();
  }
}

const isIncident = (v: unknown): v is Incident =>
  !!v && typeof v === 'object' && typeof (v as Incident).date === 'string' && typeof (v as Incident).title === 'string' && typeof (v as Incident).status === 'string';

/** Incidents the operator has recorded, newest first. Missing or malformed file means none. */
export async function loadIncidents(path: string): Promise<Incident[]> {
  let raw: string;
  try {
    raw = await readFile(path, 'utf8');
  } catch {
    return [];
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter(isIncident)
      // Only an https:// link is kept. The incidents file is operator-controlled, but a bad or
      // copy-pasted value (http://, or a javascript:/data: scheme) must never become a live link on
      // the status page; drop the url rather than render something unsafe.
      .map((i) => ({ date: i.date, title: i.title, status: i.status, ...(typeof i.summary === 'string' ? { summary: i.summary } : {}), ...(typeof i.url === 'string' && /^https:\/\//i.test(i.url) ? { url: i.url } : {}) }))
      .sort((a, b) => b.date.localeCompare(a.date));
  } catch {
    return [];
  }
}
