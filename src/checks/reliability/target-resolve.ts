// The target rules (target-url.ts) applied to what a host name currently resolves to.
//
// Used before a target is ENROLLED for monitoring. Without it, a name that resolves to a private
// address, or to this machine, passes the rules that only read the URL, gets enrolled, and is then
// refused by the probe on every round for ever.
//
// A name that does not resolve, or a resolver that does not answer in time, is NOT refused here: an
// endpoint whose name has stopped resolving is down, and that is a result worth reporting. This is
// also not what protects a probe's connection; probe() checks again and pins what it checked.
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { checkTarget, describeRefused, isOwnAddress, isRefusedAddress, type TargetCheck } from './target-url.js';

/** Resolves a host name to its addresses (tests pass their own). */
export type Resolver = (host: string) => Promise<Array<{ address: string }>>;
export const systemResolver: Resolver = (host) => lookup(host, { all: true, verbatim: true });

export const RESOLVE_TIMEOUT_MS = 3000;
const CONCURRENT_LOOKUPS = 10;

export async function checkTargetResolved(raw: unknown, resolve: Resolver = systemResolver, timeoutMs = RESOLVE_TIMEOUT_MS): Promise<TargetCheck> {
  const checked = checkTarget(raw);
  if (!checked.ok) return checked;
  const { target } = checked;
  const host = new URL(target).hostname.replace(/^\[|\]$/g, '');
  if (isIP(host)) return checked; // a literal address was judged by checkTarget
  let timer: NodeJS.Timeout | undefined;
  let addresses: Array<{ address: string }>;
  try {
    addresses = await Promise.race([
      resolve(host),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('lookup timed out')), timeoutMs);
      }),
    ]);
  } catch {
    return checked; // does not resolve, or too slow: not a refusal (see above)
  } finally {
    clearTimeout(timer);
  }
  if (addresses.some((a) => isOwnAddress(a.address))) return { ok: false, target, reason: 'target host resolves to this service itself' };
  if (addresses.some((a) => isRefusedAddress(a.address))) return { ok: false, target, reason: 'target host resolves to a private or reserved address' };
  return checked;
}

/** One sentence naming the targets that will not be probed, or null. A few lookups at a time. */
export async function describeRefusedTargetsResolved(targets: readonly unknown[], resolve: Resolver = systemResolver, timeoutMs = RESOLVE_TIMEOUT_MS): Promise<string | null> {
  const checks: TargetCheck[] = new Array(targets.length);
  let next = 0;
  const worker = async () => {
    while (next < targets.length) {
      const i = next++;
      checks[i] = await checkTargetResolved(targets[i], resolve, timeoutMs);
    }
  };
  await Promise.all(Array.from({ length: Math.min(CONCURRENT_LOOKUPS, targets.length) }, worker));
  return describeRefused(checks);
}
