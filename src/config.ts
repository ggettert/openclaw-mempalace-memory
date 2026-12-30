import { createHash } from "node:crypto";
import { normalizeAgentId } from "openclaw/plugin-sdk/routing";

export type SecretRefInput = { source: "env" | "file" | "exec" | "store"; provider: string; id: string };
export type LogLevel = "debug" | "info" | "warn" | "error";
/** How the API key is sent: `Authorization: Bearer <key>` (official `mempalace serve`) or `X-Api-Key: <key>`. */
export type AuthScheme = "bearer" | "x-api-key";
export const AUTH_SCHEMES: readonly AuthScheme[] = ["bearer", "x-api-key"];

/** Opt-in for a shared conversation (group, channel, thread or another sender's DM). */
export type ConversationRule = {
  /** Segment glob over the host-minted conversation session key, e.g. "agent:*:discord:channel:123:**". */
  match: string;
  recall: boolean;
  capture: boolean;
  /** Wings besides its own archive room this conversation may recall; unset means none (never the global list). */
  recallWings?: string[];
  /**
   * Rooms (`wing/room` or `wing/room*`) that limit what recallWings grants: when set, only these
   * rooms of those wings are recalled. Never widens: every entry's wing must also be in recallWings,
   * and the archive wing (reached only through the rule's own room) can't be named.
   */
  recallRooms?: RoomPattern[];
  archiveRoom?: string;
  /** Readable part of the derived room: `<owner room>-<label>-<hash8>-shared` (archiveRoom unset). */
  label?: string;
  /** Compiled `match`. */
  re: RegExp;
};

/** One `recallRooms` entry: an exact room, or a room-name prefix (`wing/room*`), in one exact wing. */
export type RoomPattern = { wing: string; room: string; prefix: boolean };

/** Automation sessions that may be captured on opt-in (`captureAutomation`). */
export type AutomationKind = "cron" | "heartbeat" | "subagents";
export const AUTOMATION_KINDS: readonly AutomationKind[] = ["cron", "heartbeat", "subagents"];

export type PalaceConfig = {
  url: string;
  /** Absent only for a loopback url: then no auth header is sent. */
  apiKey?: string | SecretRefInput;
  authScheme: AuthScheme;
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
  /** When false (default), an agent recalls only its own rooms in the archive wing. */
  shareArchiveAcrossAgents: boolean;
  /** When false (default), owner-private reads never see turns captured in shared conversations. */
  recallSharedInPrivate: boolean;
  /**
   * When false (default), auto-recall skips turns the host started (exec completions, sessions_send
   * messages, settle and announce wakes): their input isn't what a person asked. memory_recall still works.
   */
  recallOnHostTurns: boolean;
  /**
   * When true, a settle run's `conversation` audience rooted at the owner's own session counts as
   * owner-private for pairing a delegated turn (docs/privacy-and-security.md, "Delegated turns").
   * Off by default: it trusts every Gateway client with `operator.write` not to forge settle runs.
   */
  trustSettleAudience: boolean;
  /**
   * Opt-in capture of automation runs per kind, all off by default. Owner-private audiences only;
   * each kind archives to `<owner room>-<kind>` (automationRoom).
   */
  captureAutomation: Record<AutomationKind, boolean>;
  /** Recall searches the plugin's capture rooms only for drawers filed in the last N days (unset: no limit). Notes and other wings are unaffected. */
  conversationRecallMaxAgeDays?: number;
  logLevel: LogLevel;
};

export const DEFAULTS = {
  authScheme: "bearer" as AuthScheme,
  autoRecall: true,
  autoCapture: true,
  recallLimit: 3,
  recallTimeoutMs: 3000,
  // Same as recallTimeoutMs. MemPalace 3.9.0 needs ~15s here (slow get_drawer, upstream #2619, fixed in 3.11.0).
  getTimeoutMs: 3000,
  // Spot check on a ~10k-drawer palace: relevant hits at 0.10-0.58, noise from 0.61 up. Palace-dependent.
  maxDistance: 0.6,
  excludeWings: ["source-*"],
  archiveWing: "openclaw_conversations",
  shareArchiveAcrossAgents: false,
  recallSharedInPrivate: false,
  recallOnHostTurns: false,
  trustSettleAudience: false,
  logLevel: "info" as LogLevel,
};

const automationOff = (): Record<AutomationKind, boolean> => ({ cron: false, heartbeat: false, subagents: false });

const KEYS = new Set([
  "url", "apiKey", "authScheme", "autoRecall", "autoCapture", "recallLimit", "recallTimeoutMs", "getTimeoutMs", "maxDistance",
  "recallWings", "excludeWings", "archiveWing", "archiveRoom", "agentRooms", "conversations", "shareArchiveAcrossAgents",
  "recallSharedInPrivate", "recallOnHostTurns", "trustSettleAudience", "captureAutomation", "conversationRecallMaxAgeDays",
  "logLevel",
]);
// Mirrored as `pattern` in openclaw.plugin.json; test/schema.test.mjs keeps them in sync.
export const NAME = /^[A-Za-z0-9][A-Za-z0-9 _.-]{0,79}$/;
const WING_PATTERN = /^[A-Za-z0-9][A-Za-z0-9 _.-]{0,79}\*?$/;
// `wing/room` or `wing/room*`: an exact wing, and a room or room prefix. Mirrored in openclaw.plugin.json.
export const ROOM_PATTERN = /^([A-Za-z0-9][A-Za-z0-9 _.-]{0,79})\/([A-Za-z0-9][A-Za-z0-9 _.-]{0,79})(\*?)$/;
/** Printable ASCII without spaces: what an HTTP header value can carry without echoing it in an error. */
const API_KEY_PATTERN = /^[\x21-\x7e]+$/;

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

/** Trimmed API key, or a ConfigError that never contains the value. */
export function validApiKey(value: unknown, source = "apiKey"): string {
  if (typeof value !== "string" || !value.trim()) throw new ConfigError(`${source} is empty or not a string`);
  const key = value.trim();
  if (!API_KEY_PATTERN.test(key)) {
    throw new ConfigError(`${source} contains whitespace or control characters; it must be a single line of printable ASCII`);
  }
  return key;
}

