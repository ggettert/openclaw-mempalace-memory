import { type PalaceConfig, wingAllowed } from "./config.js";
import type { McpHttpClient } from "./mcp-client.js";
import type { RecallHit } from "./policy.js";

const MAX_QUERY_CHARS = 250;
const MAX_WING_FANOUT = 8;
const OVERFETCH = 40;

type SearchScope = Pick<PalaceConfig, "recallWings" | "excludeWings" | "maxDistance">;

function toHits(payload: any): RecallHit[] {
  const results = Array.isArray(payload?.results) ? payload.results : [];
  return results
    .filter((r: any) => typeof r?.drawer_id === "string" && typeof r?.text === "string")
    .map((r: any) => ({
      id: r.drawer_id,
      wing: String(r.wing ?? ""),
      room: String(r.room ?? ""),
      text: r.text,
      distance: typeof r.distance === "number" ? r.distance : Number(r.effective_distance ?? 2),
    }));
}

export function normalizeQuery(query: string): string {
  return query.replace(/\s+/g, " ").trim().slice(0, MAX_QUERY_CHARS);
}

/**
 * Wing-scoped search. MemPalace filters one wing per call, so exact allow lists fan out per wing;
 * otherwise one over-fetched search is filtered client-side. max_distance is enforced on both sides.
 */
export async function searchPalace(
  client: McpHttpClient,
  scope: SearchScope,
  rawQuery: string,
  limit: number,
  timeoutMs: number,
  wing?: string,
): Promise<RecallHit[]> {
  const query = normalizeQuery(rawQuery);
  if (!query) return [];
  const base = { query, max_distance: scope.maxDistance };
  const exactWings = wing
    ? [wing]
    : scope.recallWings && scope.recallWings.every((w) => !w.endsWith("*")) && scope.recallWings.length <= MAX_WING_FANOUT
      ? scope.recallWings
      : undefined;
  const payloads = exactWings
    ? await Promise.all(exactWings.map((w) => client.callTool("mempalace_search", { ...base, wing: w, limit }, timeoutMs)))
    : [await client.callTool("mempalace_search", { ...base, limit: Math.min(100, Math.max(OVERFETCH, limit * 8)) }, timeoutMs)];
  const seen = new Set<string>();
  return payloads
    .flatMap(toHits)
    .filter((hit) => hit.distance <= scope.maxDistance && wingAllowed(scope, hit.wing))
    .filter((hit) => (seen.has(hit.id) ? false : (seen.add(hit.id), true)))
    .sort((a, b) => a.distance - b.distance)
    .slice(0, limit);
}

export async function getDrawer(client: McpHttpClient, id: string, timeoutMs: number) {
  try {
    const payload = await client.callTool("mempalace_get_drawer", { drawer_id: id }, timeoutMs);
    if (typeof payload?.content !== "string") return undefined;
    return { id, wing: String(payload.wing ?? ""), room: String(payload.room ?? ""), content: payload.content as string };
  } catch (error) {
    if (/not found/i.test((error as Error).message)) return undefined;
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
    throw new Error("mempalace_add_drawer did not confirm the write");
  }
  return { id: payload.drawer_id, existed: payload.reason === "already_exists" };
}

/** Wing/room names follow MemPalace's id recipe; keep them to safe characters. */
export function safeRoom(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9_.-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60) || "default";
}
