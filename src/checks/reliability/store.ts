import { appendFile, mkdir } from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import { createInterface } from 'node:readline';
import { dirname } from 'node:path';

// One recorded probe of a target endpoint.
export interface Observation {
  target: string;
  at: string; // ISO timestamp
  reachable: boolean;
  httpStatus: number | null;
  demandedPayment: boolean; // healthy x402 endpoint answers an unpaid GET with 402
  latencyMs: number | null;
  error?: string;
  // On a 402 only (recorded since the payment-network update; absent on older observations):
  // what the payment requirements said, as observed. See x402-network.ts.
  paymentRequiredParsed?: boolean; // requirements parse, with at least one `accepts` entry
  x402Version?: number | null;
  acceptedNetworks?: string[]; // accepts[].network exactly as sent, never normalized on write
  hasBazaarExtension?: boolean; // v2 extensions.bazaar present (discovery only, never scored)
  redirects?: number; // redirects followed to reach the final response, when any
  // Captured ONLY by the read-only HEAD-bypass audit (head-audit.ts), never the monitor, so a
  // monitor observation's shape is unchanged. They let an operator judge whether a HEAD that
  // answered 2xx would have carried a body.
  contentType?: string | null;
  contentLength?: string | null;
  // Tamper-evidence, added by the monitor when chaining is on (chain.ts). Each link's hash covers
  // the observation body and the previous link's hash, so rewriting any past observation breaks
  // every later hash. Absent on observations written before chaining was enabled.
  chain?: { seq: number; prev: string; hash: string };
}

export interface ObservationStore {
  append(obs: Observation): Promise<void>;
  readForTarget(target: string, sinceMs?: number): Promise<Observation[]>;
}

// Append-only JSONL store: human-inspectable, durable, and compounding.
// Upgrade path: swap in SQLite/Postgres behind this same interface without touching callers.
export class JsonlObservationStore implements ObservationStore {
  constructor(private readonly path: string) {}

  async append(obs: Observation): Promise<void> {
    await mkdir(dirname(this.path), { recursive: true });
    await appendFile(this.path, JSON.stringify(obs) + '\n', 'utf8');
  }

  async readForTarget(target: string, sinceMs?: number): Promise<Observation[]> {
    // Stream line-by-line instead of reading the whole append-only log into memory. On a growing
    // log (already >100MB) a whole-file readFile() makes every paid call's peak memory ~2x the file
    // size — an OOM risk on a small box. Streaming keeps per-call memory bounded by the query window,
    // not the file size. Behaviour is identical to the previous whole-file read (verified against it
    // across normal/cutoff/malformed/CRLF/EOF/empty/missing cases).
    const cutoff = sinceMs ? Date.now() - sinceMs : 0;
    const out: Observation[] = [];
    let rl: ReturnType<typeof createInterface>;
    try {
      rl = createInterface({ input: createReadStream(this.path, { encoding: 'utf8' }), crlfDelay: Infinity });
    } catch {
      return []; // no data yet
    }
    try {
      for await (const line of rl) {
        if (!line.trim()) continue;
        try {
          const o = JSON.parse(line) as Observation;
          if (o.target !== target) continue;
          if (cutoff && new Date(o.at).getTime() < cutoff) continue;
          out.push(o);
        } catch {
          // skip malformed line rather than crash the read
        }
      }
    } catch {
      // file vanished mid-read or stream error: return what we have rather than throw
    }
    return out;
  }
}

// The store the paid API uses. Scoring READS only the monitor's compounding history — the history the
// tamper-evident chain and the signed digest protect. One-shot probes WRITE to a separate one-shot
// log and are never read back for a score: that log is a record only (so an audit can see what the
// API probed live), kept out of the chained history because the monitor is its single writer.
//
// This matters for trust: a score the API serves rests only on protected history, and it cannot
// disagree with the published reports (which read the same main log). The one-shot path does not need
// its reading from any file — it already holds the live observation in memory and scores from that —
// so a first-seen target is scored one-shot until the monitor's next round records it in the history.
export class ApiObservationStore implements ObservationStore {
  constructor(
    private readonly history: ObservationStore, // the monitor's chained log — the only read source
    private readonly oneShot: ObservationStore, // the API's own one-shot probes — written, never scored from
  ) {}

  /** One-shot probes go here, never into the monitor's chained log, and never into a score. */
  append(obs: Observation): Promise<void> {
    return this.oneShot.append(obs);
  }

  /** Scoring reads the chained history only; the one-shot log is deliberately not consulted. */
  readForTarget(target: string, sinceMs?: number): Promise<Observation[]> {
    return this.history.readForTarget(target, sinceMs);
  }
}
