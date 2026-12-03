import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Observation } from '../../src/checks/reliability/store.js';

// config.ts reads process.env at import time, and static imports are always evaluated before
// this file's own top-level code — so these MUST be set via a dynamic import below, not a
// static one, or they'd have no effect (the singleton would already be wired to the real
// data/ directory before we got a chance to redirect it).
const tmpDir = mkdtempSync(join(tmpdir(), 'x402-oracle-test-'));
const observationLog = join(tmpDir, 'observations.jsonl');
// The API writes one-shot probes here, not into the monitor's chained log (ApiObservationStore).
const oneshotLog = join(tmpDir, 'oneshot-observations.jsonl');
const targetsFile = join(tmpDir, 'targets.json');

process.env.NETWORK = 'testnet';
process.env.AVM_ADDRESS = 'TESTNETDUMMYADDRESSFORUNITTESTSXXXXXXXXXXXXXXXXXXXXXXXXXXXX';
process.env.FACILITATOR_URL = 'https://facilitator.invalid.test';
process.env.PORT = '0';
process.env.MONITOR_TARGETS = '';
process.env.MONITOR_INTERVAL_SECONDS = '60';
process.env.OBSERVATION_LOG = observationLog;

const { reliabilityCheck, enrollmentInternals } = await import('../../src/checks/reliability/index.js');
const { TargetRejectedError } = await import('../../src/checks/reliability/target-url.js');

function mockFetch(status: number) {
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = (async () => {
    calls++;
    return new Response(null, { status });
  }) as typeof fetch;
  return {
    callCount: () => calls,
    restore: () => {
      globalThis.fetch = originalFetch;
    },
  };
}

// Directly appends synthetic history, bypassing probe(), so score.ts's behaviour can be
// exercised without waiting on real monitor ticks.
function seedHistory(target: string, count: number, overrides: Partial<Observation> = {}): void {
  const now = Date.now();
  const lines: string[] = [];
  for (let i = 0; i < count; i++) {
    const obs: Observation = {
      target,
      at: new Date(now - (count - i) * 60_000).toISOString(),
      reachable: true,
      httpStatus: 402,
      demandedPayment: true,
      latencyMs: 100,
      ...overrides,
    };
    lines.push(JSON.stringify(obs));
  }
  writeFileSync(observationLog, lines.join('\n') + '\n', { flag: 'a' });
}

test('a never-before-seen target gets one live probe instead of a wasted "unknown"', async () => {
  const target = 'https://fresh.example/never-queried';
  const fetchMock = mockFetch(402);

  const result = await reliabilityCheck.run(target);
  fetchMock.restore();

  assert.equal(fetchMock.callCount(), 1, 'expected exactly one live probe');
  assert.equal(result.detail.confidence, 'one-shot');
  assert.equal(result.score, null, 'a single observation cannot stand behind a score');
  assert.equal(result.status, 'unknown');
  assert.equal((result.detail as { observations: number }).observations, 1);
});

test('a one-shot probe is persisted to the one-shot log, not the monitor log, and the target enrolled', async () => {
  const target = 'https://fresh.example/enroll-me';
  const fetchMock = mockFetch(402);
  await reliabilityCheck.run(target);
  fetchMock.restore();

  const oneshotTargets = readFileSync(oneshotLog, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => (JSON.parse(line) as { target: string }).target);
  assert.ok(
    oneshotTargets.some((t) => t === target),
    'expected the one-shot probe to be appended to the one-shot log',
  );
  // The monitor is the sole writer of the chained log: the API must never append there. Compare
  // parsed per-line targets exactly (not a substring search of the raw file) so this is a precise
  // membership test.
  const monitorTargets = (() => {
    try {
      return readFileSync(observationLog, 'utf8').split('\n').filter(Boolean).map((line) => (JSON.parse(line) as { target: string }).target);
    } catch {
      return [];
    }
  })();
  assert.ok(!monitorTargets.some((t) => t === target), 'the one-shot probe must not be written into the monitor log');

  const enrolled: string[] = JSON.parse(readFileSync(targetsFile, 'utf8'));
  assert.ok(
    enrolled.some((t) => t === target),
    'expected the queried target to be enrolled so the standalone monitor picks it up',
  );
});