type Raw = Record<string, unknown>;
const bool = (raw: Raw, key: string, fallback: boolean): boolean => {
  if (raw[key] !== undefined && typeof raw[key] !== "boolean") throw new ConfigError(`${key} must be a boolean`);
  return (raw[key] as boolean | undefined) ?? fallback;
};
const num = (raw: Raw, key: string, fallback: number, min: number, max: number, integer = true): number => {
  const value = raw[key] ?? fallback;
  if (typeof value !== "number" || !(value >= min && value <= max) || (integer && !Number.isInteger(value))) {
    throw new ConfigError(`${key} must be ${integer ? "an integer" : "a number"} between ${min} and ${max}`);
  }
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

function captureAutomation(raw: Raw): Record<AutomationKind, boolean> {
  const value = raw.captureAutomation;
  if (value === undefined) return automationOff();
  if (!isRecord(value)) throw new ConfigError("captureAutomation must be an object such as { cron: true }");
  for (const key of Object.keys(value)) {
    if (!(AUTOMATION_KINDS as readonly string[]).includes(key)) {
      throw new ConfigError(`captureAutomation has unknown key ${JSON.stringify(key)}; use ${AUTOMATION_KINDS.join(", ")}`);
    }
  }
  const flags = automationOff();
  for (const kind of AUTOMATION_KINDS) {
    if (value[kind] !== undefined && typeof value[kind] !== "boolean") throw new ConfigError(`captureAutomation.${kind} must be a boolean`);
    flags[kind] = (value[kind] as boolean | undefined) ?? false;
  }
  return flags;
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

/**
 * Longest room the plugin writes. MemPalace allows 128, but rooms have always been cut to 60;
 * raising it would rename existing rooms.
 */
export const MAX_ROOM_LENGTH = 60;
const cleanRoom = (value: string) => value.toLowerCase().replace(/[^a-z0-9_.-]+/g, "-");
// MemPalace (sanitize_name) wants a name to start and end with a letter or digit.
const trimEdges = (value: string) => value.replace(/^[-_.]+|[-_.]+$/g, "");
const trimEnd = (value: string) => value.replace(/[-_.]+$/, "");

/**
 * Wing/room names follow MemPalace's id recipe: lower case, safe characters, at most
 * MAX_ROOM_LENGTH, starting and ending with a letter or digit.
 */
export function safeRoom(value: string): string {
  return trimEdges(trimEdges(cleanRoom(value)).slice(0, MAX_ROOM_LENGTH)) || "default";
}

/** True when safeRoom cuts the name to fit MAX_ROOM_LENGTH (not just case or character changes). */
export const roomIsCut = (value: string) => trimEdges(cleanRoom(value)).length > MAX_ROOM_LENGTH;

/**
 * `<base><suffix>` within `max` characters, cutting only the base, so a suffix such as `-notes`
 * or `-shared` always survives and the room can't fall back to the base room itself. `suffix` must
 * already be a safe room fragment that starts with `-` and ends with a letter or digit.
 */
export function joinRoom(base: string, suffix: string, max = MAX_ROOM_LENGTH): string {
  return `${trimEnd(safeRoom(base).slice(0, max - suffix.length)) || "default"}${suffix}`;
}

/** Room for captured turns: conversation rule, then agentRooms, then archiveRoom, then the agent id. */
export function captureRoom(
  cfg: Pick<PalaceConfig, "agentRooms" | "archiveRoom">,
  agentId: string,
  convRule?: Pick<ConversationRule, "archiveRoom">,
): string {
  return convRule?.archiveRoom ?? cfg.agentRooms?.get(normalizeAgentId(agentId)) ?? cfg.archiveRoom ?? agentId;
}

/** Room for the agent's own (owner-private) captured turns. */
export const ownerRoom = (cfg: Pick<PalaceConfig, "agentRooms" | "archiveRoom">, agentId: string) =>
  safeRoom(captureRoom(cfg, agentId));
const NOTES_SUFFIX = "-notes";

/**
 * `<base>-notes`, or `<base>-notes-<topic>` for a topic. Only the base is cut to fit `-notes`, and
 * only the topic is cut to fit a topic, so a topic room always starts with `<notes room>-` (recall
 * scoping and the shared-room guard rely on that). A notes room of 59 or 60 characters leaves no
 * space for a topic: the note goes to the notes room itself. So does a topic with no letter or digit.
 */
function notesName(base: string, topic?: string): string {
  const notes = joinRoom(base, NOTES_SUFFIX);
  const cleanTopic = topic === undefined ? "" : cleanRoom(topic);
  if (!/[a-z0-9]/.test(cleanTopic) || notes.length > MAX_ROOM_LENGTH - 2) return notes;
  return trimEnd(`${notes}-${cleanTopic}`.slice(0, MAX_ROOM_LENGTH));
}

/**
 * Room for `memory_store` notes: `<agentRooms entry>-notes`, else `<agent id>-notes`; a topic becomes
 * `…-notes-<topic>`. Never based on archiveRoom: several agents can share that room, and each agent's
 * notes stay its own.
 */
export const notesRoom = (cfg: Pick<PalaceConfig, "agentRooms">, agentId: string, topic?: string) =>
  notesName(cfg.agentRooms?.get(normalizeAgentId(agentId)) ?? agentId, topic);

/**
 * The agent's notes rooms (no topic) for recall: the current one and, when agentRooms maps the agent,
 * the `<agent id>-notes` room notes went to before agentRooms applied to notes. Drawers aren't moved,
 * so the owner keeps seeing notes stored there.
 */
export function ownNotesRooms(cfg: Pick<PalaceConfig, "agentRooms">, agentId: string): string[] {
  return [...new Set([notesRoom(cfg, agentId), notesName(agentId)])];
}

/** The agent-independent part of ownerRooms and allNotesRooms; roomIndex computes it once. */
type ConfigRooms = { notes: string[]; owners: string[] };
function configRooms(cfg: Pick<PalaceConfig, "agentRooms" | "archiveRoom">): ConfigRooms {
  const entries = [...(cfg.agentRooms ?? [])];
  return {
    notes: entries.flatMap(([key, room]) => [notesName(room), notesName(key)]),
    owners: [...entries.map(([, room]) => safeRoom(room)), ...(cfg.archiveRoom ? [safeRoom(cfg.archiveRoom)] : [])],
  };
}

/** Every notes room (no topic) the config names: this agent's, and each agentRooms agent's, current and legacy. */
function allNotesRooms(cfg: Pick<PalaceConfig, "agentRooms">, agentId: string, base = configRooms(cfg)): Set<string> {
  return new Set([...ownNotesRooms(cfg, agentId), ...base.notes]);
}

const isNotesTopic = (notes: Set<string>, room: string) => [...notes].some((n) => room.startsWith(`${n}-`));
const SHARED_SUFFIX = "-shared";

/** Owner rooms: the agent's own room, every agentRooms room and archiveRoom, and every notes room (see allNotesRooms). */
function ownerRooms(cfg: Pick<PalaceConfig, "agentRooms" | "archiveRoom">, agentId: string, base = configRooms(cfg)): Set<string> {
  return new Set([ownerRoom(cfg, agentId), ...allNotesRooms(cfg, agentId, base), ...base.owners]);
}

/**
 * True for an owner room (see ownerRooms: any configured agent's owner or notes room). Shared-chat
 * text must never be written there. A notes topic isn't included: sharedRoom deliberately turns a
 * rule room inside a notes room into `<room>-shared`, which isSharedRoom then labels shared.
 */
export function isOwnerRoom(cfg: Pick<PalaceConfig, "agentRooms" | "archiveRoom">, agentId: string, room: string): boolean {
  return ownerRooms(cfg, agentId).has(room);
}

/** Longest a rule `label` gets in a derived room, so the owner room keeps at least 19 characters. */
export const MAX_LABEL_LENGTH = 24;
/** A rule label as it appears in a room: cleaned like a room name and cut to MAX_LABEL_LENGTH. */
const labelPart = (label: string) => trimEnd(trimEdges(cleanRoom(label)).slice(0, MAX_LABEL_LENGTH));

/**
 * Room for turns captured in a shared conversation: the rule's archiveRoom, else (and when the
 * archiveRoom names an owner room or `<owner room>-shared`) `<owner room>-<hash8 of the lowercased
 * match>-shared`, one room per rule. A rule `label` makes it `<owner room>-<label>-<hash8>-shared`;
 * only the owner room and the label are ever cut, so `-<hash8>-shared` survives. A label that would
 * turn the room into an owner room or a notes topic (`<notes room>-…`) is ignored. Rules without a
 * label derive exactly the room they always did. An archiveRoom naming a notes room or topic is kept as named, so
 * reservedRoom makes it a `room-collision`. Without a rule: `<owner room>-shared` (the old default,
 * in the owner's shared scope only). Cutting a long base, or an archiveRoom naming another agent's
 * room, can still land on a private room: capture skips it and recall leaves it out (reservedRoom).
 */
export function sharedRoom(
  cfg: Pick<PalaceConfig, "agentRooms" | "archiveRoom">,
  agentId: string,
  rule?: Pick<ConversationRule, "archiveRoom" | "match" | "label">,
): string {
  const base = configRooms(cfg);
  return sharedRoomIn(cfg, agentId, rule, allNotesRooms(cfg, agentId, base), ownerRooms(cfg, agentId, base));
}

/** sharedRoom with the agent's notes and owner rooms already computed (roomClaims reuses them). */
function sharedRoomIn(
  cfg: Pick<PalaceConfig, "agentRooms" | "archiveRoom">,
  agentId: string,
  rule: Pick<ConversationRule, "archiveRoom" | "match" | "label"> | undefined,
  notes: Set<string>,
  owners: Set<string>,
): string {
  const plain = joinRoom(ownerRoom(cfg, agentId), SHARED_SUFFIX);
  if (!rule) return owners.has(plain) || isNotesTopic(notes, plain) ? joinRoom(plain, SHARED_SUFFIX) : plain;
  const room = rule.archiveRoom ? safeRoom(rule.archiveRoom) : undefined;
  if (room && (notes.has(room) || isNotesTopic(notes, room))) return room;
  if (room && !owners.has(room) && room !== plain) return room;
  const hash = createHash("sha256").update(rule.match.toLowerCase()).digest("hex").slice(0, 8);
  const derived = joinRoom(ownerRoom(cfg, agentId), `-${hash}${SHARED_SUFFIX}`);
  if (!rule.label) return derived;
  const labeled = joinRoom(ownerRoom(cfg, agentId), `-${labelPart(rule.label)}-${hash}${SHARED_SUFFIX}`);
  return owners.has(labeled) || isNotesTopic(notes, labeled) ? derived : labeled;
}

/**
 * Up to 2.0.0-alpha.4 the default shared room was `<owner room>-shared` uncut, so an owner room over
 * 53 characters gave a room over 60. Those drawers aren't moved; the owner's shared scope keeps them.
 */
function legacySharedRoom(cfg: Pick<PalaceConfig, "agentRooms" | "archiveRoom">, agentId: string): string | undefined {
  const room = `${ownerRoom(cfg, agentId)}${SHARED_SUFFIX}`;
  return room.length > MAX_ROOM_LENGTH ? room : undefined;
}

/**
 * True for archive rooms that hold shared-conversation captures (see sharedRoom): the agent's shared
 * rooms, every rule's room, and any other `*-shared` room, but never an owner room or notes topic (a
 * `memory_store` topic may legitimately end in "-shared").
 */
export function isSharedRoom(cfg: Pick<PalaceConfig, "conversations" | "agentRooms" | "archiveRoom">, agentId: string, room: string): boolean {
  const r = room.toLowerCase();
  if (ownerRooms(cfg, agentId).has(r)) return false;
  // Up to 2.0.0-beta.1 a rule archiveRoom naming an owner or notes room captured to `<room>-shared`.
  if (cfg.conversations.some((rule) => rule.archiveRoom && joinRoom(safeRoom(rule.archiveRoom), SHARED_SUFFIX) === r)) return true;
  if (isNotesTopic(allNotesRooms(cfg, agentId), r)) return false;
  return r.endsWith(SHARED_SUFFIX) || cfg.conversations.some((rule) => sharedRoom(cfg, agentId, rule) === r);
}

/**
 * True for a room a shared conversation must never read or write: an owner, notes, notes-topic or
 * automation room of any of `agentIds` (every agent the Gateway config lists, not only agentRooms ones).
 */
export function reservedRoom(cfg: Pick<PalaceConfig, "agentRooms" | "archiveRoom">, agentIds: Iterable<string>, room: string): boolean {
  const r = room.toLowerCase();
  return [...agentIds].some(
    (id) => isOwnerRoom(cfg, id, r) || isNotesTopic(allNotesRooms(cfg, id), r) || automationRooms(cfg, id).includes(r),
  );
}

/**
 * Room for an opt-in automation capture: `<owner room>-<kind>` (`-cron`, `-heartbeat`, `-subagents`).
 * Only the owner room is cut (joinRoom), so the suffix always survives and the room is never the
 * owner room itself.
 */
export const automationRoom = (cfg: Pick<PalaceConfig, "agentRooms" | "archiveRoom">, agentId: string, kind: AutomationKind) =>
  joinRoom(ownerRoom(cfg, agentId), `-${kind}`);

/**
 * The agent's automation rooms, every kind whether its capture is on or not, so captures stay
 * recallable after a kind is turned off.
 */
export const automationRooms = (cfg: Pick<PalaceConfig, "agentRooms" | "archiveRoom">, agentId: string) =>
  AUTOMATION_KINDS.map((kind) => automationRoom(cfg, agentId, kind));

/**
 * True when an automation room is one the plugin keeps for something else: an owner or notes room
 * of a configured agent, a notes topic, or a shared-conversation room (a rule's room or any
 * `*-shared` room). The capture path skips (`room-collision`) rather than write there, so
 * owner-private automation output never lands in a room a shared conversation archives to.
 */
export function automationRoomCollides(
  cfg: Pick<PalaceConfig, "conversations" | "agentRooms" | "archiveRoom">,
  agentId: string,
  room: string,
): boolean {
  return isOwnerRoom(cfg, agentId, room) || isNotesTopic(allNotesRooms(cfg, agentId), room) || isSharedRoom(cfg, agentId, room);
}

const RULE_KEYS = new Set(["match", "recall", "capture", "recallWings", "recallRooms", "archiveRoom", "label"]);
// Segments are separated by ":". Each is a literal, "*" (exactly one segment) or "**" (any number of
// segments, including none). Mirrored in openclaw.plugin.json.
const SEGMENT = "(?:\\*\\*|\\*|[A-Za-z0-9_.@+-]+)";
export const MATCH_PATTERN = `^(?=.{1,200}$)${SEGMENT}(?::${SEGMENT})*$`;
const MATCH = new RegExp(MATCH_PATTERN);

/** Compiles a segment glob. "*" never crosses ":", so `…:channel:123` can't match channel 1234. */
export function compileMatch(pattern: string): RegExp {
  const segments = pattern.split(":");
  if (segments.length === 1 && segments[0] === "**") return /^.*$/i;
  let source = "";
  let sep = false;
  segments.forEach((segment, i) => {
    if (segment === "**") {
      source += i === 0 ? "(?:.*:)?" : "(?::.*)?";
      sep = i > 0;
      return;
    }
    source += (sep ? ":" : "") + (segment === "*" ? "[^:]+" : segment.replace(/[.+?^${}()|[\]\\]/g, "\\$&"));
    sep = true;
  });
  return new RegExp(`^${source}$`, "i");
}

/**
 * A rule's recallRooms, as written. Entries only narrow what the rule's own recallWings grant: one
 * whose wing recallWings doesn't cover grants nothing, and one in the archive wing is ignored (a
 * conversation reaches the archive only through its own room). Both are logged (recallRoomWarnings),
 * not rejected, so the manifest schema and parseConfig keep accepting the same configs.
 */
function recallRooms(rule: Raw, i: number): RoomPattern[] | undefined {
  const value = rule.recallRooms;
  if (value === undefined) return undefined;
  const where = `conversations[${i}].recallRooms`;
  if (!Array.isArray(value) || value.length > 50) throw new ConfigError(`${where} must be an array of at most 50 "wing/room" entries`);
  return value.map((entry, j) => {
    const parts = typeof entry === "string" ? ROOM_PATTERN.exec(entry) : null;
    if (!parts) throw new ConfigError(`${where}[${j}] must look like "wing/room" or "wing/room*" (no wildcard in the wing)`);
    const [, wing, room, star] = parts as unknown as [string, string, string, string];
    return { wing, room, prefix: star === "*" };
  });
}

/** recallRooms entries that can never grant anything (see recallRooms); the caller logs them. */
export function recallRoomWarnings(cfg: Pick<PalaceConfig, "conversations" | "archiveWing">): string[] {
  const warnings: string[] = [];
  cfg.conversations.forEach((rule, i) => {
    (rule.recallRooms ?? []).forEach((p, j) => {
      const where = `conversations[${i}].recallRooms[${j}]`;
      if (canon(p.wing) === canon(cfg.archiveWing)) {
        warnings.push(`${where} names the archive wing and is ignored; a conversation recalls only its own room there`);
      } else if (!(rule.recallWings ?? []).some((pattern) => matches(p.wing, pattern))) {
        warnings.push(`${where} names a wing the rule's recallWings don't grant, so it recalls nothing; recallRooms only narrows recallWings`);
      }
    });
  });
  return warnings;
}

/** True when a room of a wing is one a recallRooms entry names. Rooms are case-sensitive, like MemPalace's room filter. */
export function roomPatternMatches(pattern: RoomPattern, wing: string, room: string): boolean {
  return canon(wing) === canon(pattern.wing) && (pattern.prefix ? room.startsWith(pattern.room) : room === pattern.room);
}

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
      throw new ConfigError(
        `conversations[${i}].match must be a session key pattern whose segments are literal, * or **, ` +
          "e.g. agent:*:discord:channel:123 (one channel) or agent:*:discord:channel:123:** (and its threads)",
      );
    }
    if (rule.label !== undefined && (typeof rule.label !== "string" || !NAME.test(rule.label))) {
      throw new ConfigError(`conversations[${i}].label must be 1-80 letters, digits, spaces, _ . or -, starting with a letter or digit`);
    }
    const recallWings = names(rule, "recallWings");
    const rooms = recallRooms(rule, i);
    return {
      match: rule.match,
      recall: bool(rule, "recall", false),
      capture: bool(rule, "capture", false),
      recallWings,
      ...(rooms ? { recallRooms: rooms } : {}),
      archiveRoom: name(rule, "archiveRoom"),
      ...(rule.label !== undefined ? { label: rule.label as string } : {}),
      re: compileMatch(rule.match),
    };
  });
}

