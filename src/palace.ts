import {
  type ArchiveScope,
  type ConversationRule,
  type PalaceConfig,
  type RoomIndex,
  type RoomPattern,
  archiveAllowed,
  archiveScope,
  canon,
  roomPatternMatches,
  safeRoom,
  sharedRoom,
  wingAllowed,
} from "./config.js";
import { McpError, type McpHttpClient } from "./mcp-client.js";
import { MIN_QUERY_WORDS, REDACTED, type RecallHit, captureHeader, queryWords, redactSecrets, sharedOrigin } from "./policy.js";

export { safeRoom };

const MAX_QUERY_CHARS = 250;
/**
 * Query text redacted before the MAX_QUERY_CHARS cut. Much longer than the cut, so a credential
 * that straddles the cut is still whole when redactSecrets sees it; bounded, so redaction stays linear.
 */
const QUERY_REDACT_CHARS = 4_000;
const MAX_WING_FANOUT = 8;
const OVERFETCH = 40;
/** Own archive rooms searched with a server-side room filter (the rest rely on the over-fetch). */
const MAX_ROOM_FANOUT = 2;
/** Exact recallRooms entries searched one call each; past this many, each wing gets one call (see roomCalls). */
const MAX_ROOM_SEARCHES = 8;
const MAX_RESULTS = 200;
const MAX_HIT_CHARS = 20_000;
/**
 * Auto-recall asks the server for hits up to this far past maxDistance, so it can report how close
 * the nearest dropped hit was. Those hits are never returned or injected.
 */
export const PROBE_MARGIN = 0.2;
/**
 * Extra results asked of each search call while probing, so far hits the server ranks first (closet
 * and hybrid boosts) don't take the slots of in-range ones. A call that still comes back full with
 * fewer in-range hits than it would have returned unprobed is re-run without the probe.
 */
const PROBE_EXTRA = 8;

/**
 * memory_forget by query, as in memory-lancedb: candidates are hits with similarity >= 0.7, and the
 * only one is deleted when its similarity is > 0.9. MemPalace reports cosine distance
 * (similarity = 1 - distance), so: candidates within distance 0.3, auto-delete within 0.1.
 * Fixed on purpose: the near-duplicate end of cosine distance doesn't vary by palace the way
 * recall's noise floor (maxDistance) does, and a deletion threshold shouldn't drift with recall tuning.
 */
export const FORGET_CANDIDATE_MAX_DISTANCE = 0.3;
export const FORGET_AUTO_DELETE_MAX_DISTANCE = 0.1;
/** Candidates memory_forget lists for a query. */
export const FORGET_CANDIDATES = 5;

/** Content-free facts about one search: whether it reached the palace, and distance telemetry. */
export type SearchStats = {
  /** Input: ask the server for hits up to PROBE_MARGIN past maxDistance and report closestDropped. */
  probe?: boolean;
  /**
   * Set to true once every search call reached the palace and completed (zero hits included).
   * Stays unset when nothing was sent: a query that redaction left empty, or no wing to search.
   * Only a remote search says anything about palace health, so only it may close the breaker.
   */
  remote?: boolean;
  /** Distance of the closest in-scope hit beyond maxDistance (within the probe margin), if any. */
  closestDropped?: number;
  /** MemPalace answered `No palace found` (see noPalace); the search reads it as no hits. */
  noPalace?: boolean;
};

export type SearchScope = Pick<PalaceConfig, "recallWings" | "excludeWings" | "maxDistance" | "archiveWing"> & {
  /** Set when the archive isn't shared across agents: only these archive rooms are visible. */
  archive?: ArchiveScope;
  /** Drops archive-wing hits before the limit applies; archive-wing searches over-fetch to make up for it. */
  exclude?: (hit: RecallHit) => boolean;
  /** A shared conversation: the archive wing is searched only with its room filter, never wing-wide. */
  conversation?: boolean;
  /**
   * A conversation rule's recallRooms: outside the archive wing, only hits in these rooms. Only ever
   * set together with the rule's recallWings, which it narrows (never widens).
   */
  rooms?: readonly RoomPattern[];
  /** memory_recall `room`: only hits in this exact room (narrows, never widens). */
  room?: string;
  /** memory_recall `since` / `before` (isDateBound), passed to MemPalace's search filters as given. */
  since?: string;
  before?: string;
  /** conversationRecallMaxAgeDays as a `since` for archive-wing captures (see ageCalls). Unset: no limit. */
  captureSince?: string;
  /** With captureSince: an archive-wing room holds notes (no cutoff), from the room claims. Unset: every room holds captures. */
  notesRoom?: (room: string) => boolean;
};

