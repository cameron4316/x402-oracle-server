// The service terms, served at GET /terms (HTML) and GET /terms.txt (plain text).
//
// These are a starting, honest set of terms Cameron controls: conservative, truthful about a
// one-server one-maintainer service, and free of invented legal specifics (no fabricated entity or
// governing law — those are added when Cameron and a lawyer settle them). Edit the SECTIONS below and
// bump TERMS_VERSION / TERMS_UPDATED to revise. Once these are final and stable, each signed result
// can carry a `terms` link to this page (a deliberate, separate change).
import { createHash } from 'node:crypto';
import { esc } from './report-page.js';

const SITE_URL = 'https://hosannaith.com';
const REPO_URL = 'https://github.com/cameron4316/x402-oracle-server';
const CONTACT = 'cameron@hosannaith.com';

export const TERMS_VERSION = '0.1 (draft)';
export const TERMS_UPDATED = '2026-12-02';

interface Section {
  heading: string;
  paragraphs: string[];
}

const SECTIONS: Section[] = [
  {
    heading: 'These terms',
    paragraphs: [
      `This is version ${TERMS_VERSION} of the Hosannaith service terms, in force from ${TERMS_UPDATED}. They apply whenever you use the service — the monitored reports, the paid x402 endpoint, the hosted tool, or the software library. By using the service you accept the version in force at the time of use; if you do not accept these terms, do not use the service.`,
      'These terms may be revised. The version in force and its date are always shown at the top of this page, and a material change will be announced where practical. This is an early version; a formal operating entity and governing law will be stated here once settled.',
    ],
  },
  {
    heading: 'What Hosannaith is',
    paragraphs: [
      'Hosannaith is an independent service that continuously monitors x402 payment endpoints and reports a reliability score and related measurements (uptime, correct payment-required behaviour, and latency). It is offered over the x402 protocol on the Algorand network, and also as a hosted tool and a software library.',
      'Hosannaith is operated by an independent maintainer. It is not affiliated with, and does not act for, any endpoint it measures, the Algorand Foundation, or any facilitator.',
    ],
  },
  {
    heading: 'What a score is, and is not',
    paragraphs: [
      'A score or report is an observational measurement of an endpoint’s past behaviour over a stated time window, as seen from Hosannaith’s own monitoring. It is a measurement at the stated time, not a guarantee, prediction, certification, audit, or endorsement of any endpoint, and not financial, legal, or investment advice.',
      'An endpoint may behave differently after it was measured. A result does not verify that an endpoint delivers what it charges for; it reports whether the endpoint responded and asked for payment correctly. You are responsible for your own decisions about whether to use or pay any endpoint.',
    ],
  },
  {
    heading: 'No warranty',
    paragraphs: [
      'The service is provided “as is” and “as available”, without warranties of any kind, express or implied, including accuracy, completeness, availability, merchantability, or fitness for a particular purpose. To the extent permitted by law, the operator is not liable for any loss arising from use of, or reliance on, the service or its results.',
      'Results are signed so that you can verify they came from Hosannaith and were not altered. Verification confirms origin and integrity; it does not warrant that a measurement is correct.',
    ],
  },
  {
    heading: 'Availability',
    paragraphs: [
      'The service runs on modest infrastructure maintained by one person. There is no uptime guarantee at this time. The current state of the service is shown on the status page, and the monitor is kept running continuously because its observation history cannot be backfilled.',
      'The service, its prices, and these terms may change, pause, or stop. Material changes will be announced where practical. An institutional arrangement with specific service levels can be discussed on request.',
    ],
  },
  {
    heading: 'Payments',
    paragraphs: [
      'Paid requests are settled per request in USDC through the x402 protocol. The receiving address is receive-only; Hosannaith does not take custody of, hold, or transmit your funds beyond settling the fee for a request. A completed paid request is not refundable except where required by law or where the service failed to return a result for a settled payment.',
      `If a payment settled but the service did not return a result, email ${CONTACT} with the paying address and the settlement transaction. Once confirmed against the service’s own records, the fee for that request is refunded to the paying address. There is no account to credit; a refund goes back to the address that paid.`,
      'You are responsible for the wallet and keys you use to pay, and for any network fees.',
    ],
  },
  {
    heading: 'What we record',
    paragraphs: [
      'For every monitored endpoint, Hosannaith keeps an append-only history of its own observations: the time of each check, the HTTP status, whether payment was correctly required, latency, and similar response metadata. This history is the basis of a score and is kept indefinitely because it cannot be backfilled. It records how an endpoint responded, not the contents it serves.',
      'For a paid request, the service records the time, the endpoint asked about (without its query string), and the settlement receipt: paying address, transaction, and network. It does not record payment payloads, query strings, or request and response bodies. Which endpoint a paying address checked is kept by the service and is not on-chain.',
      'Separately, the web server keeps an ordinary access log, which includes callers’ network addresses, for about two weeks before it is rotated away. Hosannaith requires no account and asks for no personal information beyond what an x402 payment itself carries.',
    ],
  },
  {
    heading: 'Acceptable use',
    paragraphs: [
      'Requesting a reliability check causes Hosannaith to make a small number of ordinary, read-only requests to the endpoint you name — the same thing the background monitor does. Use the service only against endpoints that are publicly offered for use, and not against systems that are private, internal, or that you have been asked to stop testing.',
      'Do not use the service to manufacture or inflate transaction volume, to launch a denial-of-service against or otherwise deliberately overload any endpoint or Hosannaith itself, or to break any law. Do not present a Hosannaith score as something it is not, alter a signed result, or imply that Hosannaith endorses an endpoint.',
      'Endpoints measured by Hosannaith are operated by third parties. A score is about an endpoint’s observed behaviour, not about the people or company behind it.',
    ],
  },
  {
    heading: 'Reports about named operators',
    paragraphs: [
      'A published report that names an operator is produced with that operator’s agreement, and the operator may choose which of its endpoints the report covers. The operator cannot change the measured figures. Every endpoint is measured by the same method.',
    ],
  },
  {
    heading: 'Contact',
    paragraphs: [
      `General contact: ${CONTACT}. Security reports: see the security policy and security.txt.`,
    ],
  },
];

