import { normalizeAgentId } from "openclaw/plugin-sdk/routing";

export type SecretRefInput = { source: "env" | "file" | "exec" | "store"; provider: string; id: string };
export type LogLevel = "debug" | "info" | "warn" | "error";

/** Opt-in for a shared conversation (group, channel, thread or another sender's DM). */
export type ConversationRule = {
  /** Glob over the host-minted conversation session key, e.g. "agent:*:discord:channel:123*". */
  match: string;
  recall: boolean;
  capture: boolean;
  /** Narrower recall scope for this conversation; defaults to the global scope. */
  recallWings?: string[];
  archiveRoom?: string;
};

export type PalaceConfig = {
  url: string;
  apiKey: string | SecretRefInput;
  autoRecall: boolean;
  autoCapture: boolean;
  recallLimit: number;
  recallTimeoutMs: number;
  getTimeoutMs: number;
  maxDistance: number;
  recallWings?: string[];
  excludeWings: string[];
  archiveWing: string;
  archiveRoom?: string;
  /** Archive room per agent, keyed by normalized agent id. */
  agentRooms?: Map<string, string>;
  conversations: ConversationRule[];
  logLevel: LogLevel;
};

export const DEFAULTS = {
  autoRecall: true,
  autoCapture: true,
  recallLimit: 3,
  recallTimeoutMs: 3000,
  // MemPalace 3.9.0 get_drawer takes 7-10s (upstream #2619, fixed in 3.11.0).
  getTimeoutMs: 15_000,
  maxDistance: 1.0,
  excludeWings: ["source-*"],
  archiveWing: "openclaw_conversations",
  logLevel: "info" as LogLevel,
};

const KEYS = new Set([
  "url", "apiKey", "autoRecall", "autoCapture", "recallLimit", "recallTimeoutMs", "getTimeoutMs", "maxDistance",
  "recallWings", "excludeWings", "archiveWing", "archiveRoom", "agentRooms", "conversations", "logLevel",
]);
const NAME = /^[A-Za-z0-9][A-Za-z0-9 _.-]{0,79}$/;
const WING_PATTERN = /^[A-Za-z0-9][A-Za-z0-9 _.-]{0,79}\*?$/;

export class ConfigError extends Error {}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isSecretRef(value: unknown): value is SecretRefInput {
  return (
    isRecord(value) &&
    ["env", "file", "exec", "store"].includes(value.source as string) &&
    typeof value.provider === "string" && value.provider.length > 0 &&
    typeof value.id === "string" && value.id.length > 0
  );
}

type Raw = Record<string, unknown>;
const bool = (raw: Raw, key: string, fallback: boolean): boolean => {
  if (raw[key] !== undefined && typeof raw[key] !== "boolean") throw new ConfigError(`${key} must be a boolean`);
  return (raw[key] as boolean | undefined) ?? fallback;
};
const num = (raw: Raw, key: string, fallback: number, min: number, max: number): number => {
  const value = raw[key] ?? fallback;
  if (typeof value !== "number" || !(value >= min && value <= max)) throw new ConfigError(`${key} must be a number between ${min} and ${max}`);
  return value;
};
const name = (raw: Raw, key: string): string | undefined => {
  if (raw[key] !== undefined && (typeof raw[key] !== "string" || !NAME.test(raw[key] as string))) {
    throw new ConfigError(`${key} is not a valid wing/room name`);
  }
  return raw[key] as string | undefined;
};

function names(raw: Record<string, unknown>, key: string): string[] | undefined {
  const value = raw[key];
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length > 50) throw new ConfigError(`${key} must be an array of at most 50 wing names`);
  return value.map((entry, i) => {
    if (typeof entry !== "string" || !WING_PATTERN.test(entry)) throw new ConfigError(`${key}[${i}] is not a valid wing name or prefix*`);
    return entry;
  });
}

const MAX_AGENT_ROOMS = 100;

function agentRooms(raw: Raw): Map<string, string> | undefined {
  const value = raw.agentRooms;
  if (value === undefined) return undefined;
  if (!isRecord(value)) throw new ConfigError("agentRooms must be an object mapping agent ids to room names");
  const entries = Object.entries(value);
  if (entries.length > MAX_AGENT_ROOMS) throw new ConfigError(`agentRooms must have at most ${MAX_AGENT_ROOMS} entries`);
  const rooms = new Map<string, string>();
  for (const [key, room] of entries) {
    if (!key.trim()) throw new ConfigError("agentRooms keys must be non-empty agent ids");
    if (typeof room !== "string" || !NAME.test(room)) throw new ConfigError(`agentRooms[${JSON.stringify(key)}] is not a valid room name`);
    const agentId = normalizeAgentId(key);
    if (rooms.has(agentId) && rooms.get(agentId) !== room) {
      throw new ConfigError(`agentRooms has conflicting rooms for agent ${JSON.stringify(agentId)}`);
    }
    rooms.set(agentId, room);
  }
  return rooms;
}