/** captureSince for a recall scope: now minus conversationRecallMaxAgeDays, as a UTC datetime; `notesRoom` exempts notes. */
const captureCutoff = ({ conversationRecallMaxAgeDays: days }: Pick<PalaceConfig, "conversationRecallMaxAgeDays">, notesRoom: (room: string) => boolean) =>
  days ? { captureSince: `${new Date(Date.now() - days * 86_400_000).toISOString().slice(0, 19)}+00:00`, notesRoom } : {};

/** MemPalace's rejection of a since/before window whose since isn't earlier (date_window.parse_window). */
const INVERTED_WINDOW = /^since \('[^']*'\) must be earlier than before \('/;

/**
 * A search MemPalace refused because its `since` is not earlier than its `before`. Matched on the
 * server text, not the reason code: the dates it echoes can look like another reason (`.429+00:00`).
 */
export const invertedWindow = (error: unknown) => error instanceof McpError && error.kind === "tool" && INVERTED_WINDOW.test(error.detail ?? "");

/**
 * MemPalace's `{"error": "No palace found"}` from search and status. MemPalace (3.12) answers it both for
 * a new palace with nothing saved yet (the first write creates it) and when it fails to open the palace,
 * so searches read it as no hits but status reports it as its own state, never as healthy.
 */
export const noPalace = (error: unknown) => error instanceof McpError && error.kind === "tool" && error.detail === "No palace found";

/** A date bound with an explicit `Z` or `±HH:MM`; without one, MemPalace reads it in its own (unknown) time zone. */
const hasOffset = (value: string) => /(?:Z|[+-]\d{2}:\d{2})$/.test(value);

/** What memory_recall's since/before accept: `YYYY-MM-DD[THH:MM[:SS[.ffffff]]][Z|±HH:MM]`. */
const DATE = /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,6})?)?(?:Z|[+-](\d{2}):(\d{2}))?)?$/;

/**
 * An ISO 8601 date (`2026-04-01`) or datetime (`2026-04-01T09:30`, `…:00`, `…:00.123456`, with an
 * optional `Z` or `±HH:MM` offset) on a real calendar day. Only the format is checked: MemPalace
 * applies the window (dates narrow results; they aren't a scope boundary).
 */
export function isDateBound(value: string): boolean {
  const m = DATE.exec(value);
  if (!m) return false;
  const [y, mo, d, h = 0, mi = 0, s = 0, oh = 0, om = 0] = m.slice(1).map((part) => (part === undefined ? undefined : Number(part))) as number[];
  // Day 0 of the next month is the last day of this one (Date.UTC's 1900 shift for years < 100 keeps leap years).
  const days = new Date(Date.UTC(y!, mo!, 0)).getUTCDate();
  return y! >= 1 && mo! >= 1 && mo! <= 12 && d! >= 1 && d! <= days && h <= 23 && mi <= 59 && s <= 59 && oh <= 23 && om <= 59;
}

/** A recallRooms entry or memory_recall `room` admits this hit (archive-wing hits are left to archiveAllowed). Case-sensitive. */
function roomAllowed(scope: SearchScope, hit: Pick<RecallHit, "wing" | "room">): boolean {
  if (scope.room !== undefined && hit.room !== scope.room) return false;
  if (!scope.rooms || canon(hit.wing) === canon(scope.archiveWing)) return true;
  return scope.rooms.some((pattern) => roomPatternMatches(pattern, hit.wing, hit.room));
}

/**
 * Whether memory_recall may search this wing at all: the scope's wing rules, and with recallRooms
 * only a wing one of its entries names (or the archive wing, which keeps the rule's own room).
 */
