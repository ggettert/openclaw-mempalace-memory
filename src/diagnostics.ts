import type { BreakerState } from "./breaker.js";
import { ConfigError } from "./config.js";
import { McpError } from "./mcp-client.js";

/** Bounds: distinct agents tracked, distinct skip reasons per agent, and log-once keys overall. */
const MAX_AGENTS = 64;
const MAX_REASONS = 40;
const MAX_LOGGED = 256;
const OVERFLOW = "other";

type Reasons = Record<string, number>;
/** Fixed distance buckets, [lower, upper): `<0.2`, `0.2-0.3`, …, `0.8-1.0`, `>=1.0`. */
const DISTANCE_EDGES = [0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 1.0];
export const DISTANCE_BUCKETS = [
  `<${DISTANCE_EDGES[0]!.toFixed(1)}`,
  ...DISTANCE_EDGES.slice(1).map((edge, i) => `${DISTANCE_EDGES[i]!.toFixed(1)}-${edge.toFixed(1)}`),
  `>=${DISTANCE_EDGES.at(-1)!.toFixed(1)}`,
];
/** Closest-dropped bucket for a recall with no in-scope hit between maxDistance and the probe margin. */
export const NONE_DROPPED = "none";

export function distanceBucket(distance: number): string {
  const i = DISTANCE_EDGES.findIndex((edge) => distance < edge);
  return DISTANCE_BUCKETS[i < 0 ? DISTANCE_EDGES.length : i]!;
}

export type Histogram = Record<string, number>;
const histogram = (extra: string[] = []): Histogram => Object.fromEntries([...DISTANCE_BUCKETS, ...extra].map((b) => [b, 0]));
/**
 * Per-agent auto-recall distance telemetry: the best (smallest) distance among injected memories,
 * and the closest in-scope hit the maxDistance cut dropped. Distances only, never queries or ids.
 */
export type DistanceTelemetry = { bestInjected: Histogram; closestDropped: Histogram };
export type AgentCounters = {
  recall: { injected: number; noHits: number; skipped: Reasons; distance: DistanceTelemetry };
  /** `paired`: queued captures that joined a yielded human turn with its settle reply. */
  capture: { queued: number; paired: number; written: number; alreadyPresent: number; dropped: number; failed: number; skipped: Reasons };
  /**
   * memory_forget outcomes: `deleted` drawers, `candidates` (a query listed choices, nothing
   * deleted), `refused` (an id outside this agent's own notes and captured turns), `notFound`
   * (no such drawer, or no candidate for a query), `failed` (palace error).
   */
  forget: { deleted: number; candidates: number; refused: number; notFound: number; failed: number };
  lastRecallAt?: string;
  lastCaptureAt?: string;
};
export type PalaceHealth = {
  lastConnect?: { at: string; ok: boolean };
  lastOkAt?: string;
  /** `reason`: a tool error's fixed reason code (toolReason). */
  lastError?: { at: string; class: string; hint?: string; reason?: string };
  /** Tool errors per fixed reason code, since the plugin loaded. */
  toolErrors?: Reasons;
  /** Start-up warm-up search outcomes: `ok`, `no-palace`, `stopped` or an error class. Never its query or result. */
  warmUp?: Reasons;
  /** Set by a `No palace found` answer (a new palace, or one MemPalace can't open); the next successful call clears it. */
  noPalace?: boolean;
};
export type ConfigHealth = { invalidChecks: number; lastInvalidAt?: string };

/** Error class for status output and the model: never the message, which may echo server text or a key. */
export function errorClass(error: unknown): string {
  if (error instanceof McpError) return error.kind;
  return error instanceof ConfigError ? "config" : "error";
}

/**
 * Error text safe for logs: McpError messages are fixed strings and ConfigError messages never
 * contain values. Anything else is reduced to its class.
 */
export function describeError(error: unknown): string {
  if (error instanceof McpError && error.hint) return `${error.message} (${error.hint})`;
  return error instanceof McpError || error instanceof ConfigError ? error.message : errorClass(error);
}

/**
 * In-memory skip/outcome counters and log-once bookkeeping. One instance per registration, so
 * everything resets on plugin reload. Holds agent ids and reason codes only, never content,
 * session keys, URLs or keys.
 */
export class Diagnostics {
  private readonly agents = new Map<string, AgentCounters>();
  private readonly logged = new Set<string>();
  private logCapNoted = false;
  readonly palace: PalaceHealth = {};
  readonly config: ConfigHealth = { invalidChecks: 0 };

  constructor(private readonly info: (message: string) => void) {}