/** First rule whose pattern matches the conversation's session key. */
export function conversationRule(cfg: Pick<PalaceConfig, "conversations">, sessionKey: string): ConversationRule | undefined {
  return cfg.conversations.find((rule) => rule.re.test(sessionKey));
}

/** Whether a rule can match sessions of this agent (`agent:<id>:…`). */
export function ruleAppliesTo(rule: Pick<ConversationRule, "match">, agentId: string): boolean {
  const [first, second] = rule.match.toLowerCase().split(":");
  if (first === "**") return true;
  if (first !== "agent" && first !== "*") return false;
  return second === undefined || second === "*" || second === "**" || second === agentId;
}

// ---------------------------------------------------------------------------------------------------
// Room ownership. Every read and every memory_forget decision on the archive wing goes through
// `owns` (archiveAllowed) or `forgetKind` below; nothing else grants access to an archive room.
// ---------------------------------------------------------------------------------------------------

/**
 * How an agent's rooms claim an archive room: exactly, or as a notes-topic prefix (`<notes room>-`).
 * `label` names where the claim comes from: a configured room name as written (before it is
 * cleaned or cut) or the agent's own id, plus the kind of room. Two agents claiming a room under the
 * same label share it on purpose (one archiveRoom, agentRooms value or rule archiveRoom); any other
 * overlap is a collision.
 */