export function wingInScope(scope: SearchScope, wing: string): boolean {
  if (!wingAllowed(scope, wing)) return false;
  return !scope.rooms || canon(wing) === canon(scope.archiveWing) || scope.rooms.some((p) => canon(p.wing) === canon(wing));
}

/**
 * Whether a memory_recall `room` (in `wing`, or in any wing) can hold anything this scope may recall.
 * False means the search would be empty by construction, so the tool refuses instead. True doesn't
 * grant anything: every hit is still checked by hitInScope, and the narrowed scope filters to the room.
 */
export function roomInScope(scope: SearchScope, room: string, wing?: string): boolean {
  const inArchive = () => {
    if (!wingAllowed(scope, scope.archiveWing)) return false;
    // No archive scope: the archive is shared across agents (owner-private reads only).
    if (!scope.archive) return !scope.conversation;
    return scope.archive.rooms.has(room) || scope.archive.notesPrefixes.some((prefix) => room.startsWith(prefix));
  };
  const elsewhere = (w?: string) => {
    if (scope.rooms) return scope.rooms.some((p) => (!w || canon(p.wing) === canon(w)) && wingAllowed(scope, p.wing) && roomPatternMatches(p, p.wing, room));
    if (w) return wingAllowed(scope, w);
    // Any wing without recallWings; else a prefix, or a listed wing past the archive wing that excludeWings leaves.
    return !scope.recallWings || scope.recallWings.some((p) => p.endsWith("*") || (canon(p) !== canon(scope.archiveWing) && wingAllowed(scope, p)));
  };
  if (wing) return canon(wing) === canon(scope.archiveWing) ? inArchive() : elsewhere(wing);
  return inArchive() || elsewhere();
}

/**
 * A scope narrowed by memory_recall's `room`, `since` and `before`. Everything the base scope checks
 * still applies (hitInScope keeps every base check); these only add filters, so they can't widen it.
 */
export const narrowScope = (scope: SearchScope, narrow: { room?: string; since?: string; before?: string }): SearchScope => ({
  ...scope,
  ...(narrow.room !== undefined ? { room: narrow.room } : {}),
  ...(narrow.since ? { since: narrow.since } : {}),
  ...(narrow.before ? { before: narrow.before } : {}),
  // The later since wins for captures: a memory_recall since past the cutoff already covers them.
  // Only comparable with an offset; without one, captures keep the cutoff (see ageCalls).
  ...(narrow.since && scope.captureSince && hasOffset(narrow.since) && Date.parse(narrow.since) >= Date.parse(scope.captureSince)
    ? { captureSince: undefined }
    : {}),
});

/**
 * Search scope for an agent. `hideShared` (owner-private reads unless recallSharedInPrivate) leaves the
 * shared-conversation rooms out of the archive room filter and drops every shared-origin hit.
 */
export function agentScope(
  cfg: PalaceConfig,
  agentId: string,
  index: RoomIndex,
  { hideShared }: { hideShared: boolean },
): SearchScope {
  // A shared archive holds every agent's notes; otherwise only this agent's are in scope.
  const notes = cfg.shareArchiveAcrossAgents ? (room: string) => index.notes(room, agentId) : index.owners(agentId).notes;
  return {
    ...cfg,
    ...captureCutoff(cfg, notes),
    archive: archiveScope(cfg, agentId, index, { shared: !hideShared }),
    ...(hideShared ? { exclude: (hit: RecallHit) => sharedOrigin(cfg, agentId, hit) } : {}),
  };
}

/**
 * Search scope for a shared conversation: in the archive wing exactly its rule's room (sharedRoom,
 * unless `reserved`, and only for a capturing rule, while the rule's recallWings are unset or cover
 * the archive wing); other wings only from the rule's own recallWings, never the global list.
 * Never derived from archiveScope or agentScope, so shareArchiveAcrossAgents can't widen it.
 */