test('a target with existing history is scored from history, without another live probe', async () => {
  const target = 'https://history.example/reliable';
  seedHistory(target, 10);

  const fetchMock = mockFetch(402);
  const result = await reliabilityCheck.run(target);
  fetchMock.restore();

  assert.equal(fetchMock.callCount(), 0, 'a target with history should not trigger a live probe');
  assert.equal(result.detail.confidence, 'history');
  assert.equal(result.status, 'pass');
  assert.ok(typeof result.score === 'number' && result.score >= 90);
});

test('observations planted in the one-shot side file do not change a score', async () => {
  // Second review item 1: scoring must rest only on the chained history, never the one-shot log.
  const target = 'https://sidefile.example/reliable';
  seedHistory(target, 20); // a clean history → a high score

  let fetchMock = mockFetch(402);
  const before = await reliabilityCheck.run(target);
  fetchMock.restore();
  assert.equal(before.detail.confidence, 'history');
  assert.ok(typeof before.score === 'number');
  const beforeObs = (before.detail as { observations: number }).observations;

  // Plant 40 "down" observations in the one-shot log for the same target. If scoring read this file
  // the score would collapse; it must not — the one-shot log is a record, never a score input.
  const now = Date.now();
  const planted =
    Array.from({ length: 40 }, (_, i) =>
      JSON.stringify({ target, at: new Date(now - (40 - i) * 1000).toISOString(), reachable: false, httpStatus: null, demandedPayment: false, latencyMs: null }),
    ).join('\n') + '\n';
  writeFileSync(oneshotLog, planted, { flag: 'a' });

  fetchMock = mockFetch(402);
  const after = await reliabilityCheck.run(target);
  fetchMock.restore();
  assert.equal(after.detail.confidence, 'history');
  assert.equal(after.score, before.score, 'the side file must not affect the score');
  assert.equal((after.detail as { observations: number }).observations, beforeObs, 'nor the observation count');
});

test('a target with 50% downtime in its history is not marked as passing', async () => {
  const target = 'https://history.example/flaky';
  seedHistory(target, 5);
  seedHistory(target, 5, { reachable: false, httpStatus: null, demandedPayment: false, latencyMs: null });

  const result = await reliabilityCheck.run(target);

  assert.equal(result.detail.confidence, 'history');
  assert.notEqual(result.score, null);
  assert.ok((result.score as number) < 90, 'a 50% downtime target should not pass');
});

test('re-querying a fresh target is another one-shot until the monitor records it', async () => {
  // Second review decision: the one-shot log is a record only, never read for scoring
  // (ApiObservationStore reads the chained history alone). So a repeat query before the monitor's
  // next round probes again — a fresh one-shot — rather than reading the earlier one-shot back.
  const target = 'https://fresh.example/repeat-query';

  const first = mockFetch(402);
  const firstResult = await reliabilityCheck.run(target);
  first.restore();
  assert.equal(firstResult.detail.confidence, 'one-shot');

  const second = mockFetch(402);
  const secondResult = await reliabilityCheck.run(target);
  second.restore();
  assert.equal(second.callCount(), 1, 'no monitor history yet, so the second query is another one-shot');
  assert.equal(secondResult.detail.confidence, 'one-shot');

  // Once the monitor has recorded the target in the chained history, scoring reads from it.
  seedHistory(target, 10);
  const third = mockFetch(402);
  const thirdResult = await reliabilityCheck.run(target);
  third.restore();
  assert.equal(third.callCount(), 0, 'with monitor history, no live probe');
  assert.equal(thirdResult.detail.confidence, 'history');
});

test('real check results (one-shot and history) match the published JSON Schema', async () => {
  const { checkResultSchema } = await import('../../src/contract/schema.js');
  const { validate } = await import('../contract/mini-schema.js');

  const fetchMock = mockFetch(402);
  const oneShot = await reliabilityCheck.run('https://contract.example/one-shot');
  fetchMock.restore();
  assert.deepEqual(validate(checkResultSchema, oneShot), []);

  const target = 'https://contract.example/history';
  seedHistory(target, 30);
  const withHistory = await reliabilityCheck.run(target);
  assert.deepEqual(validate(checkResultSchema, withHistory), []);
  assert.equal((withHistory.detail as { availability_pct: number }).availability_pct, 100);
  assert.equal(typeof (withHistory.detail as { p99LatencyMs: unknown }).p99LatencyMs, 'number');
});

