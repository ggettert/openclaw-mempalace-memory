export type CaptureJob = { label: string; agentId?: string; run: () => Promise<void> };

export type CaptureQueueOptions = {
  maxPending?: number;
  maxAttempts?: number;
  retryDelaysMs?: number[];
  onError?: (job: CaptureJob, error: unknown, final: boolean) => void;
};

/**
 * In-memory, per-session serialized write queue with bounded retries. Writes are idempotent
 * (deterministic drawer ids), so a retry after an uncertain failure never duplicates.
 */
export class CaptureQueue {
  private readonly tails = new Map<string, Promise<void>>();
  private pending = 0;
  private stopped = false;
  private wake = new AbortController();
  private readonly maxPending: number;
  private readonly maxAttempts: number;
  private readonly delays: number[];

  constructor(private readonly opts: CaptureQueueOptions = {}) {
    this.maxPending = opts.maxPending ?? 32;
    this.maxAttempts = opts.maxAttempts ?? 3;
    this.delays = opts.retryDelaysMs ?? [1000, 4000];
  }

  get size(): number {
    return this.pending;
  }

  /** Returns false when stopped or full; the caller logs and drops. */
  enqueue(key: string, job: CaptureJob): boolean {
    if (this.stopped || this.pending >= this.maxPending) return false;
    this.pending++;
    const previous = this.tails.get(key) ?? Promise.resolve();
    const next = previous.then(() => this.runWithRetry(job)).finally(() => {
      this.pending--;
      if (this.tails.get(key) === next) this.tails.delete(key);
    });
    this.tails.set(key, next);
    return true;
  }

  private async runWithRetry(job: CaptureJob): Promise<void> {
    for (let attempt = 1; ; attempt++) {
      try {
        await job.run();
        return;
      } catch (error) {
        const final = attempt >= this.maxAttempts || this.stopped;
        this.opts.onError?.(job, error, final);
        if (final) return;
        await this.sleep(this.delays[Math.min(attempt - 1, this.delays.length - 1)] ?? 1000);
      }
    }
  }

  private sleep(ms: number): Promise<void> {
    const signal = this.wake.signal;
    return new Promise((resolve) => {
      const timer = setTimeout(resolve, ms);
      signal.addEventListener("abort", () => (clearTimeout(timer), resolve()), { once: true });
    });
  }

  /**
   * Stops intake and waits for queued writes until the deadline. Retry back-off is cut short so
   * each pending job gets one prompt final attempt. Returns the number still unfinished.
   */
  async drain(deadlineMs: number): Promise<number> {
    this.stopped = true;
    this.wake.abort();
    let timer: NodeJS.Timeout | undefined;
    const deadline = new Promise<void>((resolve) => (timer = setTimeout(resolve, Math.max(0, deadlineMs))));
    await Promise.race([Promise.allSettled([...this.tails.values()]), deadline]);
    clearTimeout(timer);
    return this.pending;
  }
}