type RoomKind = "owner" | "notes" | "topic" | "automation" | "shared";
type Claim = { room: string; kind: RoomKind; label: string };
type AgentClaim = Claim & { agent: string };

/**
 * Every archive room an agent reads, in scope order (owner, notes, automation, shared; the first
 * rooms get a server-side room filter, palace.ts MAX_ROOM_FANOUT). A `topic` claim is a prefix.
 */
function roomClaims(cfg: Pick<PalaceConfig, "conversations" | "agentRooms" | "archiveRoom">, agentId: string, base = configRooms(cfg)): Claim[] {
  const id = normalizeAgentId(agentId);
  const mapped = cfg.agentRooms?.get(id);
  const configured = mapped ?? cfg.archiveRoom;
  const origin = configured === undefined ? `id:${id}` : `room:${configured}`;
  const claims: Claim[] = [{ room: ownerRoom(cfg, id), kind: "owner", label: `owner:${origin}` }];
  // The current notes room, and the legacy `<agent id>-notes` when agentRooms moved it.
  const notes: [string, string][] = [[notesName(mapped ?? id), mapped === undefined ? `notes:id:${id}` : `notes:room:${mapped}`]];
  if (mapped !== undefined && notesName(id) !== notes[0]![0]) notes.push([notesName(id), `notes:id:${id}`]);
  for (const [room, label] of notes) claims.push({ room, kind: "notes", label });
  for (const kind of AUTOMATION_KINDS) claims.push({ room: automationRoom(cfg, id, kind), kind: "automation", label: `${kind}:${origin}` });
  const allNotes = allNotesRooms(cfg, id, base);
  const owners = ownerRooms(cfg, id, base);
  claims.push({ room: sharedRoomIn(cfg, id, undefined, allNotes, owners), kind: "shared", label: `shared:default:${origin}` });
  const legacy = legacySharedRoom(cfg, id);
  if (legacy) claims.push({ room: legacy, kind: "shared", label: `shared:legacy:${origin}` });
  for (const convRule of cfg.conversations) {
    if (!convRule.capture || !ruleAppliesTo(convRule, id)) continue;
    const room = sharedRoomIn(cfg, id, convRule, allNotes, owners);
    const named = convRule.archiveRoom !== undefined && room === safeRoom(convRule.archiveRoom);
    const label = named ? `shared:rule-room:${convRule.archiveRoom}` : `shared:rule-hash:${id}:${convRule.match.toLowerCase()}`;
    claims.push({ room, kind: "shared", label });
  }
  for (const [room, label] of notes) claims.push({ room: `${room}-`, kind: "topic", label: `topic-${label}` });
  return claims;
}

