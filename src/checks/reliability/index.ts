import { dirname, join } from 'node:path';
import type { Check, CheckResult, CheckRunOptions } from '../types.js';
import { ApiObservationStore, JsonlObservationStore } from './store.js';
import { summarize, statusFromScore } from './score.js';
import { probe } from './monitor.js';
import { TargetRegistry } from './targets.js';
import { CONFIG } from '../../config.js';
import { assertTarget, TargetRejectedError } from './target-url.js';
import { systemResolver } from './target-resolve.js';
import { parseWindowHours } from './window.js';

// The monitor's compounding observation log — the one the tamper-evident chain covers. The monitor
// process is its sole writer; here it is read-only, exported as reliabilityMonitorStore for that
// process to wrap with chaining.
const historyStore = new JsonlObservationStore(CONFIG.observationLog);
// The API's own one-shot probes (a first-seen target scored live at query time). Kept in a separate
// file so the API never appends to the chained log and the chain stays single-writer.
const oneShotStore = new JsonlObservationStore(join(dirname(CONFIG.observationLog), 'oneshot-observations.jsonl'));
// The paid check reads both (history + one-shot) and writes only one-shot. See ApiObservationStore.
const store = new ApiObservationStore(historyStore, oneShotStore);
// File-backed registry so a target queried on-demand (below) gets picked up by the separate
// monitor process too — see targets.ts for why this isn't just an in-memory list.
const targetRegistry = new TargetRegistry(
  join(dirname(CONFIG.observationLog), 'targets.json'),
  CONFIG.monitorTargets,
);

// The two things that reach outside this process before a target is enrolled. Tests replace them.
export const enrollmentInternals = { probe, resolve: systemResolver };

export const reliabilityCheck: Check = {
  id: 'reliability',
  describe() {
    return (
      'Reliability score (0-100) for an x402 endpoint: uptime, correct 402 behaviour, and latency ' +
      'percentiles from continuous independent monitoring. Returns the score plus supporting stats. ' +
      'A target with no monitoring history yet gets one immediate live probe instead (see the ' +
      "detail.confidence field — 'history' vs 'one-shot') and is enrolled for ongoing monitoring."
    );
  },
  async run(rawTarget: string, options?: CheckRunOptions): Promise<CheckResult> {
    // Callers (HTTP API, remote MCP) reject a disallowed target or window before payment; these are
    // the backstops that keep one from ever being probed, enrolled or scored.
    const target = assertTarget(rawTarget);
    const window = parseWindowHours(options?.windowHours);
    if (!window.ok) throw new Error(window.reason);
    const windowHours = window.hours;
    const windowMs = windowHours * 3600 * 1000;
    let obs = await store.readForTarget(target, windowMs);
    let confidence: 'history' | 'one-shot' = 'history';

    if (obs.length === 0) {
      // Nothing observed for this target yet: take one live reading now rather than charging
      // for an "unknown" result, and enroll it so continuous history starts compounding from
      // here on. A single probe can't support a stood-behind score (see MIN_OBSERVATIONS in
      // score.ts) — that's expected and surfaced via `confidence` below, not hidden.
      confidence = 'one-shot';
      const liveObs = await enrollmentInternals.probe(target);
      // The probe refused it (its host resolves to a private address or to this machine, or it
      // redirected to one): there is no reading to report, and it must not be enrolled, or the
      // monitor would try it and refuse it on every round for ever. Thrown before anything is
      // stored; the HTTP handler answers 400, which is never charged.
      if (liveObs.error?.startsWith('refused:')) {
        throw new TargetRejectedError(liveObs.error.slice('refused:'.length).trim());
      }
      await store.append(liveObs);
      await targetRegistry.enroll(target);
      obs = [liveObs];
    } else if (!obs[obs.length - 1].error?.startsWith('refused:')) {
      // It has history, but the monitor may have dropped it since (target-lifecycle.ts). Asking
      // about it puts it back. No-op when it is still listed.
      await targetRegistry.enroll(target);
    }

    const summary = summarize(obs, windowHours);
    const status = statusFromScore(summary.score);
    return {
      target,
      checkId: 'reliability',
      status,
      score: summary.score,
      detail: { ...summary, confidence },
      observedAt: new Date().toISOString(),
    };
  },
};

export { store as reliabilityStore, historyStore as reliabilityMonitorStore, targetRegistry as reliabilityTargetRegistry };