test('a disallowed target is refused: never probed, stored or enrolled', async () => {
  const fetchMock = mockFetch(402);
  for (const target of ['http://169.254.169.254/latest/meta-data', 'http://localhost:4021/health', 'file:///etc/passwd']) {
    await assert.rejects(() => reliabilityCheck.run(target), /target rejected/);
  }
  fetchMock.restore();
  assert.equal(fetchMock.callCount(), 0, 'a refused target must never be fetched');
  const observed = [observationLog, oneshotLog].map((p) => { try { return readFileSync(p, 'utf8'); } catch { return ''; } }).join('\n');
  assert.ok(!observed.includes('169.254.169.254') && !observed.includes('localhost:4021'));
  const enrolled = (() => { try { return readFileSync(targetsFile, 'utf8'); } catch { return ''; } })();
  assert.ok(!enrolled.includes('169.254.169.254') && !enrolled.includes('localhost:4021'));
});

test('a batch skips disallowed targets and enrolls only the allowed ones', async () => {
  const { reliabilityBatch } = await import('../../src/checks/reliability/batch.js');
  const batch = await reliabilityBatch(['http://10.0.0.1/x', 'https://batch.example/allowed', 'http://[::1]/', 42]);
  assert.deepEqual(batch.results.map((r) => r.target), ['https://batch.example/allowed']);
  const enrolled: string[] = JSON.parse(readFileSync(targetsFile, 'utf8'));
  assert.ok(enrolled.some((t) => t === 'https://batch.example/allowed'));
  assert.ok(!enrolled.some((t) => t === 'http://10.0.0.1/x' || t === 'http://[::1]/'));
});

const readEnrolled = (): string[] => {
  try {
    return JSON.parse(readFileSync(targetsFile, 'utf8'));
  } catch {
    return [];
  }
};
const readObservedTargets = (): string[] => {
  // "Observed" spans both the monitor's chained log and the API's one-shot log — the same two
  // sources the paid check reads (ApiObservationStore).
  const fromFile = (p: string): string[] => {
    try {
      return readFileSync(p, 'utf8').split('\n').filter(Boolean).map((line) => (JSON.parse(line) as { target: string }).target);
    } catch {
      return [];
    }
  };
  return [...fromFile(observationLog), ...fromFile(oneshotLog)];
};

test('a new target that the probe refuses is rejected: nothing stored, nothing enrolled', async () => {
  const target = 'http://rebind.example.net/metadata';
  const realProbe = enrollmentInternals.probe;
  enrollmentInternals.probe = async (t) => ({
    target: t,
    at: new Date().toISOString(),
    reachable: false,
    httpStatus: null,
    demandedPayment: false,
    latencyMs: null,
    error: 'refused: host resolves to a private or reserved address',
  });
  try {
    await assert.rejects(
      () => reliabilityCheck.run(target),
      (e: unknown) => e instanceof TargetRejectedError && e.reason === 'host resolves to a private or reserved address',
    );
  } finally {
    enrollmentInternals.probe = realProbe;
  }
  assert.ok(!readEnrolled().includes(target), 'a refused target must not be enrolled');
  assert.ok(!readObservedTargets().includes(target), 'a refused probe must not be stored');
});

test('a new target that is simply down is still reported and enrolled', async () => {
  const target = 'https://down.example.net/x402';
  const realProbe = enrollmentInternals.probe;
  enrollmentInternals.probe = async (t) => ({ target: t, at: new Date().toISOString(), reachable: false, httpStatus: null, demandedPayment: false, latencyMs: null, error: 'fetch failed' });
  try {
    const result = await reliabilityCheck.run(target);
    assert.equal(result.detail.confidence, 'one-shot');
  } finally {
    enrollmentInternals.probe = realProbe;
  }
  assert.ok(readEnrolled().includes(target));
  assert.ok(readObservedTargets().includes(target));
});

test('a batch with a new target that resolves to a private address is rejected whole: nothing enrolled', async () => {
  const { reliabilityBatch } = await import('../../src/checks/reliability/batch.js');
  const realResolve = enrollmentInternals.resolve;
  enrollmentInternals.resolve = async (host) => [{ address: host === 'rebind.example.org' ? '169.254.169.254' : '93.184.216.34' }];
  try {
    await assert.rejects(
      () => reliabilityBatch(['https://fine.example.org/a', 'http://rebind.example.org/metadata']),
      (e: unknown) =>
        e instanceof TargetRejectedError &&
        e.reason === '1 target(s) not accepted: http://rebind.example.org/metadata (target host resolves to a private or reserved address).',
    );
    const enrolled = readEnrolled();
    assert.ok(!enrolled.includes('http://rebind.example.org/metadata'));
    assert.ok(!enrolled.includes('https://fine.example.org/a'), 'the allowed target of a refused batch must not be enrolled either');

    // The same batch without the refused target goes through and enrolls.
    const ok = await reliabilityBatch(['https://fine.example.org/a']);
    assert.equal(ok.results[0].detail.confidence, 'pending');
    assert.ok(readEnrolled().includes('https://fine.example.org/a'));
  } finally {
    enrollmentInternals.resolve = realResolve;
  }
});

