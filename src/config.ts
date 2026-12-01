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
  archiveRoom?: string;
  /** Compiled `match`. */
  re: RegExp;
};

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
  logLevel: LogLevel;
  /** Every agent id the Gateway config lists. Set by the plugin from the host config, never from plugin config. */
  agentIds?: readonly string[];
};

export const DEFAULTS = {
  authScheme: "bearer" as AuthScheme,
  autoRecall: true,
  autoCapture: true,
  recallLimit: 3,
  recallTimeoutMs: 3000,
  // MemPalace 3.9.0 get_drawer takes 7-10s (upstream #2619, fixed in 3.11.0).
  getTimeoutMs: 15_000,
  // Spot check on a ~10k-drawer palace: relevant hits at 0.10-0.58, noise from 0.61 up. Palace-dependent.
  maxDistance: 0.6,
  excludeWings: ["source-*"],
  archiveWing: "openclaw_conversations",
  shareArchiveAcrossAgents: false,
  recallSharedInPrivate: false,
  trustSettleAudience: false,
  logLevel: "info" as LogLevel,
};

const automationOff = (): Record<AutomationKind, boolean> => ({ cron: false, heartbeat: false, subagents: false });

const KEYS = new Set([
  "url", "apiKey", "authScheme", "autoRecall", "autoCapture", "recallLimit", "recallTimeoutMs", "getTimeoutMs", "maxDistance",
  "recallWings", "excludeWings", "archiveWing", "archiveRoom", "agentRooms", "conversations", "shareArchiveAcrossAgents",
  "recallSharedInPrivate", "trustSettleAudience", "captureAutomation", "logLevel",
]);
// Mirrored as `pattern` in openclaw.plugin.json; test/schema.test.mjs keeps them in sync.
export const NAME = /^[A-Za-z0-9][A-Za-z0-9 _.-]{0,79}$/;
const WING_PATTERN = /^[A-Za-z0-9][A-Za-z0-9 _.-]{0,79}\*?$/;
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

/** Every notes room (no topic) the config names: this agent's, and each agentRooms agent's, current and legacy. */
function allNotesRooms(cfg: Pick<PalaceConfig, "agentRooms">, agentId: string): Set<string> {
  const rooms = new Set(ownNotesRooms(cfg, agentId));
  for (const [key, room] of cfg.agentRooms ?? []) {
    rooms.add(notesName(room));
    rooms.add(notesName(key));
  }
  return rooms;
}

const isNotesTopic = (notes: Set<string>, room: string) => [...notes].some((n) => room.startsWith(`${n}-`));
const SHARED_SUFFIX = "-shared";

/** Owner rooms: the agent's own room, every agentRooms room and archiveRoom, and every notes room (see allNotesRooms). */
function ownerRooms(cfg: Pick<PalaceConfig, "agentRooms" | "archiveRoom">, agentId: string): Set<string> {
  return new Set([
    ownerRoom(cfg, agentId),
    ...allNotesRooms(cfg, agentId),
    ...[...(cfg.agentRooms?.values() ?? [])].map(safeRoom),
    ...(cfg.archiveRoom ? [safeRoom(cfg.archiveRoom)] : []),
  ]);
}

/**
 * True for an owner room (see ownerRooms: any configured agent's owner or notes room). Shared-chat
 * text must never be written there. A notes topic isn't included: sharedRoom deliberately turns a
 * rule room inside a notes room into `<room>-shared`, which isSharedRoom then labels shared.
 */
export function isOwnerRoom(cfg: Pick<PalaceConfig, "agentRooms" | "archiveRoom">, agentId: string, room: string): boolean {
  return ownerRooms(cfg, agentId).has(room);
}

/**
 * Room for turns captured in a shared conversation: the rule's archiveRoom, else (and when the
 * archiveRoom names an owner room or `<owner room>-shared`) `<owner room>-<hash8 of the lowercased
 * match>-shared`, one room per rule. An archiveRoom naming a notes room or topic is kept as named, so
 * reservedRoom makes it a `room-collision`. Without a rule: `<owner room>-shared` (the old default,
 * in the owner's shared scope only). Cutting a long base, or an archiveRoom naming another agent's
 * room, can still land on a private room: capture skips it and recall leaves it out (reservedRoom).
 */
