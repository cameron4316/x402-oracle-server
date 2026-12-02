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
    const start = Math.max(0, size - tailBytes);
    const { buffer, bytesRead } = await handle.read({ buffer: Buffer.alloc(size - start), position: start });
    const lines = buffer.toString('utf8', 0, bytesRead).split('\n');
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i].trim();
      if (!line) continue;
      try {
        const chain = (JSON.parse(line) as Observation).chain;
        if (chain && typeof chain.seq === 'number' && typeof chain.hash === 'string') return { seq: chain.seq, hash: chain.hash };
      } catch {
        // a line the tail window cut in half, or a non-observation line: keep looking upward
      }
    }
    return null; // tail holds no chained line yet (first run after chaining is enabled)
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
  private readonly ready: Promise<void>;
  private queue: Promise<void> = Promise.resolve();

  constructor(
    private readonly inner: ObservationStore,
    logPath: string,
    private readonly onError: (message: string, err: unknown) => void = (m, e) => console.error(m, e),
  ) {
    this.ready = latestChainHead(logPath).then((head) => {
      this.head = head;
    });
  }

  /** The current head (after recovery). For digests and tests. */
  async currentHead(): Promise<ChainHead> {
    await this.ready;
    return this.head;
  }

  append(obs: Observation): Promise<void> {
    const run = this.queue.then(async () => {
      await this.ready;
      try {
        const link = nextLink(this.head, chainBody(obs));
        await this.inner.append({ ...obs, chain: link });
        this.head = { seq: link.seq, hash: link.hash };
      } catch (err) {
        // Never drop an observation because chaining failed. A plain line is a chain break the
        // verifier will report honestly, which is better than a missing observation.
        this.onError('[chain] could not chain an observation; writing it unchained:', err);
        await this.inner.append(obs);
      }
    });
    this.queue = run.catch(() => {});
    return run;
  }

  readForTarget(target: string, sinceMs?: number): Promise<Observation[]> {
    return this.inner.readForTarget(target, sinceMs);
  }
}
