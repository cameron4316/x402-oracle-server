// A record of every request to the paid HTTP routes, in data/paid-calls.jsonl: one JSON line each,
// paid or not, whatever the method and however the path was spelled.
//
// Two purposes. It is the record to investigate from (the web server's access log is rotated away
// after two weeks and holds no payment information). And it is a tripwire: a paid route that
// answers below 400 without a successful settlement is marked `served_unpaid` and reported on
// stderr at once. In December 2026 a HEAD request reached the paid check without payment, and
// nothing in this process noticed.
//
// What is NOT recorded: the payment payload (it carries a signed transaction), query strings and
// fragments of target URLs (they can carry tokens), request and response bodies, and the caller's
// network address. The file is bounded and rotated the same way as the MCP call log.
import { stripTarget } from './mcp-audit.js';
import { rawPath } from './paid-route-guard.js';

const MAX_HEADER_BYTES = 16 * 1024;
const MAX_TEXT = 200;
const clip = (s: string) => (s.length > MAX_TEXT ? s.slice(0, MAX_TEXT) + '…' : s);

export interface PaidCallRecord {
  ts: string;
  method: string;
  path: string;
  status: number;
  duration_ms: number;
  payment_presented: boolean;
  target?: string;
  settlement?: { success: boolean; transaction?: string; network?: string; payer?: string; error_reason?: string };
  /** Present, and true, only when a paid route answered below 400 without a successful settlement. */
  served_unpaid?: true;
}

/** Whether a request belongs in this log: any spelling of a path under the paid routes. */
export function isPaidArea(url: string): boolean {
  const path = rawPath(url);
  let decoded = path;
  try {
    decoded = decodeURIComponent(path);
  } catch {
    // not valid percent-encoding: judged as sent
  }
  return /reliability/i.test(decoded);
}

/** The settlement receipt from a PAYMENT-RESPONSE header (base64 JSON), or undefined. Never throws. */
export function decodeSettlement(header: string | null | undefined): PaidCallRecord['settlement'] {
  if (!header || header.length > MAX_HEADER_BYTES) return undefined;
  try {
    const parsed: unknown = JSON.parse(Buffer.from(header, 'base64').toString('utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
    const r = parsed as Record<string, unknown>;
    const text = (v: unknown) => (typeof v === 'string' && v.length > 0 ? clip(v) : undefined);
    return {
      success: r.success === true,
      ...(text(r.transaction) ? { transaction: text(r.transaction) } : {}),
      ...(text(r.network) ? { network: text(r.network) } : {}),
      ...(text(r.payer) ? { payer: text(r.payer) } : {}),
      ...(text(r.errorReason) ? { error_reason: text(r.errorReason) } : {}),
    };
  } catch {
    return undefined;
  }
}

export interface PaidCallInput {
  now: number;
  started: number;
  method: string;
  url: string;
  status: number;
  /** PAYMENT-SIGNATURE or X-PAYMENT on the request. Only its presence is used. */
  paymentHeader: string | null | undefined;
  /** PAYMENT-RESPONSE or X-PAYMENT-RESPONSE on the response. */
  settlementHeader: string | null | undefined;
}

export function describePaidCall(input: PaidCallInput): PaidCallRecord {
  const settlement = decodeSettlement(input.settlementHeader);
  let target: string | undefined;
  try {
    const raw = new URL(input.url, 'http://localhost').searchParams.get('target');
    if (raw !== null) target = stripTarget(raw);
  } catch {
    // no readable query: no target recorded
  }
  const servedUnpaid = input.status < 400 && settlement?.success !== true;
  return {
    ts: new Date(input.now).toISOString(),
    method: clip(input.method),
    path: clip(rawPath(input.url)),
    status: input.status,
    duration_ms: Math.max(0, input.now - input.started),
    payment_presented: typeof input.paymentHeader === 'string' && input.paymentHeader.length > 0,
    ...(target !== undefined ? { target } : {}),
    ...(settlement ? { settlement } : {}),
    ...(servedUnpaid ? { served_unpaid: true as const } : {}),
  };
}