export function conversationScope(
  cfg: PalaceConfig,
  agentId: string,
  rule: ConversationRule,
  reserved: (room: string) => boolean,
  index: RoomIndex,
): SearchScope {
  const room = sharedRoom(cfg, agentId, rule);
  const own = rule.capture && !reserved(room) && wingAllowed({ recallWings: rule.recallWings, excludeWings: [] }, cfg.archiveWing);
  return {
    ...cfg,
    ...captureCutoff(cfg, index.owners(agentId).notes),
    // The archive wing once: a second entry for it would repeat the room search.
    recallWings: [...(own ? [cfg.archiveWing] : []), ...(rule.recallWings ?? []).filter((w) => !own || canon(w) !== canon(cfg.archiveWing))],
    // Same ownership rule as private recall: another agent's captures in an overlapping room stay out.
    archive: { wing: cfg.archiveWing, rooms: new Set(own ? [room] : []), notesPrefixes: [], owners: index.owners(agentId) },
    conversation: true,
    // Narrows the other wings to the listed rooms. Archive-wing entries are dropped: there the rule
    // reads only its own room. An entry whose wing recallWings doesn't grant matches nothing
    // (wingAllowed still applies to every call and hit).
    ...(rule.recallRooms ? { rooms: rule.recallRooms.filter((p) => canon(p.wing) !== canon(cfg.archiveWing)) } : {}),
  };
}

/** The per-hit scope check searchCandidates applies, for re-checking hits against a newer scope. */
export const hitInScope = (scope: SearchScope, hit: RecallHit) =>
  wingAllowed(scope, hit.wing) &&
  archiveAllowed(scope.archive, hit.wing, hit.room, captureHeader(hit.text)) &&
  roomAllowed(scope, hit);

function toHits(payload: any): RecallHit[] {
  const results = Array.isArray(payload?.results) ? payload.results.slice(0, MAX_RESULTS) : [];
  return results
    .filter((r: any) => typeof r?.drawer_id === "string" && typeof r?.text === "string")
    .map((r: any) => ({
      id: r.drawer_id.slice(0, 300),
      wing: String(r.wing ?? "").slice(0, 200),
      room: String(r.room ?? "").slice(0, 200),
      text: r.text.slice(0, MAX_HIT_CHARS),
      distance: typeof r.distance === "number" ? r.distance : Number(r.effective_distance ?? 2),
      ...(Number.isFinite(r.effective_distance) ? { rank: r.effective_distance } : {}),
    }))
    // A hit without a usable distance can't be cut or bucketed.
    .filter((hit: RecallHit) => Number.isFinite(hit.distance));
}

/**
 * The query text a search sends to MemPalace, and whether redaction changed it.
 *
 * Search queries go to the palace whether or not auto-capture is on, so they get the same
 * pattern-based secret redaction as captured text (redactSecrets), in this order:
 *   1. bound the input (QUERY_REDACT_CHARS); if that cut falls inside a token, drop the token,
 *      since it may be the start of a longer secret the patterns would no longer recognize;
 *   2. redact secrets;
 *   3. only then collapse whitespace and cut to MAX_QUERY_CHARS, so a credential straddling the
 *      cut was already replaced and can't be clipped into an unrecognizable fragment. A
 *      [REDACTED] marker the cut splits is dropped.
 * When redaction leaves no words outside [REDACTED] markers, the query is "" and nothing is sent.
 */
export function searchText(raw: string): { query: string; redacted: boolean } {
  let bounded = raw.slice(0, QUERY_REDACT_CHARS);
  if (raw.length > QUERY_REDACT_CHARS && /\S/.test(raw[QUERY_REDACT_CHARS]!)) {
    let end = bounded.length;
    while (end > 0 && !/\s/.test(bounded[end - 1]!)) end--;
    bounded = bounded.slice(0, end);
  }
  const clean = redactSecrets(bounded);
  const redacted = clean !== bounded;
  const collapsed = clean.replace(/\s+/g, " ").trim();
  let query = collapsed.slice(0, MAX_QUERY_CHARS);
  if (redacted && collapsed.length > MAX_QUERY_CHARS) {
    const open = query.lastIndexOf("[");
    if (open >= 0 && REDACTED.startsWith(query.slice(open))) query = query.slice(0, open).trimEnd();
  }
  if (redacted && queryWords(withoutRedactions(query), 1) === 0) query = "";
  return { query, redacted };
}

