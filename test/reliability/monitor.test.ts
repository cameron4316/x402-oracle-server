import { test } from 'node:test';
import assert from 'node:assert/strict';
import { probe, runRound, startMonitor } from '../../src/checks/reliability/monitor.js';
import { reconcile, type TargetStates } from '../../src/checks/reliability/target-lifecycle.js';
import type { Observation, ObservationStore } from '../../src/checks/reliability/store.js';

// Probes resolve DNS before fetching; tests use fake hosts, so resolve them instantly to a public
// address instead of waiting on the system resolver (which made tick timing flaky in CI).
const fakeDns = async () => [{ address: '93.184.216.34' }];

// In-memory store — these tests care about probing/scheduling behaviour, not file I/O.
class MemoryStore implements ObservationStore {
  readonly appended: Observation[] = [];
  async append(obs: Observation): Promise<void> {
    this.appended.push(obs);
  }
  async readForTarget(target: string): Promise<Observation[]> {
    return this.appended.filter((o) => o.target === target);
  }
}

test('probe() records a reachable target that correctly demands payment', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => new Response(null, { status: 402 })) as typeof fetch;
  try {
    const result = await probe('https://target.example/paid', 10_000, fakeDns);
    assert.equal(result.reachable, true);
    assert.equal(result.httpStatus, 402);
    assert.equal(result.demandedPayment, true);
    assert.equal(typeof result.latencyMs, 'number');
    assert.equal(result.error, undefined);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('probe() records an unreachable target without throwing', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => {
    throw new Error('ECONNREFUSED');
  }) as typeof fetch;
  try {
    const result = await probe('https://target.example/down', 10_000, fakeDns);
    assert.equal(result.reachable, false);
    assert.equal(result.httpStatus, null);
    assert.equal(result.demandedPayment, false);
    assert.equal(result.latencyMs, null);
    assert.match(result.error ?? '', /ECONNREFUSED/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('probe() flags a 200 response as reachable but not correctly paywalled', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => new Response('ok', { status: 200 })) as typeof fetch;
  try {
    const result = await probe('https://target.example/free', 10_000, fakeDns);
    assert.equal(result.reachable, true);
    assert.equal(result.httpStatus, 200);
    assert.equal(result.demandedPayment, false);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('probe() times out and records unreachable rather than hanging', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = ((_url: string, init?: { signal?: AbortSignal }) =>
    new Promise((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => {
        const err = new Error('The operation was aborted');
        err.name = 'AbortError';
        reject(err);
      });
    })) as typeof fetch;
  try {
    const result = await probe('https://target.example/hangs', 30, fakeDns);
    assert.equal(result.reachable, false);
    assert.equal(result.httpStatus, null);
    assert.match(result.error ?? '', /abort/i);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('startMonitor() never runs two probes of the same target concurrently', async () => {
  let inFlight = 0;
  let maxConcurrent = 0;
  const store = new MemoryStore();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => {
    inFlight++;
    maxConcurrent = Math.max(maxConcurrent, inFlight);
    await new Promise((resolve) => setTimeout(resolve, 180));
    inFlight--;
    return new Response(null, { status: 402 });
  }) as typeof fetch;

  try {
    // intervalSeconds is far shorter than the (mocked) 180ms probe, so without the overlap
    // guard many overlapping ticks would fire during the 420ms window below.
    const stop = startMonitor({
      targets: ['https://target.example/slow'],
      intervalSeconds: 0.05,
      store,
      resolve: fakeDns,
    });
    await new Promise((resolve) => setTimeout(resolve, 420));
    stop();
  } finally {
    globalThis.fetch = originalFetch;
  }

  assert.equal(maxConcurrent, 1, 'a new probe started before the previous one finished');
  assert.ok(store.appended.length >= 1, 'expected at least one tick to complete');
  assert.ok(
    store.appended.length <= 3,
    `expected only non-overlapping ticks (~420ms / 180ms), got ${store.appended.length}`,
  );
});

test('startMonitor() re-reads a dynamic target getter on each tick', async () => {
  const store = new MemoryStore();
  let targets = ['https://target.example/a'];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => new Response(null, { status: 402 })) as typeof fetch;

  try {
    const stop = startMonitor({
      targets: async () => targets,
      intervalSeconds: 0.05,
      store,
      resolve: fakeDns,
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    targets = ['https://target.example/a', 'https://target.example/b'];
    await new Promise((resolve) => setTimeout(resolve, 120));
    stop();
  } finally {
    globalThis.fetch = originalFetch;
  }

  const targetsSeen = new Set(store.appended.map((o) => o.target));
  assert.ok(targetsSeen.has('https://target.example/a'), 'expected the original target to be probed');
  assert.ok(targetsSeen.has('https://target.example/b'), 'expected the newly added target to be probed');
});

// ---- a round: several hosts at a time, one host never twice at once, best-placed targets first

const obsFor = (target: string): Observation => ({ target, at: new Date().toISOString(), reachable: true, httpStatus: 402, demandedPayment: true, latencyMs: 1 });
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test('a round probes several hosts at once, but never two targets of the same host together', async () => {
  const targets = [
    'https://one.example.com/a', 'https://one.example.com/b', 'https://one.example.com/c',
    'https://two.example.com/a', 'https://two.example.com/b',
    'https://three.example.com/a', 'https://four.example.com/a', 'https://five.example.com/a',
  ];
  const active = new Map<string, number>();
  let inFlight = 0;
  let maxInFlight = 0;
  let maxPerHost = 0;
  const seen: string[] = [];
  const result = await runRound(targets, {
    concurrency: 3,
    probeOne: async (target) => {
      const host = new URL(target).hostname;
      active.set(host, (active.get(host) ?? 0) + 1);
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      maxPerHost = Math.max(maxPerHost, active.get(host)!);
      await sleep(15);
      active.set(host, active.get(host)! - 1);
      inFlight--;
      return obsFor(target);
    },
    onObservation: (obs) => void seen.push(obs.target),
  });
  assert.equal(result.probed, targets.length);
  assert.deepEqual([...seen].sort(), [...targets].sort(), 'every target is probed exactly once');
  assert.equal(maxPerHost, 1, 'two targets of one host were probed at the same time');
  assert.equal(maxInFlight, 3, 'the round should use its three workers, and no more');
  // Within a host, the list order is kept.
  assert.deepEqual(seen.filter((t) => t.includes('one.example.com')), targets.slice(0, 3));
});

test('with one worker a round is the old behaviour: every target in list order', async () => {
  const targets = ['https://b.example.com/1', 'https://a.example.com/1', 'https://c.example.com/1'];
  const seen: string[] = [];
  await runRound(targets, { probeOne: async (t) => obsFor(t), onObservation: (o) => void seen.push(o.target) });
  assert.deepEqual(seen, targets);
});

test('slow low-standing targets cannot delay the others, and only they are skipped when time runs out', async () => {
  const kept = ['https://kept1.example.com/x', 'https://kept2.example.com/x', 'https://kept3.example.com/x'];
  const asked = ['https://asked.example.com/x'];
  const junk = Array.from({ length: 6 }, (_, i) => `https://junk${i}.example.net/x`);
  const standingOf = (t: string): 0 | 1 | 2 => (kept.includes(t) ? 0 : asked.includes(t) ? 1 : 2);
  let clock = 0;
  const started: string[] = [];
  const result = await runRound([...junk, ...asked, ...kept], {
    concurrency: 2,
    standingOf,
    deadline: 100,
    now: () => clock,
    probeOne: async (target) => {
      started.push(target);
      if (standingOf(target) === 2) {
        clock += 60; // each junk target eats a large part of the round
        await sleep(5);
      }
      return obsFor(target);
    },
    onObservation: () => {},
  });
  // Kept first, then the one that has asked for payment, and only then any junk.
  assert.deepEqual(started.slice(0, 4), [...kept, ...asked]);
  for (const t of [...kept, ...asked]) assert.ok(started.includes(t), `${t} was not probed`);
  assert.ok(result.skipped.length > 0, 'some junk should have been skipped once the deadline passed');
  assert.ok(result.skipped.every((t) => junk.includes(t)), 'only never-asked on-demand targets may be skipped');
  assert.equal(result.probed + result.skipped.length, kept.length + asked.length + junk.length);
});

test('a kept target is probed even when the deadline has already passed', async () => {
  const seen: string[] = [];
  const result = await runRound(['https://kept.example.com/x', 'https://junk.example.net/x'], {
    standingOf: (t) => (t.includes('kept') ? 0 : 2),
    deadline: 0,
    now: () => 1000,
    probeOne: async (t) => obsFor(t),
    onObservation: (o) => void seen.push(o.target),
  });
  assert.deepEqual(seen, ['https://kept.example.com/x']);
  assert.deepEqual(result.skipped, ['https://junk.example.net/x']);
});

test('startMonitor() drops an on-demand target that has not asked for payment within the limit, and keeps the rest', async () => {
  const store = new MemoryStore();
  const originalFetch = globalThis.fetch;
  // The stale target answers 200 (never asks for payment); the others ask for payment.
  globalThis.fetch = (async (input: string | URL) => new Response(null, { status: String(input).includes('stale') ? 200 : 402 })) as typeof fetch;
  const day = 86_400_000;
  const now = Date.now();
  const list = ['https://kept.example.com/x', 'https://fresh.example.com/x', 'https://stale.example.com/x', 'https://paying.example.com/x'];
  let saved: TargetStates = {
    'https://kept.example.com/x': { firstSeen: new Date(now - 400 * day).toISOString(), lastAskedForPayment: null, kept: true },
    'https://fresh.example.com/x': { firstSeen: new Date(now - 2 * day).toISOString(), lastAskedForPayment: null, kept: false },
    'https://stale.example.com/x': { firstSeen: new Date(now - 15 * day).toISOString(), lastAskedForPayment: null, kept: false },
    'https://paying.example.com/x': { firstSeen: new Date(now - 90 * day).toISOString(), lastAskedForPayment: new Date(now - day).toISOString(), kept: false },
  };
  const removed: string[] = [];
  let saves = 0;
  try {
    const stop = startMonitor({
      targets: async () => list.filter((t) => !removed.includes(t)),
      intervalSeconds: 3600,
      store,
      resolve: fakeDns,
      concurrency: 4,
      lifecycle: {
        seeds: new Set(['https://kept.example.com/x']),
        graceDays: 14,
        load: async () => structuredClone(saved),
        save: async (states) => {
          saved = structuredClone(states);
          saves++;
        },
        remove: async (t) => void removed.push(t),
      },
    });
    for (let i = 0; i < 100 && saves === 0; i++) await sleep(20);
    stop();
  } finally {
    globalThis.fetch = originalFetch;
  }
  assert.deepEqual(removed, ['https://stale.example.com/x']);
  const probed = store.appended.map((o) => o.target).sort();
  assert.deepEqual(probed, ['https://fresh.example.com/x', 'https://kept.example.com/x', 'https://paying.example.com/x']);
  assert.equal('https://stale.example.com/x' in saved, false, 'a dropped target leaves the saved state');
  assert.ok(saved['https://fresh.example.com/x'].lastAskedForPayment, 'a payment request is recorded');
  assert.ok(Date.parse(saved['https://paying.example.com/x'].lastAskedForPayment!) > now - 60_000);
});

test('startMonitor() with no saved state keeps every listed target (first run)', async () => {
  const store = new MemoryStore();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => new Response(null, { status: 200 })) as typeof fetch;
  const removed: string[] = [];
  let saved: TargetStates | null = null;
  try {
    const stop = startMonitor({
      targets: ['https://a.example.com/x', 'https://b.example.com/x'],
      intervalSeconds: 3600,
      store,
      resolve: fakeDns,
      lifecycle: { seeds: new Set(), graceDays: 14, load: async () => null, save: async (s) => void (saved = structuredClone(s)), remove: async (t) => void removed.push(t) },
    });
    for (let i = 0; i < 100 && saved === null; i++) await sleep(20);
    stop();
  } finally {
    globalThis.fetch = originalFetch;
  }
  assert.deepEqual(removed, []);
  const final = (saved ?? {}) as TargetStates; // assigned inside the save callback
  assert.deepEqual(Object.values(final).map((s) => s.kept), [true, true]);
  // reconcile() is what decided that:
  assert.equal(reconcile(null, ['https://a.example.com/x'], new Set(), Date.now())['https://a.example.com/x'].kept, true);
});