/** Room for captured turns: conversation rule, then agentRooms, then archiveRoom, then the agent id. */
export function captureRoom(
  cfg: Pick<PalaceConfig, "agentRooms" | "archiveRoom">,
  agentId: string,
  rule?: Pick<ConversationRule, "archiveRoom">,
): string {
  return rule?.archiveRoom ?? cfg.agentRooms?.get(normalizeAgentId(agentId)) ?? cfg.archiveRoom ?? agentId;
}

const RULE_KEYS = new Set(["match", "recall", "capture", "recallWings", "archiveRoom"]);
const MATCH = /^[A-Za-z0-9*][A-Za-z0-9*:_.@+-]{0,199}$/;

function conversations(raw: Raw): ConversationRule[] {
  const value = raw.conversations;
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 50) throw new ConfigError("conversations must be an array of at most 50 rules");
  return value.map((rule, i) => {
    if (!isRecord(rule)) throw new ConfigError(`conversations[${i}] must be an object`);
    for (const key of Object.keys(rule)) {
      if (!RULE_KEYS.has(key)) throw new ConfigError(`conversations[${i}] has unknown key ${JSON.stringify(key)}`);
    }
    if (typeof rule.match !== "string" || !MATCH.test(rule.match)) {
      throw new ConfigError(`conversations[${i}].match must be a session key glob such as agent:*:discord:channel:123*`);
    }
    return {
      match: rule.match,
      recall: bool(rule, "recall", false),
      capture: bool(rule, "capture", false),
      recallWings: names(rule, "recallWings"),
      archiveRoom: name(rule, "archiveRoom"),
    };
  });
}

const globCache = new Map<string, RegExp>();
function glob(pattern: string): RegExp {
  let re = globCache.get(pattern);
  if (!re) {
    re = new RegExp(`^${pattern.split("*").map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*")}$`, "i");
    globCache.set(pattern, re);
  }
  return re;
}

/** First rule whose glob matches the conversation's session key. */
export function conversationRule(cfg: Pick<PalaceConfig, "conversations">, sessionKey: string): ConversationRule | undefined {
  return cfg.conversations.find((rule) => glob(rule.match).test(sessionKey));
}

/** Validates plugin config; throws ConfigError with a message that never contains the API key. */
export function parseConfig(input: unknown): PalaceConfig {
  if (!isRecord(input)) throw new ConfigError("config is missing; set url and apiKey");
  for (const key of Object.keys(input)) {
    if (!KEYS.has(key)) throw new ConfigError(`unknown config key ${JSON.stringify(key)}`);
  }
  let url: URL;
  try {
    url = new URL(String(input.url ?? ""));
  } catch {
    throw new ConfigError("url must be an absolute https URL");
  }
  const loopback = ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) {
    throw new ConfigError("url must use https (plain http is allowed only for loopback)");
  }
  if (url.username || url.password) throw new ConfigError("url must not embed credentials");
  const apiKey = input.apiKey;
  if (!(typeof apiKey === "string" && apiKey.trim()) && !isSecretRef(apiKey)) {
    throw new ConfigError("apiKey must be a SecretRef {source, provider, id} or a non-empty string");
  }
  const logLevel = input.logLevel ?? DEFAULTS.logLevel;
  if (!["debug", "info", "warn", "error"].includes(logLevel as string)) {
    throw new ConfigError("logLevel must be debug, info, warn or error");
  }
  return {
    url: url.toString(),
    apiKey: apiKey as PalaceConfig["apiKey"],
    autoRecall: bool(input, "autoRecall", DEFAULTS.autoRecall),
    autoCapture: bool(input, "autoCapture", DEFAULTS.autoCapture),
    recallLimit: num(input, "recallLimit", DEFAULTS.recallLimit, 1, 10),
    recallTimeoutMs: num(input, "recallTimeoutMs", DEFAULTS.recallTimeoutMs, 200, 30_000),
    getTimeoutMs: num(input, "getTimeoutMs", DEFAULTS.getTimeoutMs, 200, 60_000),
    maxDistance: num(input, "maxDistance", DEFAULTS.maxDistance, 0.05, 2),
    recallWings: names(input, "recallWings"),
    excludeWings: names(input, "excludeWings") ?? DEFAULTS.excludeWings,
    archiveWing: name(input, "archiveWing") ?? DEFAULTS.archiveWing,
    archiveRoom: name(input, "archiveRoom"),
    agentRooms: agentRooms(input),
    conversations: conversations(input),
    logLevel: logLevel as LogLevel,
  };
}

// MemPalace 3.12 normalizes new wing names (source-x is stored as source_x); match either spelling.
const canon = (value: string) => value.toLowerCase().replace(/[-_ .]+/g, "_");

function matches(wing: string, pattern: string): boolean {
  const w = canon(wing);
  return pattern.endsWith("*") ? w.startsWith(canon(pattern.slice(0, -1))) : w === canon(pattern);
}

/** Allow list first (when set), then exclusions; exclusions always win. */
export function wingAllowed(cfg: Pick<PalaceConfig, "recallWings" | "excludeWings">, wing: string): boolean {
  if (cfg.recallWings && !cfg.recallWings.some((p) => matches(wing, p))) return false;
  return !cfg.excludeWings.some((p) => matches(wing, p));
}