  agent(agentId: string): AgentCounters {
    let counters = this.agents.get(agentId);
    if (!counters) {
      const key = this.agents.size < MAX_AGENTS ? agentId : OVERFLOW;
      counters = this.agents.get(key) ?? {
        recall: {
          injected: 0,
          noHits: 0,
          skipped: {},
          distance: { bestInjected: histogram(), closestDropped: histogram([NONE_DROPPED]) },
        },
        capture: { queued: 0, paired: 0, written: 0, alreadyPresent: 0, dropped: 0, failed: 0, skipped: {} },
        forget: { deleted: 0, candidates: 0, refused: 0, notFound: 0, failed: 0 },
      };
      this.agents.set(key, counters);
    }
    return counters;
  }

  /** Counts a skip and logs it at info the first time this agent hits this reason. */
  skip(kind: "recall" | "capture", agentId: string, reason: string): void {
    const skipped = this.agent(agentId)[kind].skipped;
    const key = reason in skipped || Object.keys(skipped).length < MAX_REASONS ? reason : OVERFLOW;
    skipped[key] = (skipped[key] ?? 0) + 1;
    const logKey = `${kind}|${agentId}|${key}`;
    if (this.logged.has(logKey)) return;
    if (this.logged.size >= MAX_LOGGED) {
      if (!this.logCapNoted) this.info(`${MAX_LOGGED} distinct skip reasons logged; further new ones are counted only`);
      this.logCapNoted = true;
      return;
    }
    this.logged.add(logKey);
    this.info(`${kind} skipped for agent ${agentId}: ${key} (further skips of this kind are counted, not logged)`);
  }

  /** A completed auto-recall: hit distances injected, and the closest dropped distance if any. */
  recalled(agentId: string, distances: number[], closestDropped?: number): void {
    const counters = this.agent(agentId);
    const { recall } = counters;
    if (distances.length === 0) recall.noHits++;
    else {
      recall.injected++;
      recall.distance.bestInjected[distanceBucket(Math.min(...distances))]!++;
    }
    recall.distance.closestDropped[closestDropped === undefined ? NONE_DROPPED : distanceBucket(closestDropped)]!++;
    counters.lastRecallAt = new Date().toISOString();
  }

  forgot(agentId: string, outcome: keyof AgentCounters["forget"]): void {
    this.agent(agentId).forget[outcome]++;
  }

  captured(agentId: string, existed: boolean): void {
    const counters = this.agent(agentId);
    if (existed) counters.capture.alreadyPresent++;
    else counters.capture.written++;
    counters.lastCaptureAt = new Date().toISOString();
  }

  palaceOk(connect = false): void {
    const at = new Date().toISOString();
    this.palace.lastOkAt = at;
    if (connect) this.palace.lastConnect = { at, ok: true };
    else delete this.palace.noPalace;
  }

  /** MemPalace answered `No palace found`: reachable, but not healthy (see noPalace in palace.ts). */
  noPalace(): void {
    this.palace.noPalace = true;
    this.palace.lastError = { at: new Date().toISOString(), class: "no-palace" };
  }

  palaceError(error: unknown, connect = false): void {
    const at = new Date().toISOString();
    const hint = error instanceof McpError ? error.hint : undefined;
    const reason = error instanceof McpError && error.kind === "tool" ? (error.reason ?? "unknown") : undefined;
    this.palace.lastError = { at, class: errorClass(error), ...(hint ? { hint } : {}), ...(reason ? { reason } : {}) };
    // noPalace reflects only the latest palace outcome: a later failure replaces it.
    delete this.palace.noPalace;
    if (reason) {
      const counts = (this.palace.toolErrors ??= {});
      counts[reason] = (counts[reason] ?? 0) + 1;
    }
    if (connect) this.palace.lastConnect = { at, ok: false };
  }

  /** Counts a start-up warm-up search outcome. Not a recall: no agent, no back-off, no lastError. */
  warmUp(outcome: string): void {
    const counts = (this.palace.warmUp ??= {});
    counts[outcome] = (counts[outcome] ?? 0) + 1;
  }

  configInvalid(): void {
    this.config.invalidChecks++;
    this.config.lastInvalidAt = new Date().toISOString();
  }

  snapshot(): Record<string, AgentCounters> {
    return structuredClone(Object.fromEntries(this.agents));
  }
}

const reasons = (skipped: Reasons) =>
  Object.entries(skipped)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([reason, n]) => `${reason} ${n}`)
    .join(", ") || "none";

const buckets = (counts: Histogram) =>
  Object.entries(counts)
    .filter(([, n]) => n > 0)
    .map(([bucket, n]) => `${bucket} ${n}`)
    .join(", ") || "no data";

/** One status line for an agent's recall breaker: counts and an error class only. */
function breakerLine(state: BreakerState & { remainingMs?: number }): string {
  const failures = `${state.failures} ${state.failures === 1 ? "failure" : "failures"} in a row, last ${state.error}`;
  if (state.remainingMs === undefined) return `  recall back-off: not yet, ${failures}`;
  if (state.remainingMs > 0) return `  recall back-off: backing off ${Math.ceil(state.remainingMs / 1000)}s after ${failures}`;
  return `  recall back-off: window over, next recall retries, after ${failures}`;
}