export function sharedRoom(
  cfg: Pick<PalaceConfig, "agentRooms" | "archiveRoom">,
  agentId: string,
  rule?: Pick<ConversationRule, "archiveRoom" | "match">,
): string {
  const plain = joinRoom(ownerRoom(cfg, agentId), SHARED_SUFFIX);
  const notes = allNotesRooms(cfg, agentId);
  if (!rule) return isOwnerRoom(cfg, agentId, plain) || isNotesTopic(notes, plain) ? joinRoom(plain, SHARED_SUFFIX) : plain;
  const room = rule.archiveRoom ? safeRoom(rule.archiveRoom) : undefined;
  if (room && (notes.has(room) || isNotesTopic(notes, room))) return room;
  if (room && !isOwnerRoom(cfg, agentId, room) && room !== plain) return room;
  const hash = createHash("sha256").update(rule.match.toLowerCase()).digest("hex").slice(0, 8);
  return joinRoom(ownerRoom(cfg, agentId), `-${hash}${SHARED_SUFFIX}`);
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

/**
 * Which of this agent's own archive rooms `memory_forget` may delete from: `notes` (its notes rooms,
 * current and legacy `<agent id>-notes`, and their topics) or `capture` (its owner room and its
 * `-cron` / `-heartbeat` / `-subagents` automation rooms). Anything else is out of scope: shared
 * rooms (the agent's own, any rule's, any other `*-shared` room) and other agents' rooms. A room
 * another known agent also claims (see roomOwners) can hold their drawers, so the caller deletes
 * there only a drawer whose plugin header names this agent.
 */
export function forgetRoomKind(
  cfg: Pick<PalaceConfig, "conversations" | "agentRooms" | "archiveRoom">,
  agentId: string,
  room: string,
): "notes" | "capture" | undefined {
  const r = room.toLowerCase();
  if (isSharedRoom(cfg, agentId, r) || r === legacySharedRoom(cfg, agentId)) return undefined;
  if (r === ownerRoom(cfg, agentId) || automationRooms(cfg, agentId).includes(r)) return "capture";
  const own = ownNotesRooms(cfg, agentId);
  return own.some((n) => r === n || r.startsWith(`${n}-`)) ? "notes" : undefined;
}

/**
 * How an agent's rooms claim an archive room: exactly, or as a notes-topic prefix (`<notes room>-`).
 * `label` is what the claim derives from: a configured room name as written (before it is cleaned or
 * cut) or the agent's own id. Two agents claiming a room under the same label share it on purpose
 * (one archiveRoom, agentRooms value or rule archiveRoom); anything else is a collision, including an
 * agentRooms value naming another agent's default room.
 */
type Claim = { room: string; prefix: boolean; label: string };

function roomClaims(cfg: Pick<PalaceConfig, "conversations" | "agentRooms" | "archiveRoom">, agentId: string): Claim[] {
  const id = normalizeAgentId(agentId);
  const exact = (room: string, label: string): Claim => ({ room, prefix: false, label });
  const mapped = cfg.agentRooms?.get(id);
  const configured = mapped ?? cfg.archiveRoom;
  const capture = configured === undefined ? `id:${id}` : `room:${configured}`;
  const claims = [exact(ownerRoom(cfg, id), `owner:${capture}`)];
  for (const kind of AUTOMATION_KINDS) claims.push(exact(automationRoom(cfg, id, kind), `${kind}:${capture}`));
  // The current notes room, and the legacy `<agent id>-notes` when agentRooms moved it.
  const notes: [string, string][] = [[notesName(mapped ?? id), mapped === undefined ? `notes:id:${id}` : `notes:room:${mapped}`]];
  if (mapped !== undefined && notesName(id) !== notes[0]![0]) notes.push([notesName(id), `notes:id:${id}`]);
  for (const [room, label] of notes) claims.push(exact(room, label), { room: `${room}-`, prefix: true, label: `topic-${label}` });
  const shared = [sharedRoom(cfg, id), legacySharedRoom(cfg, id)];
  for (const rule of cfg.conversations) if (rule.capture && ruleAppliesTo(rule, id)) shared.push(sharedRoom(cfg, id, rule));
  for (const room of shared) if (room) claims.push(exact(room, `shared:${room}`));
  return claims;
}

const covers = (claim: Claim, room: string) => (claim.prefix ? room.startsWith(claim.room) : room === claim.room);

/** Every agent the plugin knows of: the Gateway's agent list and agentRooms keys. */
const knownAgents = (cfg: Pick<PalaceConfig, "agentIds" | "agentRooms">) =>
  new Set([...(cfg.agentIds ?? []), ...(cfg.agentRooms?.keys() ?? [])].map(normalizeAgentId));

export type RoomOwners = {
  /**
   * Another known agent claims the room in a different way (a collision: `main`'s notes topic
   * `main-notes-x` is agent `main-notes-x`'s owner room). Only drawers whose plugin header names
   * this agent are its own there; headerless drawers belong to no one.
   */
  ambiguous: (room: string) => boolean;
  /** Another known agent claims the room, even the same way (a shared archiveRoom). */
  claimedByOthers: (room: string) => boolean;
};

/** Who else claims this agent's archive rooms, across every known agent (not only agentRooms ones). */
export function roomOwners(cfg: Pick<PalaceConfig, "conversations" | "agentRooms" | "archiveRoom" | "agentIds">, agentId: string): RoomOwners {
  const self = normalizeAgentId(agentId);
  const mine = roomClaims(cfg, self);
  const others = [...knownAgents(cfg)].filter((id) => id !== self).flatMap((id) => roomClaims(cfg, id));
  const labels = (list: Claim[], room: string) => list.filter((c) => covers(c, room)).map((c) => c.label);
  return {
    ambiguous: (room) => {
      const theirs = labels(others, room.toLowerCase());
      return theirs.length > 0 && new Set([...labels(mine, room.toLowerCase()), ...theirs]).size > 1;
    },
    claimedByOthers: (room) => others.some((c) => covers(c, room.toLowerCase())),
  };
}

/**
 * Rooms two known agents claim in different ways, after cleaning and cutting (see roomOwners), one
 * line per pair of agents. Recall and memory_forget treat those rooms as ambiguous.
 */
export function roomCollisions(cfg: Pick<PalaceConfig, "conversations" | "agentRooms" | "archiveRoom" | "agentIds">): string[] {
  const all = [...knownAgents(cfg)].sort().map((id) => [id, roomClaims(cfg, id)] as const);
  const show = (c: Claim) => JSON.stringify(c.prefix ? `${c.room}*` : c.room);
  const lines: string[] = [];
  all.forEach(([a, mine], i) => {
    for (const [b, theirs] of all.slice(i + 1)) {
      const hit = mine.flatMap((x) =>
        theirs
          .filter((y) => x.label !== y.label && (covers(x, y.room) || covers(y, x.room)))
          .map((y) => `${show(x)} / ${show(y)}`),
      );
      if (hit.length) {
        lines.push(
          `agents ${JSON.stringify(a)} and ${JSON.stringify(b)} have overlapping archive rooms (${hit.slice(0, 3).join(", ")}); ` +
            "there only drawers whose plugin header names the agent are recalled or forgotten",
        );
      }
    }
  });
  return lines;
}

const RULE_KEYS = new Set(["match", "recall", "capture", "recallWings", "archiveRoom"]);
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
    return {
      match: rule.match,
      recall: bool(rule, "recall", false),
      capture: bool(rule, "capture", false),
      recallWings: names(rule, "recallWings"),
      archiveRoom: name(rule, "archiveRoom"),
      re: compileMatch(rule.match),
    };
  });
}