const covers = (claim: Pick<Claim, "room" | "kind">, room: string) => (claim.kind === "topic" ? room.startsWith(claim.room) : room === claim.room);
/** Some of these claims cover the room as a notes room or notes topic, and none as a capture room (owner, automation, shared). */
const holdsNotes = (claims: readonly Pick<Claim, "room" | "kind">[], room: string) => {
  const kinds = claims.filter((c) => covers(c, room)).map((c) => c.kind);
  return kinds.length > 0 && kinds.every((kind) => kind === "notes" || kind === "topic");
};
const MAX_CACHED_CLAIMS = 512;

/** Who claims an archive room, from one agent's point of view (see roomIndex). */
export type RoomOwners = {
  readonly self: string;
  /** This agent's rooms (roomClaims order); a `topic` room is a `<notes room>-` prefix. */
  readonly rooms: readonly { room: string; kind: RoomKind }[];
  /** False when the Gateway's agent list couldn't be read: headerless drawers are then no one's. */
  readonly known: boolean;
  /** One of this agent's exact rooms (owner, automation, notes or shared), not a notes topic. */
  exact(room: string): boolean;
  /** One of this agent's notes rooms or notes topics, and none of its capture rooms. Case-sensitive, like MemPalace's room filter. */
  notes(room: string): boolean;
  /** Another known agent claims the room under a different label (a collision). */
  ambiguous(room: string): boolean;
  /** Another known agent claims the room, even under the same label (a deliberate share). */
  claimedByOthers(room: string): boolean;
  /** `agentId` (known or not) claims the room under one of this agent's labels for it. */
  sharesWith(room: string, agentId: string): boolean;
};

/** Every agent's room claims for one config, built lazily and cached per agent. */
export type RoomIndex = {
  readonly known: boolean;
  owners(agentId: string): RoomOwners;
  /** A notes room or notes topic of `agentId` or another known agent, and none of their capture rooms. Case-sensitive. */
  notes(room: string, agentId: string): boolean;
  /** Agent pairs whose rooms overlap under different labels (empty when nothing collides). */
  collisions(): { pairs: number; samples: string[] };
};

