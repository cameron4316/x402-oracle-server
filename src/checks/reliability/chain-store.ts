// Writes observations with a chain link (chain.ts), in a way that is safe for the monitor's hot path.
//
// Guarantees:
//   - One atomic line per observation: it is written either with its link or (on an unexpected
//     error) without one, never lost. The observation is sacred; the chain is secondary.
//   - Links are assigned under a lock, so concurrent probes (the monitor runs several at once) still
//     produce one strictly ordered chain.
//   - The head is recovered from the tail of the log at startup, so the log is the single source of
//     truth and a crash cannot leave a stale head behind.
import { open } from 'node:fs/promises';
import type { Observation, ObservationStore } from './store.js';
import { chainBody, nextLink, type ChainHead } from './chain.js';

/**
 * If the log does not end with a newline, a previous process was interrupted mid-write and left a
 * torn final line. Close it with a single newline so the next observation starts on a clean line
 * rather than being glued onto the torn bytes (which would corrupt a good observation, not just the
 * torn one). Best-effort: a missing file or any read/write error is left for the append path to
 * surface. The torn line itself stays — the verifier skips it and resyncs past it.
 */
export async function healTornTail(path: string): Promise<void> {
  let handle;
  try {
    handle = await open(path, 'r+');
  } catch {
    return; // no log yet, or not writable here: nothing to heal
  }
  try {
    const { size } = await handle.stat();
    if (size === 0) return;
    const { buffer, bytesRead } = await handle.read({ buffer: Buffer.alloc(1), position: size - 1 });
    if (bytesRead === 1 && buffer[0] !== 0x0a) {
      await handle.write('\n', size);
    }
  } finally {
    await handle.close();
  }
}

/** The seq and hash of the last chained line in a JSONL log, read from its tail. Null if none. */
export async function latestChainHead(path: string, tailBytes = 1_048_576): Promise<ChainHead> {
  let handle;
  try {
    handle = await open(path, 'r');
  } catch {
    return null; // no log yet: the chain starts at genesis
  }
  try {
    const { size } = await handle.stat();
    if (size === 0) return null;
    // Scan backwards one tailBytes window at a time until a chained line is found or the file start
    // is reached. The common case (a chained line in the last window) returns on the first read. The
    // backward walk matters when the tail window holds only unchained lines — chaining was off for a
    // stretch, or a long recovery failure wrote many unchained lines — so the real head is further
    // back; without it the chain would wrongly restart at seq 0 and every later seq would repeat.
    let end = size;
    let carry = ''; // the partial first line of the later window, whose start is in this earlier one
    while (end > 0) {
      const start = Math.max(0, end - tailBytes);
      const { buffer, bytesRead } = await handle.read({ buffer: Buffer.alloc(end - start), position: start });
      const lines = (buffer.toString('utf8', 0, bytesRead) + carry).split('\n');
      // When this window does not reach the file start, its first element may be a line split across
      // the boundary; hold it for the next (earlier) read rather than scanning a fragment.
      carry = start > 0 ? (lines.shift() ?? '') : '';
      for (let i = lines.length - 1; i >= 0; i--) {
        const line = lines[i].trim();
        if (!line) continue;
        try {
          const chain = (JSON.parse(line) as Observation).chain;
          if (chain && typeof chain.seq === 'number' && typeof chain.hash === 'string') return { seq: chain.seq, hash: chain.hash };
        } catch {
          // a non-observation or unchained line: keep looking
        }
      }
      end = start;
    }
    return null; // no chained line anywhere yet (first run after chaining is enabled)
  } finally {
    await handle.close();
  }
}

/**
 * Wraps an ObservationStore so every appended observation carries a chain link. The head is read
 * from the log's tail once, lazily, before the first write.
 */
export class ChainedObservationStore implements ObservationStore {
  private head: ChainHead = null;
  private recovered = false; // has the head been read from the tail yet?
  private readonly ready: Promise<void>;
  private queue: Promise<void> = Promise.resolve();

  constructor(
    private readonly inner: ObservationStore,
    private readonly logPath: string,
    private readonly onError: (message: string, err: unknown) => void = (m, e) => console.error(m, e),
  ) {
    // Heal a torn final line, then recover the head from the log's tail. Always resolves: a failure
    // leaves `recovered` false and is retried on a later append, so one bad run does not write every
    // observation of the process unchained.
    this.ready = (async () => {
      try {
        await this.recoverHead();
      } catch (err) {
        this.onError('[chain] head recovery failed at startup; will retry on the next append:', err);
      }
    })();
  }

  private async recoverHead(): Promise<void> {
    await healTornTail(this.logPath);
    this.head = await latestChainHead(this.logPath);
    this.recovered = true;
  }

  /** The current head (after recovery). For digests and tests. */
  async currentHead(): Promise<ChainHead> {
    await this.ready;
    return this.head;
  }

  append(obs: Observation): Promise<void> {
    const run = this.queue.then(async () => {
      try {
        await this.ready;
        // If startup recovery failed, try once more now (a transient read error may have cleared).
        // On success the chain resumes from the real head instead of starting a fresh genesis.
        if (!this.recovered) await this.recoverHead();
        const link = nextLink(this.head, chainBody(obs));
        await this.inner.append({ ...obs, chain: link });
        this.head = { seq: link.seq, hash: link.hash };
      } catch (err) {
        // Never drop an observation because chaining (or head recovery) failed. A plain line is a
        // chain break the verifier will report honestly, which is better than a missing observation.
        // `recovered` stays false, so the next append retries recovery again.
        this.onError('[chain] could not chain an observation; writing it unchained:', err);
        try {
          await this.inner.append(obs);
        } catch (err2) {
          this.onError('[chain] could not write an observation at all:', err2);
          throw err2; // nothing left to try; let the caller's own handling see it
        }
      }
    });
    this.queue = run.catch(() => {});
    return run;
  }

  readForTarget(target: string, sinceMs?: number): Promise<Observation[]> {
    return this.inner.readForTarget(target, sinceMs);
  }
}