/** The query a search sends (see searchText): redacted, normalized, at most MAX_QUERY_CHARS. */
export const normalizeQuery = (raw: string) => searchText(raw).query;

const withoutRedactions = (text: string) => text.replaceAll(REDACTED, " ");

/**
 * Why auto-recall doesn't search a cleaned message (cleanUserText), if it doesn't: `short-query`
 * for fewer than MIN_QUERY_WORDS words, `redacted` when the message had enough words but fewer
 * than that are left once secrets are redacted (see searchText).
 */
export function recallSkipReason(cleaned: string): "short-query" | "redacted" | undefined {
  // "ok", "status?", "yes please": too little meaning to search, and they pull in noise.
  if (queryWords(cleaned) < MIN_QUERY_WORDS) return "short-query";
  const { query, redacted } = searchText(cleaned);
  if (redacted && queryWords(withoutRedactions(query)) < MIN_QUERY_WORDS) return "redacted";
  return undefined;
}

/**
 * In-scope candidates for a search, best rank first, before the maxDistance cut and the limit
 * (see selectHits). MemPalace filters one wing per call, so exact allow lists fan out per wing;
 * otherwise one over-fetched search is filtered client-side. `serverMaxDistance` is sent to the
 * server and enforced again here. With `probe` (auto-recall telemetry), hits past maxDistance never
 * cost an in-range hit its place (see PROBE_EXTRA).
 *
 * With an archive scope, the archive wing is searched with a room filter for the agent's own
 * rooms (server-side, so other agents' archives can't crowd them out), and every hit in the archive
 * wing is post-filtered to the agent's rooms.
 *
 * Every search the plugin makes goes through here (auto-recall, memory_recall, memory_forget,
 * Gateway memory.search), so this is where the query is redacted: only the searchText result is
 * ever sent, and a query that redaction leaves empty sends nothing. `stats.remote` tells the two
 * apart: it is set only when the palace was actually searched.
 */