/** Cache key for roomIndex: every input the claims depend on. */
export const roomIndexKey = (
  cfg: Pick<PalaceConfig, "conversations" | "agentRooms" | "archiveRoom">,
  agentIds: readonly string[] | undefined,
) =>
  JSON.stringify([
    agentIds ?? null,
    [...(cfg.agentRooms ?? [])],
    cfg.archiveRoom ?? null,
    cfg.conversations.map((r) => [r.match, r.capture, r.archiveRoom ?? null, r.label ?? null]),
  ]);

/**
 * Room claims of every known agent: the Gateway's agent list (`agentIds`, required; undefined when
 * it couldn't be read) plus every agentRooms key. Claims are compared after names are cleaned and
 * cut. Callers keep one index per roomIndexKey; building it is the expensive part.
 */
export function roomIndex(cfg: Pick<PalaceConfig, "conversations" | "agentRooms" | "archiveRoom">, agentIds: readonly string[] | undefined): RoomIndex {
  const known = agentIds !== undefined;
  const agents = [...new Set([...(agentIds ?? []), ...(cfg.agentRooms?.keys() ?? [])].map(normalizeAgentId))].sort();
  const base = configRooms(cfg);
  const claimCache = new Map<string, Claim[]>();
  const claimsOf = (agentId: string): Claim[] => {
    const id = normalizeAgentId(agentId);
    const cached = claimCache.get(id);
    if (cached) return cached;
    const claims = roomClaims(cfg, id, base);
    if (claimCache.size < MAX_CACHED_CLAIMS) claimCache.set(id, claims);
    return claims;
  };
  // Exact rooms and topic prefixes (each ends in "-"), keyed by room.
  let table: { exact: Map<string, AgentClaim[]>; prefix: Map<string, AgentClaim[]> } | undefined;
  const lookup = () => {
    if (table) return table;
    table = { exact: new Map(), prefix: new Map() };
    for (const agent of agents) {
      for (const claim of claimsOf(agent)) {
        const map = claim.kind === "topic" ? table.prefix : table.exact;
        map.set(claim.room, [...(map.get(claim.room) ?? []), { ...claim, agent }]);
      }
    }
    return table;
  };
  /** Topic claims whose prefix the room starts with: only prefixes ending at one of its dashes. */
  const prefixesOf = (room: string): AgentClaim[] => {
    const found: AgentClaim[] = [];
    for (let i = room.indexOf("-"); i >= 0; i = room.indexOf("-", i + 1)) found.push(...(lookup().prefix.get(room.slice(0, i + 1)) ?? []));
    return found;
  };
  const covering = (room: string): AgentClaim[] => [...(lookup().exact.get(room) ?? []), ...prefixesOf(room)];
  const ownersCache = new Map<string, RoomOwners>();
  const owners = (agentId: string): RoomOwners => {
    const self = normalizeAgentId(agentId);
    const cached = ownersCache.get(self);
    if (cached) return cached;
    const labels = (claims: Claim[], room: string) => claims.filter((c) => covers(c, room)).map((c) => c.label);
    const others = (room: string) => covering(room).filter((c) => c.agent !== self);
    const result: RoomOwners = {
      self,
      rooms: claimsOf(self).map(({ room, kind }) => ({ room, kind })),
      known,
      exact: (room) => claimsOf(self).some((c) => c.kind !== "topic" && c.room === room.toLowerCase()),
      notes: (room) => holdsNotes(claimsOf(self), room),
      ambiguous: (room) => {
        const r = room.toLowerCase();
        const theirs = others(r).map((c) => c.label);
        return theirs.length > 0 && new Set([...labels(claimsOf(self), r), ...theirs]).size > 1;
      },
      claimedByOthers: (room) => others(room.toLowerCase()).length > 0,
      sharesWith: (room, agentId) => {
        const r = room.toLowerCase();
        const mine = new Set(labels(claimsOf(self), r));
        return labels(claimsOf(agentId), r).some((label) => mine.has(label));
      },
    };
    if (ownersCache.size < MAX_CACHED_CLAIMS) ownersCache.set(self, result);
    return result;
  };
  let found: { pairs: number; samples: string[] } | undefined;
  const collisions = () => {
    if (found) return found;
    const { exact, prefix } = lookup();
    const pairs = new Map<string, Set<string>>();
    const show = (c: Claim) => (c.kind === "topic" ? `${c.room}*` : c.room);
    const note = (x: AgentClaim, y: AgentClaim, room: string) => {
      if (x.agent === y.agent || x.label === y.label) return;
      const key = `${JSON.stringify(x.agent < y.agent ? x.agent : y.agent)} and ${JSON.stringify(x.agent < y.agent ? y.agent : x.agent)}`;
      const rooms = pairs.get(key) ?? new Set<string>();
      if (rooms.size < 3) rooms.add(JSON.stringify(room));
      pairs.set(key, rooms);
    };
    for (const [room, claims] of exact) {
      const all = [...claims, ...prefixesOf(room)];
      for (const x of all) for (const y of all) note(x, y, room);
    }
    // Two notes-topic spaces, one inside (or equal to) the other.
    for (const [room, claims] of prefix) {
      const all = [...claims, ...prefixesOf(room.slice(0, -1))];
      for (const x of claims) for (const y of all) note(x, y, show(x));
    }
    const samples = [...pairs].sort(([a], [b]) => a.localeCompare(b)).map(([agentsKey, rooms]) => `${agentsKey} (${[...rooms].join(", ")})`);
    found = { pairs: pairs.size, samples };
    return found;
  };
  const notes = (room: string, agentId: string) => {
    const self = normalizeAgentId(agentId);
    // Self's own claims too: it may be missing from the agent list.
    return holdsNotes([...claimsOf(self), ...covering(room).filter((c) => c.agent !== self)], room);
  };
  return { known, owners, notes, collisions };
}

/** Uncached owners of one agent's rooms, for one-off checks and tests. */
export const roomOwners = (
  cfg: Pick<PalaceConfig, "conversations" | "agentRooms" | "archiveRoom">,
  agentId: string,
  agentIds: readonly string[] | undefined,
) => roomIndex(cfg, agentIds).owners(agentId);

