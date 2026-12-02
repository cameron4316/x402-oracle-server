// Which URLs Hosannaith will probe and enroll for monitoring.
//
// A target is fetched from our own servers (once inline for a new single-target check, then by the
// monitor every few minutes), so a caller must not be able to point it at our own machine or a
// private network: loopback, private, link-local (incl. cloud metadata at 169.254.169.254),
// carrier-grade NAT, multicast and reserved ranges, and internal-only host names are refused.
// Checked BEFORE payment on both the HTTP API and the remote MCP server, so nobody pays for a target
// we will not probe.
//
// Validation only: an accepted target is kept exactly as sent (trimmed), because existing history
// is keyed by that string; normalizing it would split an endpoint's history in two.
//
// A public host name that resolves (or redirects) to a refused address is caught at probe time:
// probe() in monitor.ts resolves every hop with isRefusedAddress() and follows redirects itself.
//
// "Our own machine" includes its PUBLIC addresses. A private-range list alone does not cover them,
// and a probe sent to the server's own public IP reaches whatever listens locally on any port. So
// every address on a local network interface is refused as well (plus any listed in OWN_ADDRESSES,
// for an address that is routed to this machine without being on an interface).
import { BlockList, isIP } from 'node:net';
import { networkInterfaces } from 'node:os';

export const MAX_TARGET_LENGTH = 2048;

const blocked = new BlockList();
for (const [net, prefix] of [
  ['0.0.0.0', 8], // "this" network
  ['10.0.0.0', 8], // private
  ['100.64.0.0', 10], // carrier-grade NAT
  ['127.0.0.0', 8], // loopback
  ['169.254.0.0', 16], // link-local, cloud metadata
  ['172.16.0.0', 12], // private
  ['192.0.0.0', 24], // IETF protocol assignments
  ['192.0.2.0', 24], // documentation
  ['192.168.0.0', 16], // private
  ['198.18.0.0', 15], // benchmarking
  ['198.51.100.0', 24], // documentation
  ['203.0.113.0', 24], // documentation
  ['224.0.0.0', 4], // multicast
  ['240.0.0.0', 4], // reserved, broadcast
] as const) {
  blocked.addSubnet(net, prefix, 'ipv4');
}
for (const [net, prefix] of [
  ['::', 128], // unspecified
  ['::1', 128], // loopback
  ['::ffff:0:0:0', 96], // IPv4-translated (embeds IPv4)
  ['64:ff9b::', 96], // NAT64 (embeds IPv4)
  ['64:ff9b:1::', 48], // local-use NAT64 (embeds IPv4)
  ['2001::', 23], // IETF protocol assignments, incl. Teredo (embeds IPv4)
  ['2002::', 16], // 6to4 (embeds IPv4)
  ['100::', 64], // discard
  ['2001:db8::', 32], // documentation
  ['fc00::', 7], // unique local
  ['fe80::', 10], // link-local
  ['ff00::', 8], // multicast
] as const) {
  blocked.addSubnet(net, prefix, 'ipv6');
}

const INTERNAL_NAME = /(^|\.)(localhost|local|internal|intranet|lan|home\.arpa)$/i;

export type TargetCheck = { ok: true; target: string } | { ok: false; target: string; reason: string };

// --- this machine's own addresses

/** One spelling per address, so that two spellings of the same address compare equal. */
function canonicalIp(ip: string): string {
  const bare = ip.split('%')[0]; // drop an IPv6 zone id
  if (isIP(bare) !== 6) return bare;
  try {
    return new URL(`http://[${bare}]/`).hostname.slice(1, -1);
  } catch {
    return bare.toLowerCase();
  }
}

const own = new Set<string>();

/** Replaces the set of addresses treated as this machine's own. Called once at load; tests call it too. */
export function setOwnAddresses(addresses: readonly string[]): void {
  own.clear();
  for (const a of addresses) {
    const ip = canonicalIp(a.trim());
    if (isIP(ip)) own.add(ip);
  }
}

/** Every address on a local network interface, plus any in OWN_ADDRESSES (comma separated). */
export function detectOwnAddresses(): string[] {
  const local = Object.values(networkInterfaces()).flatMap((list) => (list ?? []).map((i) => i.address));
  const extra = (process.env.OWN_ADDRESSES ?? '').split(',').map((a) => a.trim()).filter(Boolean);
  return [...local, ...extra];
}
setOwnAddresses(detectOwnAddresses());

type Refusal = 'own' | 'reserved' | null;