export async function searchCandidates(
  client: McpHttpClient,
  scope: SearchScope,
  rawQuery: string,
  limit: number,
  timeoutMs: number,
  {
    wing,
    serverMaxDistance = scope.maxDistance,
    probe = false,
    stats,
  }: { wing?: string; serverMaxDistance?: number; probe?: boolean; stats?: SearchStats } = {},
): Promise<RecallHit[]> {
  // Secrets redacted before the length cut; "" when nothing but redacted secrets was left.
  const { query } = searchText(rawQuery);
  if (!query) return [];
  const probing = probe && serverMaxDistance > scope.maxDistance;
  const wide = Math.min(100, Math.max(OVERFETCH, limit * 8));
  const { archive } = scope;
  const isArchive = (w: string) => archive !== undefined && canon(w) === canon(archive.wing);
  const inArchiveWing = (w: string) => canon(w) === canon(scope.archiveWing);
  const ownRooms = archive && wingAllowed(scope, archive.wing)
    ? [...archive.rooms].slice(0, MAX_ROOM_FANOUT).map((room) => ({ wing: archive.wing, room, limit }))
    : [];
  // The archive wing itself: its own rooms server-side, plus an over-fetch for the remaining own rooms
  // (never for a conversation, whose single room is always filtered server-side).
  const archiveCalls = () => (scope.conversation ? ownRooms : [{ wing: archive!.wing, limit: wide }, ...ownRooms]);
  const exactWings = wing
    ? [wing]
    : scope.recallWings && scope.recallWings.every((w) => !w.endsWith("*")) && scope.recallWings.length <= MAX_WING_FANOUT
      ? scope.recallWings
      : undefined;
  const planned: Record<string, unknown>[] = scope.rooms
    ? [
        ...(archive && wingAllowed(scope, archive.wing) && (!wing || isArchive(wing)) ? archiveCalls() : []),
        ...roomCalls(scope.rooms.filter((p) => (!wing || canon(p.wing) === canon(wing)) && wingAllowed(scope, p.wing)), limit, wide),
      ]
    : exactWings
      ? exactWings.flatMap((w) => (isArchive(w) ? archiveCalls() : [{ wing: w, limit: scope.exclude && inArchiveWing(w) ? wide : limit }]))
      : [{ limit: wide }, ...ownRooms];
  const calls = ageCalls(scope, narrowCalls(scope, planned));
  const notesRoom = scope.notesRoom ?? (() => false);
  const search = (args: Record<string, unknown>, maxDistance: number, extra = 0) =>
    client.callTool("mempalace_search", { query, max_distance: maxDistance, ...args, limit: Math.min(100, (args.limit as number) + extra) }, timeoutMs);
  // While probing, each call asks for PROBE_EXTRA more. The server returns its top results by rank,
  // so the in-range ones among them are the best-ranked in-range hits; when there are fewer of them
  // than the unprobed call's limit and the call came back full, far hits may have crowded some
  // out, and that call is re-run without the probe (its far hits still count for telemetry).
  const run = async (args: Record<string, unknown>): Promise<RecallHit[]> => {
    if (!probing) return toHits(await search(args, serverMaxDistance));
    const payload = await search(args, serverMaxDistance, PROBE_EXTRA);
    const probed = toHits(payload);
    const returned = Array.isArray(payload?.results) ? payload.results.length : 0;
    const full = returned >= Math.min(100, (args.limit as number) + PROBE_EXTRA);
    const inRange = probed.filter((hit) => hit.distance <= scope.maxDistance);
    if (!full || inRange.length >= (args.limit as number)) return probed;
    const plain = toHits(await search(args, scope.maxDistance));
    return [...plain, ...probed.filter((hit) => hit.distance > scope.maxDistance)];
  };
  const payloads = await Promise.all(
    calls.map(async ({ args, notesOnly, aged }) => {
      // A cutoff not earlier than memory_recall's `before`: MemPalace refuses the window, and no capture is in it.
      const hits = await run(args).catch((error) => {
        if (aged && invertedWindow(error)) return [];
        if (!noPalace(error)) throw error;
        if (stats) stats.noPalace = true;
        return [];
      });
      return notesOnly ? hits.filter((hit) => !inArchiveWing(hit.wing) || notesRoom(hit.room)) : hits;
    }),
  );
  if (stats && calls.length > 0) stats.remote = true;
  return payloads
    .flat()
    .filter((hit) => hit.distance <= serverMaxDistance && hitInScope(scope, hit))
    .filter((hit) => !(scope.exclude && inArchiveWing(hit.wing) && scope.exclude(hit)))
    .sort((a, b) => (a.rank ?? a.distance) - (b.rank ?? b.distance));
}

/**
 * Search calls for recallRooms entries (wings already checked). Two paths:
 *   - exact rooms, while there are at most MAX_ROOM_SEARCHES: one call per room. The room filter runs
 *     on the server, so a big wing can't crowd a listed room out of the results;
 *   - `room*` prefixes (MemPalace has no prefix filter), and exact rooms past the cap: one over-fetched
 *     call per wing.
 * hitInScope keeps only the listed rooms on every path (case-sensitive, like the server's filter), so
 * a per-wing call costs recall depth, never scope.
 */
function roomCalls(entries: readonly RoomPattern[], limit: number, wide: number): Record<string, unknown>[] {
  const exact = entries.filter((p) => !p.prefix);
  const perRoom = exact.length <= MAX_ROOM_SEARCHES;
  const wings = new Map(entries.filter((p) => p.prefix || !perRoom).map((p) => [canon(p.wing), p.wing]));
  return dedupe([
    ...[...wings.values()].map((wing) => ({ wing, limit: wide })),
    // A wing already searched whole doesn't need its exact rooms searched again.
    ...(perRoom ? exact.filter((p) => !wings.has(canon(p.wing))).map((p) => ({ wing: p.wing, room: p.room, limit })) : []),
  ]);
}

/** Calls with identical arguments, once. */
function dedupe(calls: Record<string, unknown>[]): Record<string, unknown>[] {
  const seen = new Set<string>();
  return calls.filter((call) => {
    const key = JSON.stringify(Object.entries(call).sort(([a], [b]) => a.localeCompare(b)));
    return seen.has(key) ? false : (seen.add(key), true);
  });
}

