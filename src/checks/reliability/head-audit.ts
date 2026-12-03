// Does an x402 endpoint serve its paid GET route to an unpaid HEAD request?
//
// This is the bug that was fixed in Hosannaith itself (a HEAD request answered by the GET handler,
// past a payment gate that did not treat HEAD as GET). Many x402 sellers run the same web frameworks
// and payment middleware, so the same gap is likely elsewhere. This classifies one GET and one HEAD
// observation of the same target; the sweep that collects them is scripts/head-audit.ts.
//
// What a flag does and does NOT mean:
//   - It means: the GET route answered 402 (asking for payment), but a HEAD to the same URL was
//     answered 2xx instead of asking for payment.
//   - It does NOT by itself mean money was lost. A HEAD response has no body, so a score or payload
//     is only actually served if the operator's handler does work before the framework drops the
//     body. Whether it does is not observable from outside. So a flag is a question to the operator,
//     never an accusation.
import type { Observation } from './store.js';

export type HeadVerdict =
  | 'asks-payment' // HEAD also answered 402: no bypass
  | 'served-unpaid' // GET 402 but HEAD 2xx: the flag
  | 'method-rejected' // HEAD answered 405 (or 501): handled deliberately
  | 'not-gated' // GET did not answer 402: this check does not apply (may be POST-gated, or not x402)
  | 'inconclusive'; // could not tell (unreachable, redirect, 4xx/5xx other than above)

export interface HeadAuditResult {
  target: string;
  getStatus: number | null;
  headStatus: number | null; // null when HEAD was not attempted (GET was not 402)
  verdict: HeadVerdict;
  // From the HEAD response, when one was reached without a redirect, sanitized (cleanHeader): control
  // characters removed and length capped, since they come from the audited server. A HEAD has no
  // body, so these are the only evidence of whether the handler did paid work before the framework
  // dropped it: content-length: 0 (or a body-less content-type) points to nothing served; a sizeable
  // length or a JSON content-type points the other way. Diagnostic only — never conclusive on their own.
  headContentType?: string | null;
  headContentLength?: string | null;
  note?: string;
}

const is2xx = (s: number | null): boolean => s !== null && s >= 200 && s < 300;

const MAX_HEADER_CHARS = 100;

/**
 * A response header comes from the audited server and is shown in a terminal and written to JSON, so
 * make it safe first: drop control characters (no escape sequences, no line breaks into the log) and
 * cap the length. Diagnostic hints like `application/json` or `512` are well within the cap.
 */
export function cleanHeader(v: string | null | undefined): string | null {
  if (v == null) return null;
  let out = '';
  for (const ch of v) {
    const c = ch.codePointAt(0);
    if (c !== undefined && c >= 0x20 && c !== 0x7f) out += ch;
    if (out.length >= MAX_HEADER_CHARS) break;
  }
  return out;
}

/**
 * Verdict for a target from its unpaid GET and (when GET was 402) HEAD observations.
 * `head` is null when the sweep did not send a HEAD because GET was not a 402.
 */
export function classifyHeadAudit(target: string, get: Observation, head: Observation | null): HeadAuditResult {
  const getStatus = get.reachable ? get.httpStatus : null;
  if (!get.reachable) {
    return { target, getStatus: null, headStatus: null, verdict: 'inconclusive', note: `GET ${get.error ?? 'unreachable'}` };
  }
  if (get.httpStatus !== 402) {
    return { target, getStatus, headStatus: null, verdict: 'not-gated', note: 'GET did not ask for payment' };
  }
  if (!head) {
    return { target, getStatus, headStatus: null, verdict: 'inconclusive', note: 'HEAD not attempted' };
  }
  const headStatus = head.reachable ? head.httpStatus : null;
  if (!head.reachable) {
    return { target, getStatus, headStatus: null, verdict: 'inconclusive', note: `HEAD ${head.error ?? 'unreachable'}` };
  }
  // A HEAD that followed a redirect is no longer a clean HEAD-vs-GET comparison: the probe follows
  // 303 by downgrading HEAD to GET (monitor.ts), and any redirect means the final response came from
  // a different URL than the gated one. A 2xx here would not be a bypass, so refuse to judge it.
  const headHeaders = { headContentType: cleanHeader(head.contentType), headContentLength: cleanHeader(head.contentLength) };
  if (head.redirects && head.redirects > 0) {
    return { target, getStatus, headStatus, verdict: 'inconclusive', ...headHeaders, note: `HEAD followed ${head.redirects} redirect(s); not comparable` };
  }
  if (head.httpStatus === 402) return { target, getStatus, headStatus, ...headHeaders, verdict: 'asks-payment' };
  if (is2xx(head.httpStatus)) return { target, getStatus, headStatus, ...headHeaders, verdict: 'served-unpaid' };
  if (head.httpStatus === 405 || head.httpStatus === 501) return { target, getStatus, headStatus, ...headHeaders, verdict: 'method-rejected' };
  return { target, getStatus, headStatus, ...headHeaders, verdict: 'inconclusive', note: `HEAD answered ${head.httpStatus}` };
}

export const HEAD_VERDICTS: readonly HeadVerdict[] = ['served-unpaid', 'asks-payment', 'method-rejected', 'not-gated', 'inconclusive'];

/** A one-line human summary of a set of results, flagged verdicts first. */
export function summarizeHeadAudit(results: readonly HeadAuditResult[]): string {
  const counts = new Map<HeadVerdict, number>();
  for (const r of results) counts.set(r.verdict, (counts.get(r.verdict) ?? 0) + 1);
  return HEAD_VERDICTS.map((v) => `${counts.get(v) ?? 0} ${v}`).join(', ');
}
