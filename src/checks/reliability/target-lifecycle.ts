// Which targets stay monitored, and in what order a round takes them.
//
// Any paid call adds its target to the monitor. Without a limit that list only grows, and since a
// dead target costs a round up to two timeouts, enough of them would stretch every round for every
// endpoint. Two rules keep that from happening:
//
//   1. An ON-DEMAND target (one added by a paid call) is monitored only while it behaves like an
//      x402 endpoint: if it has not asked for payment once in the grace period (14 days), it is
//      dropped. Asking about it again starts it afresh.
//   2. A round takes targets in order of standing: kept ones first, then on-demand ones that have
//      asked for payment, then on-demand ones that never have. Only the last group can be skipped
//      when a round runs out of time (monitor.ts).
//
// KEPT targets are never dropped: the configured ones (MONITOR_TARGETS), and every target that was
// already listed when this state was first created, since that list was curated by hand.
//
// The state is a small JSON file next to the target list, written only by the monitor process. If
// it is missing or unreadable, every current target is treated as kept: the failure mode is to
// keep monitoring, never to drop.
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

export const DAY_MS = 86_400_000;

export interface TargetState {
  /** When the monitor first saw this target in the list. */
  firstSeen: string;
  /** The last time a probe of it was answered with a payment request (402), if ever. */
  lastAskedForPayment: string | null;
  /** Never dropped (configured, or listed before this state existed). */
  kept: boolean;
}
export type TargetStates = Record<string, TargetState>;

/** The state for the targets listed now. `previous` is null on the very first run. */
export function reconcile(previous: TargetStates | null, targets: readonly string[], seeds: ReadonlySet<string>, now: number): TargetStates {
  const at = new Date(now).toISOString();
  const next: TargetStates = Object.create(null);
  for (const target of targets) {
    const known = previous && Object.hasOwn(previous, target) ? previous[target] : undefined;
    if (known) next[target] = { ...known, kept: known.kept || seeds.has(target) };
    else next[target] = { firstSeen: at, lastAskedForPayment: null, kept: previous === null || seeds.has(target) };
  }
  return next;
}

/** Whether an on-demand target has gone the whole grace period without asking for payment. */
export function isExpired(state: TargetState | undefined, now: number, graceMs: number): boolean {
  if (!state || state.kept || !(graceMs > 0)) return false;
  const since = Date.parse(state.lastAskedForPayment ?? state.firstSeen);
  return Number.isFinite(since) && now - since > graceMs;
}

/** 0 = kept, 1 = on demand and has asked for payment, 2 = on demand and never has. Lower goes first. */
export function standing(state: TargetState | undefined): 0 | 1 | 2 {
  if (!state || state.kept) return 0;
  return state.lastAskedForPayment ? 1 : 2;
}

/** Records what a probe showed. */
export function note(states: TargetStates, obs: { target: string; at: string; demandedPayment: boolean }): void {
  const state = Object.hasOwn(states, obs.target) ? states[obs.target] : undefined;
  if (state && obs.demandedPayment) state.lastAskedForPayment = obs.at;
}

const isState = (v: unknown): v is TargetState =>
  !!v &&
  typeof v === 'object' &&
  typeof (v as TargetState).firstSeen === 'string' &&
  ((v as TargetState).lastAskedForPayment === null || typeof (v as TargetState).lastAskedForPayment === 'string') &&
  typeof (v as TargetState).kept === 'boolean';

/** The saved state, or null if there is none or it cannot be read (then everything is kept). */
export async function loadStates(path: string): Promise<TargetStates | null> {
  let raw: string;
  try {
    raw = await readFile(path, 'utf8');
  } catch {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not an object');
    const states: TargetStates = Object.create(null);
    for (const [target, value] of Object.entries(parsed)) {
      if (!isState(value)) throw new Error(`bad entry for ${target.slice(0, 80)}`);
      states[target] = { firstSeen: value.firstSeen, lastAskedForPayment: value.lastAskedForPayment, kept: value.kept };
    }
    return states;
  } catch (err) {
    console.warn(`[monitor] ${path} could not be read (${err instanceof Error ? err.message : String(err)}); treating every current target as kept.`);
    return null;
  }
}

export async function saveStates(path: string, states: TargetStates): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const tmp = `${path}.tmp-${process.pid}-${Date.now()}`;
  await writeFile(tmp, JSON.stringify(states, null, 2), 'utf8');
  await rename(tmp, path);
}