/**
 * Applies memory_recall's narrowing to planned calls: with `room`, a call already filtered to another
 * room is dropped and every other call gets the room filter; `since` / `before` go to every call.
 * The room filter is an optimization (hitInScope checks the room again on every hit); the date
 * window is MemPalace's alone.
 */
function narrowCalls(scope: SearchScope, calls: Record<string, unknown>[]): Record<string, unknown>[] {
  const room = scope.room;
  const dates = { ...(scope.since ? { since: scope.since } : {}), ...(scope.before ? { before: scope.before } : {}) };
  const narrowed = calls.flatMap((call) => {
    if (room !== undefined && typeof call.room === "string" && call.room !== room) return [];
    return [{ ...call, ...(room !== undefined && call.room === undefined ? { room } : {}), ...dates }];
  });
  return room !== undefined || scope.since || scope.before ? dedupe(narrowed) : narrowed;
}

/**
 * conversationRecallMaxAgeDays: archive-wing captures come back only from calls MemPalace filtered with
 * `since` = captureSince. A call filtered to a capture room gets it. A call that can also return notes
 * (wing-wide or palace-wide) runs unchanged but keeps only notes from the archive wing, and an
 * archive-wing copy of it with the cutoff brings back the newer captures (not for a conversation,
 * whose own room already has its own call). Notes rooms match case-sensitively. Other wings and notes are
 * untouched, and MemPalace alone applies the date (no local re-check, like memory_recall's since).
 * An aged call whose cutoff isn't earlier than memory_recall's `before` is refused by MemPalace
 * (invertedWindow); searchCandidates reads that as no hits.
 */
function ageCalls(scope: SearchScope, calls: Record<string, unknown>[]): { args: Record<string, unknown>; notesOnly?: boolean; aged?: boolean }[] {
  const since = scope.captureSince;
  if (!since) return calls.map((args) => ({ args }));
  const notesRoom = scope.notesRoom ?? (() => false);
  return calls.flatMap((args) => {
    const wing = args.wing as string | undefined;
    if (wing === undefined ? !wingAllowed(scope, scope.archiveWing) : canon(wing) !== canon(scope.archiveWing)) return [{ args }];
    const aged = { ...args, wing: wing ?? scope.archiveWing, since };
    if (wing !== undefined && typeof args.room === "string") return [notesRoom(args.room) ? { args } : { args: aged, aged: true }];
    // A conversation's own room has its own (aged) call (archiveCalls); never search its archive wing-wide.
    if (scope.conversation) return [{ args, notesOnly: true }];
    return [{ args, notesOnly: true }, { args: aged, aged: true }];
  });
}

/** The hits a search returns at a cut-off: within maxDistance, one chunk per drawer, up to limit. */
export function selectHits(candidates: RecallHit[], maxDistance: number, limit: number): { hits: RecallHit[]; closestDropped?: number } {
  const seen = new Set<string>();
  let closestDropped: number | undefined;
  const hits = candidates
    .filter((hit) => {
      if (hit.distance <= maxDistance) return true;
      closestDropped = Math.min(closestDropped ?? Infinity, hit.distance);
      return false;
    })
    // After sorting, so the best-ranked chunk of a chunked drawer is the one kept.
    .filter((hit) => (seen.has(hit.id) ? false : (seen.add(hit.id), true)))
    .slice(0, limit);
  return { hits, ...(closestDropped !== undefined ? { closestDropped } : {}) };
}

/**
 * Wing-scoped search (see searchCandidates). `stats.remote` reports whether the palace was searched.
 * With `stats.probe`, the server is asked for hits up to PROBE_MARGIN past maxDistance and the
 * closest dropped distance is reported; only hits within maxDistance are ever returned.
 */
