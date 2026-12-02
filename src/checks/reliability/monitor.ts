import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { failHost, pinHost, pinnedDispatcher } from './pinned-fetch.js';
import type { Observation, ObservationStore } from './store.js';
import { checkTarget, isOwnAddress, isRefusedAddress } from './target-url.js';
import { DAY_MS, isExpired, note, reconcile, standing, type TargetStates } from './target-lifecycle.js';
import { ChainedObservationStore } from './chain-store.js';
import { decodePaymentRequiredHeader, summarizeRequirements } from './x402-network.js';

type ProbeMethod = 'GET' | 'POST';
// Most x402 resources are GET, but many only serve POST and would answer a GET with 404/405 —
// scoring those as "no payment demanded" would be wrong. So probe GET first; if it doesn't return
// a 402, try POST. A healthy x402 endpoint answers an unpaid request with 402 on the method it
// serves. We never send a request body, so a well-gated endpoint returns 402 before doing any work.
const PROBE_METHODS: ProbeMethod[] = ['GET', 'POST'];

// Redirects are followed by hand (same rules as fetch: 303, and 301/302 after a POST, continue as
// GET) so that every hop can be checked: a public endpoint must not be able to bounce a probe to our
// own machine or a private network, and neither may a host name that resolves to one. Each hop then
// connects only to the addresses that were checked (pinned-fetch.ts), so a DNS answer that changes
// between the check and the connection cannot redirect it either.
const MAX_REDIRECTS = 10;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
// x402 v1 puts the payment requirements in a JSON body; only this much of it is read.
const MAX_V1_BODY_BYTES = 64 * 1024;

class RefusedHopError extends Error {}

/** Resolves a host name to its addresses (tests pass their own). */
export type Resolver = (host: string) => Promise<Array<{ address: string }>>;
const systemResolver: Resolver = (host) => lookup(host, { all: true, verbatim: true });

/**
 * Refuses a URL the target rules reject, or whose host currently resolves to a refused address.
 * Otherwise records the checked addresses, which are then the only ones the hop can connect to.
 */
async function assertProbeable(url: string, resolve: Resolver, signal: AbortSignal): Promise<void> {
  const checked = checkTarget(url);
  if (!checked.ok) throw new RefusedHopError(`refused: ${checked.reason}`);
  // Exactly the name the connection will look up (no brackets: a literal address is never looked up).
  const host = new URL(url).hostname.replace(/^\[|\]$/g, '');
  if (isIP(host)) return; // literal addresses were already checked above
  let addresses: Array<{ address: string }>;
  try {
    // The probe's timeout covers resolution too: a slow resolver must not hold a tick past it.
    addresses = await Promise.race([
      resolve(host),
      new Promise<never>((_, reject) => {
        if (signal.aborted) reject(signal.reason);
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      }),
    ]);
  } catch (err) {
    // Timed out: abort, as always. Unresolvable: fetch still runs and fails with this same DNS
    // error, as it always has, because the connection is given the error instead of an address.
    signal.throwIfAborted();
    failHost(host, err instanceof Error ? err : new Error(String(err)));
    return;
  }
  if (addresses.some((a) => isRefusedAddress(a.address))) {
    const toSelf = addresses.some((a) => isOwnAddress(a.address));
    const refusal = new RefusedHopError(toSelf ? 'refused: host resolves to this service itself' : 'refused: host resolves to a private or reserved address');
    failHost(host, refusal);
    throw refusal;
  }
  pinHost(host, addresses);
}

async function readCapped(res: Response, max: number): Promise<string | null> {
  if (!res.body) return null;
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > max) return null;
      chunks.push(value);
    }
  } finally {
    void reader.cancel().catch(() => {});
  }
  return Buffer.concat(chunks).toString('utf8');
}