/** Plain-text status for the operator command. */
export function formatStatus(params: {
  version: string;
  palace: PalaceHealth;
  agents: Record<string, AgentCounters>;
  /** Recall breaker per agent (only agents with failures since their last success). */
  breaker?: Record<string, BreakerState & { remainingMs?: number }>;
  enabled: (agentId: string) => boolean;
  autoRecall: boolean;
  autoCapture: boolean;
  /** Automation kinds whose capture is on (captureAutomation); shown only when there are any. */
  automationCapture?: string[];
  /** ConfigError message when the live config is invalid (memory is off until it's fixed). */
  configError?: string;
  config?: ConfigHealth;
  /** Overlapping agent rooms (roomCollisionWarning), one summary line. */
  roomCollision?: string;
  /** One line per conversation rule naming the archive room it captures to and recalls (per agent). */
  ruleRooms?: string[];
  /** conversationRecallMaxAgeDays, when set. */
  maxAgeDays?: number;
}): string {
  const { palace } = params;
  const lines = [
    `mempalace-memory ${params.version} (auto-recall ${params.autoRecall ? "on" : "off"}, auto-capture ${params.autoCapture ? "on" : "off"}` +
      `${params.automationCapture?.length ? `, automation capture: ${params.automationCapture.join(", ")}` : ""})`,
    ...(params.configError
      ? [`config: INVALID, memory is off until fixed: ${params.configError} (${params.config?.invalidChecks ?? 0} checks failed)`]
      : []),
    ...(params.roomCollision ? [`room collision: ${params.roomCollision}`] : []),
    ...(params.maxAgeDays ? [`conversation recall max age: ${params.maxAgeDays} day${params.maxAgeDays === 1 ? "" : "s"}`] : []),
    ...(params.ruleRooms?.length ? ["conversation rule rooms:", ...params.ruleRooms.map((line) => `  ${line}`)] : []),
    `palace: last connect ${palace.lastConnect ? `${palace.lastConnect.ok ? "ok" : "failed"} at ${palace.lastConnect.at}` : "not yet"}; ` +
      `last ok ${palace.lastOkAt ?? "never"}; last error ${palace.lastError ? `${palace.lastError.class}${palace.lastError.reason ? ` (${palace.lastError.reason})` : ""} at ${palace.lastError.at}` : "none"}` +
      `${palace.lastError?.hint ? ` (${palace.lastError.hint})` : ""}` +
      `${palace.warmUp ? `; warm-up search ${reasons(palace.warmUp)}` : ""}`,
    ...(palace.noPalace
      ? [
          "palace: connected, but MemPalace reports no palace yet. Save a memory or run `mempalace init`. " +
            "If you've already saved memories, check MemPalace's palace path.",
        ]
      : []),
    ...(palace.toolErrors ? [`palace tool errors: ${reasons(palace.toolErrors)}`] : []),
  ];
  const ids = Object.keys(params.agents).sort();
  if (ids.length === 0) lines.push("no recall or capture activity since the plugin loaded");
  for (const id of ids) {
    const { recall, capture, forget, lastRecallAt, lastCaptureAt } = params.agents[id]!;
    lines.push(
      `agent ${id}: memory ${id === OVERFLOW ? "n/a (other agents)" : params.enabled(id) ? "enabled" : "disabled"}`,
      `  recall: ${recall.injected} injected, ${recall.noHits} no hits, last ${lastRecallAt ?? "never"}; skipped: ${reasons(recall.skipped)}`,
      `  recall distance: best injected ${buckets(recall.distance.bestInjected)}; closest dropped ${buckets(recall.distance.closestDropped)}`,
      `  capture: ${capture.queued} queued, ${capture.paired} paired, ${capture.written} written, ${capture.alreadyPresent} already present, ` +
        `${capture.dropped} dropped, ${capture.failed} failed, last ${lastCaptureAt ?? "never"}; skipped: ${reasons(capture.skipped)}`,
    );
    // Own entries only: agent ids like `constructor` must never pick up Object.prototype members.
    const breaker = params.breaker && Object.hasOwn(params.breaker, id) ? params.breaker[id] : undefined;
    if (breaker) lines.push(breakerLine(breaker));
    // Shown once memory_forget has run for the agent, so status stays short where it isn't used.
    if (forget && Object.values(forget).some((n) => n > 0)) {
      lines.push(
        `  forget: ${forget.deleted} deleted, ${forget.candidates} candidate lists, ${forget.refused} refused, ` +
          `${forget.notFound} not found, ${forget.failed} failed`,
      );
    }
  }
  lines.push("Counters reset when the plugin reloads.");
  return lines.join("\n");
}
