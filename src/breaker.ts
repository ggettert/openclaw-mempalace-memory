/**
 * Per-agent recall circuit breaker. One instance per registration (no module-level state), shared by
 * every path that searches for an agent: auto-recall, `memory_recall`, `memory_forget` by query and
 * the Gateway `memory.search` provider.
 *
 * - Only back-off-class failures count (the caller decides; tool-level errors never reach `failure`).
 * - Below `threshold` consecutive failures nothing is blocked: the failing call skips, the next one
 *   tries again.
 * - At `threshold` the breaker trips: calls are blocked for `baseMs`, doubling with each further
 *   failure up to `maxMs`, with equal jitter (half the delay fixed, half random) so agents that failed
 *   together don't all retry at once and a window never drops near zero.
 * - Once the window passes, calls go through again (half-open). Another failure re-opens it with the
 *   next, longer delay; any success closes it and resets the count.
 *
 * Holds agent ids, counts and error classes only, never server text.
 */
export type BreakerOptions = {
  threshold?: number;
  baseMs?: number;
  maxMs?: number;
  /** Clock and jitter source, injectable for tests. */
  now?: () => number;
  random?: () => number;
};

export type BreakerState = {
  /** Consecutive back-off-class failures since the last success. */
  failures: number;
  /** Error class of the latest failure (a reason code, never server text). */
  error: string;
  /** Present while the breaker is open: when calls may try again, and the jittered delay used. */
  openUntil?: number;
  delayMs?: number;
};

/** What `failure` changed, so the caller can log transitions only. */
export type FailureOutcome = { tripped: boolean; open: boolean; delayMs?: number; failures: number };

export const BREAKER_THRESHOLD = 3;
export const BREAKER_BASE_MS = 5_000;
export const BREAKER_MAX_MS = 60_000;
/** Distinct agents tracked; the oldest entry is dropped past this (agent ids are a bounded set anyway). */
const MAX_TRACKED = 256;

export class RecallBreaker {
  private readonly states = new Map<string, BreakerState>();
  readonly threshold: number;
  private readonly baseMs: number;
  private readonly maxMs: number;
  private readonly now: () => number;
  private readonly random: () => number;

  constructor(opts: BreakerOptions = {}) {
    this.threshold = Math.max(1, Math.floor(opts.threshold ?? BREAKER_THRESHOLD));
    this.baseMs = opts.baseMs ?? BREAKER_BASE_MS;
    this.maxMs = opts.maxMs ?? BREAKER_MAX_MS;
    this.now = opts.now ?? (() => Date.now());
    this.random = opts.random ?? (() => Math.random());
  }

  /** The error class that keeps the breaker open for this agent, or undefined when calls may go through. */
  blocked(agentId: string): string | undefined {
    const state = this.states.get(agentId);
    return state?.openUntil !== undefined && state.openUntil > this.now() ? state.error : undefined;
  }

  /** Counts one back-off-class failure. Trips or re-opens the breaker at or past the threshold. */
  failure(agentId: string, error: string): FailureOutcome {
    const previous = this.states.get(agentId);
    const failures = (previous?.failures ?? 0) + 1;
    this.states.delete(agentId);
    if (failures < this.threshold) {
      this.track(agentId, { failures, error });
      return { tripped: false, open: false, failures };
    }
    const exponent = Math.min(failures - this.threshold, 30);
    const ceiling = Math.min(this.maxMs, this.baseMs * 2 ** exponent);
    // Equal jitter: [ceiling / 2, ceiling]. random() is clamped so a bad source can't exceed the cap.
    const r = Math.min(1, Math.max(0, this.random()));
    const delayMs = Math.round(ceiling / 2 + r * (ceiling / 2));
    this.track(agentId, { failures, error, openUntil: this.now() + delayMs, delayMs });
    return { tripped: failures === this.threshold, open: true, delayMs, failures };
  }

  /** A successful search for this agent. Returns the failure count if the breaker had tripped (it closes now). */
  success(agentId: string): number | undefined {
    const state = this.states.get(agentId);
    if (!state) return undefined;
    this.states.delete(agentId);
    return state.failures >= this.threshold ? state.failures : undefined;
  }

  /**
   * Current state per agent with remaining milliseconds, for status output. A prototype-free object:
   * agent ids such as `constructor` or `__proto__` are valid, and must neither inherit
   * Object.prototype members nor set the prototype instead of an own entry.
   */
  snapshot(): Record<string, BreakerState & { remainingMs?: number }> {
    const now = this.now();
    const out: Record<string, BreakerState & { remainingMs?: number }> = Object.create(null);
    for (const [agentId, state] of this.states) {
      const remainingMs = state.openUntil !== undefined ? Math.max(0, state.openUntil - now) : undefined;
      out[agentId] = { ...state, ...(remainingMs !== undefined ? { remainingMs } : {}) };
    }
    return out;
  }

  clear(): void {
    this.states.clear();
  }

  private track(agentId: string, state: BreakerState): void {
    this.states.set(agentId, state);
    if (this.states.size > MAX_TRACKED) this.states.delete(this.states.keys().next().value!);
  }
}