/** What a 402 said about payment: v2 PAYMENT-REQUIRED header first, then a v1 JSON body. */
async function paymentRequirements(res: Response) {
  let summary = summarizeRequirements(decodePaymentRequiredHeader(res.headers.get('payment-required')));
  if (!summary.parsed && /json/i.test(res.headers.get('content-type') ?? '')) {
    const text = await readCapped(res, MAX_V1_BODY_BYTES);
    if (text) {
      try {
        summary = summarizeRequirements(JSON.parse(text));
      } catch {
        // not JSON after all: stays unparsed
      }
    }
  }
  return {
    paymentRequiredParsed: summary.parsed,
    x402Version: summary.x402Version,
    acceptedNetworks: summary.acceptedNetworks,
    hasBazaarExtension: summary.hasBazaarExtension,
  };
}

async function probeOnce(
  target: string,
  method: ProbeMethod | 'HEAD',
  timeoutMs: number,
  resolve: Resolver,
  dispatcher: object,
  captureHeaders = false,
): Promise<Observation> {
  const at = new Date().toISOString();
  // Latency counts only time spent in fetch (every hop), not our own DNS checks, so it stays
  // comparable with observations recorded before redirects were followed by hand.
  let latencyMs = 0;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let url = target;
  let currentMethod: ProbeMethod | 'HEAD' = method;
  let redirects = 0;
  try {
    for (;;) {
      await assertProbeable(url, resolve, controller.signal);
      controller.signal.throwIfAborted();
      const hopStarted = Date.now();
      // `dispatcher` makes this connection use only the addresses assertProbeable just checked.
      const res = await fetch(url, { method: currentMethod, redirect: 'manual', signal: controller.signal, dispatcher } as RequestInit);
      latencyMs += Date.now() - hopStarted;
      const location = res.headers.get('location');
      if (REDIRECT_STATUSES.has(res.status) && location) {
        void res.body?.cancel().catch(() => {});
        if (++redirects > MAX_REDIRECTS) throw new Error('too many redirects');
        url = new URL(location, url).href;
        if (res.status === 303 || ((res.status === 301 || res.status === 302) && currentMethod === 'POST')) {
          currentMethod = 'GET';
        }
        continue;
      }
      const extra = res.status === 402 ? await paymentRequirements(res) : {};
      // Only the read-only HEAD-bypass audit asks for these (head-audit.ts): they let an operator
      // judge whether a HEAD that answered 2xx would have carried a body. The monitor never captures
      // them, so a monitor observation's shape is unchanged.
      const captured = captureHeaders
        ? { contentType: res.headers.get('content-type'), contentLength: res.headers.get('content-length') }
        : {};
      void res.body?.cancel().catch(() => {});
      return {
        target,
        at,
        reachable: true,
        httpStatus: res.status,
        demandedPayment: res.status === 402,
        latencyMs,
        ...extra,
        ...captured,
        ...(redirects > 0 ? { redirects } : {}),
      };
    }
  } catch (err) {
    return {
      target,
      at,
      reachable: false,
      httpStatus: null,
      demandedPayment: false,
      latencyMs: null,
      error: err instanceof Error ? err.message : String(err),
    };
  } finally {
    clearTimeout(timer);
  }
}

// Probe an x402 endpoint WITHOUT paying. Tries GET, then POST only if GET didn't yield a 402
// (so GET endpoints cost exactly one request). Returns the attempt that correctly demanded
// payment; otherwise the most informative attempt (preferring a reachable one).
//
// Rejects (records nothing) only if connections cannot be pinned to checked addresses in this
// process: see pinned-fetch.ts. Every other failure is an observation.
export async function probe(target: string, timeoutMs = 10_000, resolve: Resolver = systemResolver): Promise<Observation> {
  const dispatcher = await pinnedDispatcher();
  let fallback: Observation | null = null;
  for (const method of PROBE_METHODS) {
    const obs = await probeOnce(target, method, timeoutMs, resolve, dispatcher);
    if (obs.demandedPayment) return obs;
    if (obs.error?.startsWith('refused:')) return obs; // same answer for any method
    if (!fallback || (obs.reachable && !fallback.reachable)) fallback = obs;
  }
  return fallback!;
}