/** First rule whose pattern matches the conversation's session key. */
export function conversationRule(cfg: Pick<PalaceConfig, "conversations">, sessionKey: string): ConversationRule | undefined {
  return cfg.conversations.find((rule) => rule.re.test(sessionKey));
}

/** Whether a rule can match sessions of this agent (`agent:<id>:…`). */
function ruleAppliesTo(rule: ConversationRule, agentId: string): boolean {
  const [first, second] = rule.match.toLowerCase().split(":");
  if (first === "**") return true;
  if (first !== "agent" && first !== "*") return false;
  return second === undefined || second === "*" || second === "**" || second === agentId;
}

/** Archive rooms an agent may recall when the archive isn't shared across agents. */
export type ArchiveScope = {
  wing: string;
  rooms: Set<string>;
  notesPrefixes: string[];
  /** In a room `owners` calls ambiguous, only drawers whose header names `agentId` are in scope. */
  agentId?: string;
  owners?: RoomOwners;
};

/** `shared: false` leaves out the agent's shared-conversation rooms (owner-private reads by default). */
export function archiveScope(cfg: PalaceConfig, agentId: string, { shared = true } = {}): ArchiveScope | undefined {
  if (cfg.shareArchiveAcrossAgents) return undefined;
  // Order matters: the first rooms get a server-side room filter (palace.ts MAX_ROOM_FANOUT).
  const notes = ownNotesRooms(cfg, agentId);
  // Automation rooms hold owner-private captures only (the capture path requires that audience).
  const rooms = new Set([ownerRoom(cfg, agentId), ...notes, ...automationRooms(cfg, agentId)]);
  if (shared) {
    rooms.add(sharedRoom(cfg, agentId));
    const legacy = legacySharedRoom(cfg, agentId);
    if (legacy) rooms.add(legacy);
    for (const rule of cfg.conversations) {
      if (rule.capture && ruleAppliesTo(rule, agentId)) rooms.add(sharedRoom(cfg, agentId, rule));
    }
  }
  const owners = roomOwners(cfg, agentId);
  return { wing: cfg.archiveWing, rooms, notesPrefixes: notes.map((n) => `${n}-`), agentId: normalizeAgentId(agentId), owners };
}