function classify(host: string): Refusal {
  const family = isIP(host);
  if (family === 0) return null;
  // A refused range is reported as that (loopback and private addresses are also on local
  // interfaces); "own" is for an address of this machine that the ranges do not cover.
  if (family === 4) return blocked.check(host, 'ipv4') ? 'reserved' : own.has(host) ? 'own' : null;
  // IPv4-mapped / -compatible IPv6 (::ffff:10.0.0.1, ::ffff:a00:1) is checked as the IPv4 inside it.
  const mapped = /^::(ffff:)?(.+)$/i.exec(host);
  if (mapped && mapped[2] !== '1' && mapped[2] !== '') {
    let inner: string | null = null;
    if (isIP(mapped[2]) === 4) inner = mapped[2];
    const hex = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(mapped[2]);
    if (hex) {
      const n = (parseInt(hex[1], 16) << 16) | parseInt(hex[2], 16);
      inner = [n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join('.');
    }
    if (inner !== null) return blocked.check(inner, 'ipv4') ? 'reserved' : own.has(inner) ? 'own' : null;
  }
  return blocked.check(host, 'ipv6') ? 'reserved' : own.has(canonicalIp(host)) ? 'own' : null;
}

/** Whether an IP address (v4 or v6, no brackets) may not be probed: a refused range, or this machine. Non-IPs return false. */
export function isRefusedAddress(ip: string): boolean {
  return classify(ip) !== null;
}

/** Whether an IP address is one of this machine's own. */
export function isOwnAddress(ip: string): boolean {
  return classify(ip) === 'own';
}

/** Whether Hosannaith will probe this URL. Never throws. */
export function checkTarget(raw: unknown): TargetCheck {
  if (typeof raw !== 'string') return { ok: false, target: String(raw), reason: 'target must be a string' };
  const target = raw.trim();
  if (!target) return { ok: false, target, reason: 'target is empty' };
  if (target.length > MAX_TARGET_LENGTH) {
    return { ok: false, target: target.slice(0, 80) + '…', reason: `target is longer than ${MAX_TARGET_LENGTH} characters` };
  }
  let url: URL;
  try {
    url = new URL(target);
  } catch {
    return { ok: false, target, reason: 'target is not an absolute URL' };
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    return { ok: false, target, reason: 'target must be an http or https URL' };
  }
  if (url.username || url.password) return { ok: false, target, reason: 'target must not contain credentials' };
  // WHATWG URL parsing already normalizes IPv4 written as decimal, hex or octal (2130706433 -> 127.0.0.1).
  const host = url.hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (!host) return { ok: false, target, reason: 'target has no host' };
  // An empty label ("a..b", or two dots at the end) is not a host name. Resolvers disagree about
  // what such a name means, so it is refused instead of being left to them.
  if (host.startsWith('.') || host.endsWith('.') || host.includes('..')) {
    return { ok: false, target, reason: 'target host is not a valid host name' };
  }
  if (INTERNAL_NAME.test(host) || (!host.includes('.') && isIP(host) === 0)) {
    return { ok: false, target, reason: 'target host is not a public host name' };
  }
  const refusal = classify(host);
  if (refusal === 'own') return { ok: false, target, reason: 'target points at this service itself' };
  if (refusal === 'reserved') return { ok: false, target, reason: 'target points at a private or reserved address' };
  return { ok: true, target };
}

/**
 * One sentence naming the targets in a batch that will not be probed, or null if all are allowed.
 * Used both before payment and by the paid handler, so the two can never disagree.
 */
export function describeRefusedTargets(targets: readonly unknown[]): string | null {
  return describeRefused(targets.map(checkTarget));
}

/** The same sentence, from checks already made (target-resolve.ts makes them with a name lookup). */
export function describeRefused(checks: readonly TargetCheck[]): string | null {
  const refused = checks.filter((r): r is Extract<TargetCheck, { ok: false }> => !r.ok);
  if (refused.length === 0) return null;
  const shown = refused.slice(0, 5).map((r) => `${r.target} (${r.reason})`).join('; ');
  const more = refused.length > 5 ? `; and ${refused.length - 5} more` : '';
  return `${refused.length} target(s) not accepted: ${shown}${more}.`;
}

/** For callers that have already validated: throws if the target is not allowed. */
export function assertTarget(raw: unknown): string {
  const r = checkTarget(raw);
  if (!r.ok) throw new TargetRejectedError(r.reason);
  return r.target;
}

export class TargetRejectedError extends Error {
  readonly reason: string;
  constructor(reason: string) {
    super(`target rejected: ${reason}`);
    this.reason = reason;
    this.name = 'TargetRejectedError';
  }
}