// One unpaid probe with a single, caller-chosen method (e.g. HEAD), through the same pinned-address
// safety as probe(). For read-only diagnostics such as the HEAD-bypass audit (head-audit.ts), never
// the monitor's own rounds. Writes nothing; records nothing.
export async function probeMethod(
  target: string,
  method: 'GET' | 'HEAD',
  timeoutMs = 10_000,
  resolve: Resolver = systemResolver,
): Promise<Observation> {
  return probeOnce(target, method, timeoutMs, resolve, await pinnedDispatcher(), true);
}

// Time kept free at the end of a round: a probe that has started can take two timeouts (one per
// method), and it must be finished before the next round is due.
const ROUND_RESERVE_MS = 25_000;

const hostnameOf = (target: string): string => {
  try {
    return new URL(target).hostname.toLowerCase();
  } catch {
    return target;
  }
};

/**
 * One round: every target probed once, a few hosts at a time.
 *
 * - Targets on the same host are probed one after another, never together, so several endpoints of
 *   one operator see the same load from us as before and cannot trip its rate limits.
 * - Targets go in order of standing (target-lifecycle.ts). A worker always takes the best-placed
 *   host that is left, so a slow or dead low-standing target can only delay others like it.
 * - Past the deadline, targets of standing 2 (on demand, never asked for payment) are skipped for
 *   this round. Every other target is always probed.
 */
export async function runRound(
  targets: readonly string[],
  opts: {
    probeOne: (target: string) => Promise<Observation>;
    onObservation: (obs: Observation) => Promise<void> | void;
    concurrency?: number;
    standingOf?: (target: string) => 0 | 1 | 2;
    deadline?: number | null;
    now?: () => number;
  },
): Promise<{ probed: number; skipped: string[] }> {
  const { probeOne, onObservation, standingOf = () => 0, deadline = null, now = Date.now } = opts;
  const workers = Math.max(1, Math.min(16, Math.floor(opts.concurrency ?? 1) || 1));
  const ordered = [...targets].sort((a, b) => standingOf(a) - standingOf(b)); // stable: list order within a standing
  const byHost = new Map<string, string[]>();
  for (const target of ordered) {
    const host = hostnameOf(target);
    const chain = byHost.get(host);
    if (chain) chain.push(target);
    else byHost.set(host, [target]);
  }
  const queue = [...byHost.values()]; // hosts in order of their best-placed target
  const skipped: string[] = [];
  let probed = 0;
  const work = async () => {
    for (let chain = queue.shift(); chain; chain = queue.shift()) {
      for (const target of chain) {
        if (deadline !== null && standingOf(target) === 2 && now() > deadline) {
          skipped.push(target);
          continue;
        }
        const obs = await probeOne(target);
        probed++;
        await onObservation(obs);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(workers, queue.length) }, work));
  return { probed, skipped };
}

/** How the monitor decides which on-demand targets stay (target-lifecycle.ts). Optional: tests and simple uses leave it out. */
export interface MonitorLifecycle {
  /** Configured targets: always kept. */
  seeds: ReadonlySet<string>;
  /** An on-demand target that has not asked for payment for this many days is dropped. 0 or less turns that off. */
  graceDays: number;
  load: () => Promise<TargetStates | null>;
  save: (states: TargetStates) => Promise<void>;
  /** Takes a target off the monitored list. */
  remove: (target: string) => Promise<unknown>;
}