/**
 * Archive rooms `memory_forget` searches by query: the agent's own owner, notes (and topics) and
 * automation rooms, never its shared rooms. Each hit is still checked with forgetRoomKind.
 */
export function forgetScope(cfg: PalaceConfig, agentId: string): ArchiveScope {
  const notes = ownNotesRooms(cfg, agentId);
  return {
    wing: cfg.archiveWing,
    rooms: new Set([ownerRoom(cfg, agentId), ...notes, ...automationRooms(cfg, agentId)]),
    notesPrefixes: notes.map((n) => `${n}-`),
    agentId: normalizeAgentId(agentId),
    owners: roomOwners(cfg, agentId),
  };
}

/**
 * False for a drawer in another agent's archive room. In a room another agent also claims
 * differently (RoomOwners.ambiguous), `headerAgent` (the `agent=` of the drawer's plugin header) must
 * name this agent: headerless drawers there, legacy notes and later chunks included, are no one's.
 */
export function archiveAllowed(scope: ArchiveScope | undefined, wing: string, room: string, headerAgent?: string): boolean {
  if (!scope || canon(wing) !== canon(scope.wing)) return true;
  const r = room.toLowerCase();
  if (!scope.rooms.has(r) && !scope.notesPrefixes.some((prefix) => r.startsWith(prefix))) return false;
  return !scope.owners?.ambiguous(r) || (headerAgent !== undefined && headerAgent === scope.agentId);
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
    throw new ConfigError("url must be an absolute https URL");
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
    archiveWing: name(input, "archiveWing") ?? DEFAULTS.archiveWing,
    archiveRoom: name(input, "archiveRoom"),
    agentRooms: agentRooms(input),
    conversations: conversations(input),
    shareArchiveAcrossAgents: bool(input, "shareArchiveAcrossAgents", DEFAULTS.shareArchiveAcrossAgents),
    recallSharedInPrivate: bool(input, "recallSharedInPrivate", DEFAULTS.recallSharedInPrivate),
    trustSettleAudience: bool(input, "trustSettleAudience", DEFAULTS.trustSettleAudience),
    captureAutomation: captureAutomation(input),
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