export async function searchPalace(
  client: McpHttpClient,
  scope: SearchScope,
  rawQuery: string,
  limit: number,
  timeoutMs: number,
  wing?: string,
  stats?: SearchStats,
): Promise<RecallHit[]> {
  const probe = Boolean(stats?.probe);
  const serverMaxDistance = probe ? Math.min(2, Math.round((scope.maxDistance + PROBE_MARGIN) * 1000) / 1000) : scope.maxDistance;
  const candidates = await searchCandidates(client, scope, rawQuery, limit, timeoutMs, { wing, serverMaxDistance, probe, stats });
  const { hits, closestDropped } = selectHits(candidates, scope.maxDistance, limit);
  if (probe) stats!.closestDropped = closestDropped;
  return hits;
}

/** A MemPalace drawer id as the plugin accepts it from callers (Gateway memory.get, memory_forget). */
export const DRAWER_ID = /^drawer_[A-Za-z0-9 _.-]{1,293}$/;
/** Physical chunk ids: `<logical drawer id>_chunk_<6 digits>` (MemPalace tool_add_drawer). */
const CHUNK_SUFFIX = /_chunk_\d{6}$/;

export type Drawer = {
  id: string;
  wing: string;
  room: string;
  content: string;
  /**
   * Logical drawer this row is one chunk of, when `id` is a physical chunk id: from the chunk's
   * `parent_drawer_id` / `parent_entry_id` metadata, else from the `_chunk_NNNNNN` id suffix.
   */
  parentId?: string;
};

export async function getDrawer(client: McpHttpClient, id: string, timeoutMs: number): Promise<Drawer | undefined> {
  try {
    const payload = await client.callTool("mempalace_get_drawer", { drawer_id: id }, timeoutMs);
    if (typeof payload?.content !== "string") return undefined;
    const meta = payload.metadata && typeof payload.metadata === "object" ? payload.metadata : {};
    const parent = [meta.parent_drawer_id, meta.parent_entry_id].find((value) => typeof value === "string" && value && value !== id);
    const parentId = parent ?? (CHUNK_SUFFIX.test(id) ? id.replace(CHUNK_SUFFIX, "") : undefined);
    return {
      id,
      wing: String(payload.wing ?? "").slice(0, 200),
      room: String(payload.room ?? "").slice(0, 200),
      content: (payload.content as string).slice(0, 200_000),
      // A chunked logical drawer reports its chunk ids; it is not itself a chunk.
      ...(parentId && DRAWER_ID.test(parentId) && !Array.isArray(payload.chunk_ids) ? { parentId } : {}),
    };
  } catch (error) {
    if (error instanceof McpError && error.kind === "tool" && /not found/i.test(error.detail ?? "")) return undefined;
    throw error;
  }
}

/**
 * Deletes a drawer. Given a logical id, MemPalace (3.9 and later) removes the whole chunk group;
 * given a physical chunk id it removes only that row, so callers resolve chunks to their parent
 * first (getDrawer `parentId`). False when the drawer was already gone.
 */
export async function deleteDrawer(client: McpHttpClient, id: string, timeoutMs: number): Promise<{ deleted: boolean; chunks?: number }> {
  try {
    const payload = await client.callTool("mempalace_delete_drawer", { drawer_id: id }, timeoutMs);
    if (payload?.success !== true) throw new McpError("mempalace_delete_drawer did not confirm the delete", "protocol");
    return { deleted: true, ...(Number.isInteger(payload.chunks_deleted) ? { chunks: payload.chunks_deleted as number } : {}) };
  } catch (error) {
    if (error instanceof McpError && error.kind === "tool" && /not found/i.test(error.detail ?? "")) return { deleted: false };
    throw error;
  }
}

export async function addDrawer(
  client: McpHttpClient,
  drawer: { wing: string; room: string; content: string; sourceFile?: string },
  timeoutMs: number,
): Promise<{ id: string; existed: boolean }> {
  const payload = await client.callTool(
    "mempalace_add_drawer",
    {
      wing: drawer.wing,
      room: drawer.room,
      content: drawer.content,
      added_by: "openclaw-mempalace-memory",
      ...(drawer.sourceFile ? { source_file: drawer.sourceFile } : {}),
    },
    timeoutMs,
  );
  if (payload?.success !== true || typeof payload.drawer_id !== "string") {
    throw new McpError("mempalace_add_drawer did not confirm the write", "protocol");
  }
  return { id: payload.drawer_id, existed: payload.reason === "already_exists" };
}