// Runs forever: probe every target on an interval and append each observation.
// `targets` may be a static list or an async getter re-invoked each tick — the latter lets the
// target set grow at runtime (e.g. targets enrolled on-demand by the paid check) without the
// monitor process needing to be told directly.
export function startMonitor(opts: {
  targets: string[] | (() => Promise<string[]>);
  intervalSeconds: number;
  store: ObservationStore;
  /** DNS resolver for probes (tests pass a fake one; production uses the system resolver). */
  resolve?: Resolver;
  /** How many hosts are probed at the same time. Default 1: one target after another. */
  concurrency?: number;
  lifecycle?: MonitorLifecycle;
  /** When set, observations are written tamper-evidently (chain.ts), chaining onto this log's tail. */
  chainLogPath?: string | null;
}): () => void {
  const { targets, intervalSeconds, store, resolve = systemResolver, concurrency = 1, lifecycle, chainLogPath = null } = opts;
  // Chaining wraps the store's writes; reads and everything else are unchanged.
  const writeStore = chainLogPath ? new ChainedObservationStore(store, chainLogPath) : store;
  const getTargets = typeof targets === 'function' ? targets : async () => targets;
  let stopped = false;
  // Guards against overlapping ticks: if probing every target (each up to a 10s timeout) ever
  // takes longer than intervalSeconds, a naive setInterval would fire a second, overlapping tick
  // — producing duplicate/out-of-order observations that skew uptime and latency stats.
  let ticking = false;

  async function tick(): Promise<void> {
    if (ticking) {
      console.warn('[monitor] previous tick still in progress — skipping this interval to avoid overlap.');
      return;
    }
    ticking = true;
    try {
      const started = Date.now();
      const all = await getTargets();
      // Never probe a target the rules refuse (target-url.ts), even if one got into the list.
      let currentTargets = all.filter((t) => checkTarget(t).ok);
      if (currentTargets.length < all.length) {
        console.warn(`[monitor] skipping ${all.length - currentTargets.length} refused target(s)`);
      }

      // Which on-demand targets have stopped earning their place (target-lifecycle.ts).
      let states: TargetStates | null = null;
      if (lifecycle) {
        states = reconcile(await lifecycle.load(), currentTargets, lifecycle.seeds, started);
        const graceMs = lifecycle.graceDays * DAY_MS;
        const expired = currentTargets.filter((t) => isExpired(states![t], started, graceMs));
        for (const target of expired) {
          try {
            await lifecycle.remove(target);
            const s = states[target];
            console.warn(
              `[monitor] no longer monitoring ${target}: added on demand ${s.firstSeen}, ` +
                (s.lastAskedForPayment ? `last asked for payment ${s.lastAskedForPayment}` : 'never asked for payment') +
                `, limit ${lifecycle.graceDays} days.`,
            );
            delete states[target];
          } catch (err) {
            console.error(`[monitor] could not remove ${target}:`, err);
          }
        }
        const gone = new Set(expired);
        currentTargets = currentTargets.filter((t) => !gone.has(t));
      }

      if (currentTargets.length === 0) {
        console.warn('[monitor] no targets configured — nothing to observe yet.');
      }
      const { skipped } = await runRound(currentTargets, {
        concurrency,
        standingOf: (t) => (states ? standing(states[t]) : 0),
        deadline: states ? started + Math.max(0, intervalSeconds * 1000 - ROUND_RESERVE_MS) : null,
        probeOne: (target) => probe(target, undefined, resolve),
        onObservation: async (obs) => {
          await writeStore.append(obs);
          if (states) note(states, obs);
          console.log(
            `[monitor] ${obs.at} ${obs.target} reachable=${obs.reachable} ` +
              `status=${obs.httpStatus ?? '-'} latency=${obs.latencyMs ?? '-'}ms`,
          );
        },
      });
      if (skipped.length > 0) {
        console.warn(`[monitor] round out of time: skipped ${skipped.length} on-demand target(s) that have never asked for payment.`);
      }
      if (lifecycle && states) await lifecycle.save(states).catch((err) => console.error('[monitor] could not save target state:', err));
    } finally {
      ticking = false;
    }
  }

  void tick(); // fire immediately so data starts now
  const handle = setInterval(() => {
    if (!stopped) void tick();
  }, intervalSeconds * 1000);

  return () => {
    stopped = true;
    clearInterval(handle);
  };
}