/** At most this many agent pairs are named in the collision warning and status line. */
const MAX_COLLISION_SAMPLES = 3;

/** The collision warning (one line), or undefined when no agent rooms overlap. */
export function roomCollisionWarning(index: RoomIndex, { shareArchiveAcrossAgents = false } = {}): string | undefined {
  const { pairs, samples } = index.collisions();
  if (pairs === 0) return undefined;
  const more = pairs > MAX_COLLISION_SAMPLES ? `, and ${pairs - MAX_COLLISION_SAMPLES} more` : "";
  const scope = shareArchiveAcrossAgents ? "memory_forget" : "recall and memory_forget";
  return (
    `${pairs} pair${pairs === 1 ? " of agents has" : "s of agents have"} overlapping archive rooms: ` +
    `${samples.slice(0, MAX_COLLISION_SAMPLES).join("; ")}${more}. There ${scope} use only drawers whose plugin header names the agent; ` +
    "give one agent of each pair an agentRooms entry"
  );
}

/** Plugin header fields that ownership depends on (see captureHeader in policy.ts). */
export type OwnerHeader = { agent?: string; source?: string };

/**
 * The ownership rule, in one place. A drawer in one of the agent's archive rooms is its own when:
 * - its plugin header names this agent; or
 * - its header names another agent that claims the room under the same label (a deliberate share
 *   such as one archiveRoom), and it isn't a note (notes are never shared); or
 * - it has no header, sits in one of the agent's exact rooms (never a notes topic, matched only by
 *   prefix), the Gateway's agent list is known, and no known agent claims the room differently.
 */
function owns(owners: RoomOwners, room: string, exact: boolean, header: OwnerHeader | undefined): boolean {
  if (header?.agent) {
    const agent = normalizeAgentId(header.agent);
    if (agent === owners.self) return true;
    return header.source !== "note" && owners.sharesWith(room, agent);
  }
  return exact && owners.known && !owners.ambiguous(room);
}

/**
 * Which of this agent's own archive rooms a room is for `memory_forget` (from its cached claims):
 * `notes` (its notes rooms, current and legacy `<agent id>-notes`, and their topics) or `capture`
 * (its owner room and its `-cron` / `-heartbeat` / `-subagents` automation rooms). Shared rooms and
 * other agents' rooms are neither.
 */
function forgetRoomKind(cfg: Pick<PalaceConfig, "conversations">, owners: RoomOwners, room: string): "notes" | "capture" | undefined {
  const r = room.toLowerCase();
  const kinds = owners.rooms.filter((c) => (c.kind === "topic" ? r.startsWith(c.room) : r === c.room)).map((c) => c.kind);
  if (kinds.length === 0 || kinds.includes("shared")) return undefined;
  if (kinds.includes("owner") || kinds.includes("automation")) return "capture";
  // Up to 2.0.0-beta.1 a rule archiveRoom naming a notes room captured to `<room>-shared`.
  if (cfg.conversations.some((c) => c.archiveRoom && joinRoom(safeRoom(c.archiveRoom), SHARED_SUFFIX) === r)) return undefined;
  return "notes";
}

/**
 * The whole memory_forget decision for one drawer: its room kind (forgetRoomKind) and its header.
 * A header must name this agent: an owner-private turn in a capture room, a note or owner-private
 * turn in a notes room. A headerless drawer qualifies only in an exact notes room no other known
 * agent claims; `candidate` (listing search hits, whose later chunks carry no header) also accepts
 * one in an exact capture room no other agent claims, since the whole drawer is checked again by id
 * before anything is removed.
 */
export function forgetKind(
  cfg: Pick<PalaceConfig, "conversations" | "agentRooms" | "archiveRoom">,
  owners: RoomOwners,
  room: string,
  header: OwnerHeader | undefined,
  { candidate = false } = {},
): "notes" | "capture" | undefined {
  const kind = forgetRoomKind(cfg, owners, room);
  if (!kind) return undefined;
  if (header?.agent) {
    if (normalizeAgentId(header.agent) !== owners.self) return undefined;
    const sources = kind === "capture" ? ["private"] : ["note", "private"];
    return sources.includes(header.source ?? "") ? kind : undefined;
  }
  if (!owners.known || !owners.exact(room) || owners.claimedByOthers(room)) return undefined;
  return kind === "notes" || candidate ? kind : undefined;
}

/** Archive rooms an agent may recall when the archive isn't shared across agents. */
export type ArchiveScope = { wing: string; rooms: Set<string>; notesPrefixes: string[]; owners: RoomOwners };

function scopeOf(cfg: PalaceConfig, agentId: string, index: RoomIndex, shared: boolean): ArchiveScope {
  const owners = index.owners(agentId);
  // Automation rooms hold owner-private captures only (the capture path requires that audience).
  const rooms = owners.rooms.filter((r) => r.kind !== "topic" && (shared || r.kind !== "shared")).map((r) => r.room);
  const notesPrefixes = owners.rooms.filter((r) => r.kind === "topic").map((r) => r.room);
  return { wing: cfg.archiveWing, rooms: new Set(rooms), notesPrefixes, owners };
}

/** `shared: false` leaves out the agent's shared-conversation rooms (owner-private reads by default). */
export function archiveScope(cfg: PalaceConfig, agentId: string, index: RoomIndex, { shared = true } = {}): ArchiveScope | undefined {
  return cfg.shareArchiveAcrossAgents ? undefined : scopeOf(cfg, agentId, index, shared);
}

/**
 * Archive rooms `memory_forget` searches by query: the agent's own owner, notes (and topics) and
 * automation rooms, never its shared rooms. Each hit is still checked with forgetKind.
 */
export const forgetScope = (cfg: PalaceConfig, agentId: string, index: RoomIndex): ArchiveScope => scopeOf(cfg, agentId, index, false);

/**
 * False for a drawer outside the scope's archive rooms or not this agent's own there (see owns).
 * `header` is the drawer's plugin header (captureHeader), undefined when it has none.
 */
export function archiveAllowed(scope: ArchiveScope | undefined, wing: string, room: string, header: OwnerHeader | undefined): boolean {
  if (!scope || canon(wing) !== canon(scope.wing)) return true;
  const r = room.toLowerCase();
  const exact = scope.rooms.has(r);
  if (!exact && !scope.notesPrefixes.some((prefix) => r.startsWith(prefix))) return false;
  return owns(scope.owners, r, exact, header);
}

