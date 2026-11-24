import { ConfigError } from "./config.js";
import { McpError } from "./mcp-client.js";

/** Bounds: distinct agents tracked, distinct skip reasons per agent, and log-once keys overall. */
const MAX_AGENTS = 64;
const MAX_REASONS = 32;
const MAX_LOGGED = 256;
const OVERFLOW = "other";

type Reasons = Record<string, number>;
export type AgentCounters = {
  recall: { injected: number; noHits: number; skipped: Reasons };
  /** `paired`: queued captures that joined a yielded human turn with its settle reply. */
  capture: { queued: number; paired: number; written: number; alreadyPresent: number; dropped: number; failed: number; skipped: Reasons };
  lastRecallAt?: string;
  lastCaptureAt?: string;
};
export type PalaceHealth = { lastConnect?: { at: string; ok: boolean }; lastOkAt?: string; lastError?: { at: string; class: string } };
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
        recall: { injected: 0, noHits: 0, skipped: {} },
        capture: { queued: 0, paired: 0, written: 0, alreadyPresent: 0, dropped: 0, failed: 0, skipped: {} },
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

  recalled(agentId: string, hits: number): void {
    const counters = this.agent(agentId);
    if (hits === 0) counters.recall.noHits++;
    else counters.recall.injected++;
    counters.lastRecallAt = new Date().toISOString();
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
  }

  palaceError(error: unknown, connect = false): void {
    const at = new Date().toISOString();
    this.palace.lastError = { at, class: errorClass(error) };
    if (connect) this.palace.lastConnect = { at, ok: false };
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

/** Plain-text status for the operator command. */
export function formatStatus(params: {
  version: string;
  palace: PalaceHealth;
  agents: Record<string, AgentCounters>;
  enabled: (agentId: string) => boolean;
  autoRecall: boolean;
  autoCapture: boolean;
  /** ConfigError message when the live config is invalid (memory is off until it's fixed). */
  configError?: string;
  config?: ConfigHealth;
}): string {
  const { palace } = params;
  const lines = [
    `mempalace-memory ${params.version} (auto-recall ${params.autoRecall ? "on" : "off"}, auto-capture ${params.autoCapture ? "on" : "off"})`,
    ...(params.configError
      ? [`config: INVALID, memory is off until fixed: ${params.configError} (${params.config?.invalidChecks ?? 0} checks failed)`]
      : []),
    `palace: last connect ${palace.lastConnect ? `${palace.lastConnect.ok ? "ok" : "failed"} at ${palace.lastConnect.at}` : "not yet"}; ` +
      `last ok ${palace.lastOkAt ?? "never"}; last error ${palace.lastError ? `${palace.lastError.class} at ${palace.lastError.at}` : "none"}`,
  ];
  const ids = Object.keys(params.agents).sort();
  if (ids.length === 0) lines.push("no recall or capture activity since the plugin loaded");
  for (const id of ids) {
    const { recall, capture, lastRecallAt, lastCaptureAt } = params.agents[id]!;
    lines.push(
      `agent ${id}: memory ${id === OVERFLOW ? "n/a (other agents)" : params.enabled(id) ? "enabled" : "disabled"}`,
      `  recall: ${recall.injected} injected, ${recall.noHits} no hits, last ${lastRecallAt ?? "never"}; skipped: ${reasons(recall.skipped)}`,
      `  capture: ${capture.queued} queued, ${capture.paired} paired, ${capture.written} written, ${capture.alreadyPresent} already present, ` +
        `${capture.dropped} dropped, ${capture.failed} failed, last ${lastCaptureAt ?? "never"}; skipped: ${reasons(capture.skipped)}`,
    );
  }
  lines.push("Counters reset when the plugin reloads.");
  return lines.join("\n");
}