/** Plain-text terms (GET /terms.txt). */
export function termsText(): string {
  const lines = [`Hosannaith service terms`, `Version ${TERMS_VERSION}, updated ${TERMS_UPDATED}`, ''];
  for (const s of SECTIONS) {
    lines.push(s.heading.toUpperCase(), ...s.paragraphs, '');
  }
  lines.push(`${SITE_URL} · ${REPO_URL}`);
  return lines.join('\n') + '\n';
}

const STYLE = `
:root { color-scheme: dark; --bg: #0B0908; --panel: #151210; --line: #332D27; --ink: #F7F3EC;
  --soft: #BDB3A4; --gold: #D9B44A; --mark: #B8192F; }
* { box-sizing: border-box; }
body { margin: 0; background: var(--bg); color: var(--ink);
  font: 16px/1.65 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif; }
main { max-width: 720px; margin: 0 auto; padding: 32px 20px 64px; }
a { color: var(--gold); }
.top { display: flex; justify-content: space-between; align-items: baseline; gap: 16px; flex-wrap: wrap;
  padding-bottom: 16px; border-bottom: 1px solid var(--line); }
.brand { color: var(--mark); font-family: Georgia, "Times New Roman", serif; font-weight: 700; text-decoration: none; font-size: 1.5rem; }
.kind { color: var(--soft); font-size: 0.85rem; letter-spacing: 0.08em; text-transform: uppercase; }
h1 { font-family: Georgia, "Times New Roman", serif; font-size: 2rem; margin: 28px 0 4px; }
h2 { font-family: Georgia, "Times New Roman", serif; font-size: 1.2rem; color: var(--gold); margin: 32px 0 10px; }
p { margin: 0 0 12px; }
.soft { color: var(--soft); font-size: 0.92rem; }
footer { margin-top: 44px; padding-top: 16px; border-top: 1px solid var(--line); color: var(--soft); font-size: 0.9rem; }
`;

export const TERMS_PAGE_HEADERS: Record<string, string> = {
  'Content-Type': 'text/html; charset=utf-8',
  'Cache-Control': 'public, max-age=3600',
  'Content-Security-Policy': [
    "default-src 'none'",
    `style-src 'sha256-${createHash('sha256').update(STYLE, 'utf8').digest('base64')}'`,
    "base-uri 'none'",
    "frame-ancestors 'none'",
  ].join('; '),
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
};

export function renderTermsPage(): string {
  const body = SECTIONS.map((s) => `<h2>${esc(s.heading)}</h2>\n${s.paragraphs.map((p) => `<p>${esc(p)}</p>`).join('\n')}`).join('\n');
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>Terms | Hosannaith</title>
<meta name="description" content="Service terms for the Hosannaith reliability oracle.">
<style>${STYLE}</style>
</head>
<body>
<main>
<div class="top"><a class="brand" href="${SITE_URL}">Hosannaith</a><span class="kind">Service terms</span></div>
<h1>Service terms</h1>
<p class="soft">Version ${esc(TERMS_VERSION)}, updated ${esc(TERMS_UPDATED)}. Plain text: <a href="/terms.txt">/terms.txt</a>.</p>
${body}
<footer><p><a href="${SITE_URL}">hosannaith.com</a> · <a href="${REPO_URL}">source</a></p></footer>
</main>
</body>
</html>
`;
}