/** Hosts a MemPalace server on this machine listens on; the only ones where apiKey may be omitted. */
export function isLoopbackHost(hostname: string): boolean {
  return ["127.0.0.1", "localhost", "[::1]"].includes(hostname.toLowerCase());
}

/** Validates plugin config; throws ConfigError with a message that never contains the API key. */
export function parseConfig(input: unknown): PalaceConfig {
  if (!isRecord(input)) throw new ConfigError("config is missing; set url (and apiKey unless the url is loopback)");
  for (const key of Object.keys(input)) {
    if (!KEYS.has(key)) throw new ConfigError(`unknown config key ${JSON.stringify(key)}`);
  }
  let url: URL;
  try {
    url = new URL(String(input.url ?? ""));
  } catch {
    throw new ConfigError("url must be an absolute URL (https, or http on loopback)");
  }
  const loopback = isLoopbackHost(url.hostname);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) {
    throw new ConfigError("url must use https (plain http is allowed only for loopback)");
  }
  if (url.username || url.password) throw new ConfigError("url must not embed credentials");
  const apiKey = input.apiKey;
  // A loopback server (`mempalace serve` on 127.0.0.1) needs no token unless it was given one.
  if (apiKey === undefined && !loopback) {
    throw new ConfigError("apiKey is required unless the url is loopback (127.0.0.1, localhost or [::1])");
  }
  if (apiKey !== undefined && !isSecretRef(apiKey)) {
    if (!(typeof apiKey === "string" && apiKey.trim())) {
      throw new ConfigError("apiKey must be a SecretRef {source, provider, id} or a non-empty string");
    }
    validApiKey(apiKey);
  }
  const authScheme = input.authScheme === undefined ? DEFAULTS.authScheme : input.authScheme;
  if (!AUTH_SCHEMES.includes(authScheme as AuthScheme)) throw new ConfigError("authScheme must be bearer or x-api-key");
  const logLevel = input.logLevel ?? DEFAULTS.logLevel;
  if (!["debug", "info", "warn", "error"].includes(logLevel as string)) {
    throw new ConfigError("logLevel must be debug, info, warn or error");
  }
  const archiveWing = name(input, "archiveWing") ?? DEFAULTS.archiveWing;
  return {
    url: url.toString(),
    ...(apiKey !== undefined ? { apiKey: apiKey as PalaceConfig["apiKey"] } : {}),
    authScheme: authScheme as AuthScheme,
    autoRecall: bool(input, "autoRecall", DEFAULTS.autoRecall),
    autoCapture: bool(input, "autoCapture", DEFAULTS.autoCapture),
    recallLimit: num(input, "recallLimit", DEFAULTS.recallLimit, 1, 10),
    recallTimeoutMs: num(input, "recallTimeoutMs", DEFAULTS.recallTimeoutMs, 200, 30_000),
    getTimeoutMs: num(input, "getTimeoutMs", DEFAULTS.getTimeoutMs, 200, 60_000),
    maxDistance: num(input, "maxDistance", DEFAULTS.maxDistance, 0.05, 2, false),
    recallWings: names(input, "recallWings"),
    excludeWings: names(input, "excludeWings") ?? DEFAULTS.excludeWings,
    archiveWing,
    archiveRoom: name(input, "archiveRoom"),
    agentRooms: agentRooms(input),
    conversations: conversations(input),
    shareArchiveAcrossAgents: bool(input, "shareArchiveAcrossAgents", DEFAULTS.shareArchiveAcrossAgents),
    recallSharedInPrivate: bool(input, "recallSharedInPrivate", DEFAULTS.recallSharedInPrivate),
    recallOnHostTurns: bool(input, "recallOnHostTurns", DEFAULTS.recallOnHostTurns),
    trustSettleAudience: bool(input, "trustSettleAudience", DEFAULTS.trustSettleAudience),
    captureAutomation: captureAutomation(input),
    ...(input.conversationRecallMaxAgeDays !== undefined
      ? { conversationRecallMaxAgeDays: num(input, "conversationRecallMaxAgeDays", 0, 1, 36_500) }
      : {}),
    logLevel: logLevel as LogLevel,
  };
}

/**
 * Configured room names that safeRoom cuts to MAX_ROOM_LENGTH. Not a ConfigError: names up to 80
 * characters have always been accepted, and rejecting them now would turn memory off for a config
 * that works. The caller logs these so a cut name doesn't collide unnoticed.
 */
export function roomNameWarnings(cfg: Pick<PalaceConfig, "agentRooms" | "archiveRoom" | "conversations">): string[] {
  const cut = (where: string, value: string) =>
    `${where} is longer than ${MAX_ROOM_LENGTH} characters as a room name and is cut to ${JSON.stringify(safeRoom(value))}`;
  const warnings: string[] = [];
  if (cfg.archiveRoom && roomIsCut(cfg.archiveRoom)) warnings.push(cut("archiveRoom", cfg.archiveRoom));
  for (const [agentId, room] of cfg.agentRooms ?? []) {
    if (roomIsCut(room)) warnings.push(cut(`agentRooms[${JSON.stringify(agentId)}]`, room));
  }
  cfg.conversations.forEach((rule, i) => {
    if (rule.archiveRoom && roomIsCut(rule.archiveRoom)) warnings.push(cut(`conversations[${i}].archiveRoom`, rule.archiveRoom));
  });
  return warnings;
}

// MemPalace 3.12 normalizes new wing names (source-x is stored as source_x); match either spelling.
export const canon = (value: string) => value.toLowerCase().replace(/[-_ .]+/g, "_");

function matches(wing: string, pattern: string): boolean {
  const w = canon(wing);
  return pattern.endsWith("*") ? w.startsWith(canon(pattern.slice(0, -1))) : w === canon(pattern);
}

/** Allow list first (when set), then exclusions; exclusions always win. */
export function wingAllowed(cfg: Pick<PalaceConfig, "recallWings" | "excludeWings">, wing: string): boolean {
  if (cfg.recallWings && !cfg.recallWings.some((p) => matches(wing, p))) return false;
  return !cfg.excludeWings.some((p) => matches(wing, p));
}
