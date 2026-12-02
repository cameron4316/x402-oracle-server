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

// The store the paid API uses. It READS the monitor's compounding history (which is what the
// tamper-evident chain covers) PLUS the API's own one-shot probes, but it only ever WRITES to the
// one-shot log. The monitor process is the single writer of the chained observation log: a second
// process appending there would interleave unchained lines into the chain and read as tampering.
// So a one-shot probe (a first-seen target, scored live at query time) is kept in its own file and
// is deliberately not part of the chained history.
export class ApiObservationStore implements ObservationStore {
  constructor(
    private readonly history: ObservationStore, // the monitor's chained log — read only, here
    private readonly oneShot: ObservationStore, // the API's own one-shot probes — read and write
  ) {}

  /** One-shot probes go here, never into the monitor's chained log. */
  append(obs: Observation): Promise<void> {
    return this.oneShot.append(obs);
  }

  /** Merge both sources for scoring, oldest first, so a just-probed target is visible immediately. */
  async readForTarget(target: string, sinceMs?: number): Promise<Observation[]> {
    const [h, o] = await Promise.all([this.history.readForTarget(target, sinceMs), this.oneShot.readForTarget(target, sinceMs)]);
    return [...h, ...o].sort((a, b) => a.at.localeCompare(b.at));
  }
}