test('a batch still scores a target that has history, whatever its name resolves to now', async () => {
  const { reliabilityBatch } = await import('../../src/checks/reliability/batch.js');
  const target = 'https://history.example.org/moved-inside';
  seedHistory(target, 30);
  const realResolve = enrollmentInternals.resolve;
  const asked: string[] = [];
  enrollmentInternals.resolve = async (host) => {
    asked.push(host);
    return [{ address: '10.0.0.9' }];
  };
  try {
    const batch = await reliabilityBatch([target]);
    assert.equal(batch.results[0].detail.confidence, 'history');
    assert.deepEqual(asked, [], 'only targets about to be enrolled are looked up');
  } finally {
    enrollmentInternals.resolve = realResolve;
  }
});

test('asking about a target that has history but is no longer monitored puts it back on the list', async () => {
  const target = 'https://history.example.org/dropped-then-asked';
  seedHistory(target, 12);
  assert.ok(!readEnrolled().includes(target));
  const fetchMock = mockFetch(402);
  const result = await reliabilityCheck.run(target);
  fetchMock.restore();
  assert.equal(result.detail.confidence, 'history');
  assert.equal(fetchMock.callCount(), 0, 'history is enough: no live probe');
  assert.ok(readEnrolled().includes(target), 'expected the target to be monitored again');

  // But not one whose latest observation was a refusal.
  const refusedTarget = 'http://history.example.org/refused-last';
  seedHistory(refusedTarget, 3, { reachable: false, httpStatus: null, demandedPayment: false, latencyMs: null, error: 'refused: host resolves to a private or reserved address' });
  await reliabilityCheck.run(refusedTarget);
  assert.ok(!readEnrolled().includes(refusedTarget));
});

test('windowHours: 168 and 720 read older history that the default 24 h window leaves out', async () => {
  const target = 'https://history.example/windows';
  const day = 24 * 3600 * 1000;
  seedHistory(target, 6, { at: new Date(Date.now() - 3 * day).toISOString() }); // 3 days ago
  seedHistory(target, 6, { at: new Date(Date.now() - 20 * day).toISOString(), reachable: false, httpStatus: null, demandedPayment: false, latencyMs: null }); // 20 days ago, down
  seedHistory(target, 6); // the last few minutes

  const fetchMock = mockFetch(402);
  const d1 = await reliabilityCheck.run(target);
  const d7 = await reliabilityCheck.run(target, { windowHours: 168 });
  const d30 = await reliabilityCheck.run(target, { windowHours: 720 });
  fetchMock.restore();

  assert.equal(fetchMock.callCount(), 0, 'all three windows have history: no live probe');
  assert.equal(d1.detail.windowHours, 24);
  assert.equal(d1.detail.observations, 6);
  assert.equal(d7.detail.windowHours, 168);
  assert.equal(d7.detail.observations, 12);
  assert.equal(d7.detail.uptimePct, 100);
  assert.equal(d30.detail.windowHours, 720);
  assert.equal(d30.detail.observations, 18);
  assert.ok((d30.detail.uptimePct as number) < 100, 'the 30-day window includes the outage 20 days ago');
});

test('windowHours: any other value is refused', async () => {
  await assert.rejects(() => reliabilityCheck.run('https://history.example/windows', { windowHours: 48 }), /windowHours must be one of 24, 168, 720/);
  const { reliabilityBatch } = await import('../../src/checks/reliability/batch.js');
  await assert.rejects(() => reliabilityBatch(['https://history.example/windows'], 1), /windowHours must be one of/);
  const batch = await reliabilityBatch(['https://history.example/windows'], 168);
  assert.equal(batch.results[0].detail.windowHours, 168);
  assert.equal(batch.results[0].detail.observations, 12);
});
