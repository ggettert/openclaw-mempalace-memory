import type { MemoryPluginCapability } from "openclaw/plugin-sdk/memory-host-core";
import { normalizeAgentId } from "openclaw/plugin-sdk/routing";
import { type PalaceConfig, type RoomIndex, archiveAllowed, archiveScope, wingAllowed } from "./config.js";
import { errorClass } from "./diagnostics.js";
import type { McpHttpClient } from "./mcp-client.js";
import { DRAWER_ID, type SearchStats, agentScope, getDrawer, noPalace, searchPalace } from "./palace.js";
import { captureHeader, neutralize, sharedOrigin, shownText } from "./policy.js";

/** memory.status for MemPalace's `No palace found` (see noPalace): reachable, but it may be a broken palace. */
const NO_PALACE_STATUS =
  "MemPalace reports no palace yet (a new palace, or one it can't open). Save a memory or run `mempalace init`. " +
  "If you've already saved memories, check MemPalace's palace path.";

type ProviderRuntime = NonNullable<MemoryPluginCapability["providerRuntime"]>;
type OpenParams = Parameters<ProviderRuntime["open"]>[0];
type Handle = NonNullable<Awaited<ReturnType<ProviderRuntime["open"]>>["provider"]>;
type Authority = OpenParams["context"]["authority"];

export const PROVIDER_ID = "mempalace-memory";
const HEALTH_TIMEOUT_MS = 5000;
const SHARED_LABEL = "(from a shared conversation, not the owner)";

export type ProviderDeps = {
  client(): McpHttpClient;
  /** Live config; `invalid` is set when it fails to parse (memory is then off). */
  config(): PalaceConfig & { invalid?: string };
  /** Room claims of every known agent for this config (cached by the caller; see roomIndex). */
  rooms(cfg: PalaceConfig): RoomIndex;
  resolveEnabledAgentId(raw: string | undefined): string | undefined;
  /** The shared per-agent recall breaker: an error class while it is open, else undefined. */
  cooldown(agentId: string): string | undefined;
  recordFailure(agentId: string, error: unknown): void;
  /**
   * A search for this agent reached the palace and succeeded (closes and resets the shared breaker).
   * `noPalace`: MemPalace answered `No palace found` (see noPalace).
   */
  recordSuccess?(agentId: string, noPalace?: boolean): void;
  /** This agent's skip/outcome counters for memory.status (no content). */
  counters?(agentId: string): unknown;
};

/** Same audience rule as memory-lancedb: operators, or owner-private sessions of this agent. */
function readDenial(authority: Authority, agentId: string): string | undefined {
  if (authority.kind === "operator") return undefined;
  if (authority.kind === "host") return "host operations cannot read memories";
  const audience = authority.audience;
  if (audience?.kind !== "owner-private") return "this session has no owner-private memory audience";
  if (normalizeAgentId(audience.agentId) !== agentId) return "the memory audience belongs to another agent";
  return undefined;
}

function sliceLines(text: string, from?: number, lines?: number) {
  const all = text.split("\n");
  const start = Math.max(1, Math.floor(from ?? 1));
  const selected = all.slice(start - 1, lines === undefined ? undefined : start - 1 + Math.max(1, Math.floor(lines)));
  const end = start - 1 + selected.length;
  const truncated = end < all.length;
  return { text: selected.join("\n"), from: start, lines: selected.length, truncated, ...(truncated ? { nextFrom: end + 1 } : {}) };
}

export function createProviderRuntime(deps: ProviderDeps): ProviderRuntime {
  return {
    async open({ agentId: rawAgentId, context }) {
      const agentId = deps.resolveEnabledAgentId(rawAgentId);
      if (!agentId) return { provider: null, error: "Memory is disabled for this agent." };
      const denial = readDenial(context.authority, agentId);
      const assertCurrent = () => {
        context.assertCurrent();
        context.signal?.throwIfAborted();
      };
      // Denied callers, and everyone while the live config is invalid.
      const denied = () => denial ?? (deps.config().invalid ? "the plugin config is invalid" : undefined);
      const assertRead = () => {
        const reason = denied();
        if (reason) throw new Error(`mempalace-memory: memory access denied: ${reason}`);
        assertCurrent();
      };
      const reference = (id: string) => ({ providerId: PROVIDER_ID, id });
      const label = (wing: string, room: string) => `mempalace:${neutralize(wing).slice(0, 80)}/${neutralize(room).slice(0, 80)}`;
      const provider: Handle = {
        capabilities: { sources: ["memory"], pagination: false, candidates: [], projectFilter: false },
        async search(request) {
          const reason = denied();
          if (reason) {
            assertCurrent();
            return { hits: [], warning: `mempalace-memory: not searched: ${reason}` };
          }
          assertCurrent();
          if (deps.cooldown(agentId)) throw new Error("mempalace-memory: search unavailable (back-off)");
          const cfg = deps.config();
          const limit = Math.min(20, Math.max(1, Math.floor(request.maxResults ?? 5)));
          let hits;
          try {
            // Every caller here is the owner or an operator: shared-conversation captures only on opt-in.
            const scope = agentScope(cfg, agentId, deps.rooms(cfg), { hideShared: !cfg.recallSharedInPrivate });
            const stats: SearchStats = {};
            hits = await searchPalace(deps.client(), scope, request.query, limit, cfg.recallTimeoutMs, undefined, stats);
            // A query redaction left empty sent nothing: neither a success nor a failure for the breaker.
            if (stats.remote) deps.recordSuccess?.(agentId, stats.noPalace);
          } catch (error) {
            deps.recordFailure(agentId, error);
            throw new Error(`mempalace-memory: search failed (${errorClass(error)})`);
          }
          assertRead();
          const minScore = request.minScore ?? 0;
          return {
            coverage: "complete",
            hits: hits
              .map((hit) => ({ hit, score: Math.max(0, 1 - hit.distance / 2) }))
              .filter(({ score }) => score >= minScore)
              .map(({ hit, score }) => ({
                reference: reference(hit.id),
                excerpt: (sharedOrigin(cfg, agentId, hit) ? `${SHARED_LABEL} ` : "") + neutralize(shownText(hit.text.slice(0, 2000))).slice(0, 1000),
                score,
                source: "memory",
                citations: [{ label: label(hit.wing, hit.room), reference: reference(hit.id) }],
              })),
          };
        },
        async get(request) {
          assertRead();
          const { id, revision } = request.reference;
          if (revision !== undefined || !DRAWER_ID.test(id)) return { status: "not_found" };
          const cfg = deps.config();
          let drawer;
          try {
            drawer = await getDrawer(deps.client(), id, cfg.getTimeoutMs);
          } catch (error) {
            // A failed fetch is not "not found"; it also never trips the recall back-off.
            throw new Error(`mempalace-memory: memory get unavailable (${errorClass(error)})`);
          }
          assertRead();
          // Wing scope, archive isolation and the shared-capture filter apply to reads too: out-of-scope
          // drawers don't exist here.
          const hideShared = !cfg.recallSharedInPrivate;
          if (
            !drawer ||
            !wingAllowed(cfg, drawer.wing) ||
            !archiveAllowed(archiveScope(cfg, agentId, deps.rooms(cfg), { shared: !hideShared }), drawer.wing, drawer.room, captureHeader(drawer.content))
          ) {
            return { status: "not_found" };
          }
          const shared = sharedOrigin(cfg, agentId, { ...drawer, text: drawer.content });
          if (shared && hideShared) return { status: "not_found" };
          return {
            status: "ok",
            reference: reference(id),
            citations: [{ label: `${label(drawer.wing, drawer.room)}${shared ? ` ${SHARED_LABEL}` : ""}`, reference: reference(id) }],
            ...sliceLines(neutralize(drawer.content, { keepNewlines: true }), request.from, request.lines),
          };
        },
        async health() {
          assertCurrent();
          const cfg = deps.config();
          const details: Record<string, unknown> = {
            backend: "mempalace-http",
            autoRecall: cfg.autoRecall,
            autoCapture: cfg.autoCapture,
            ...(cfg.invalid ? { configInvalid: true } : {}),
          };
          const counters = denial ? undefined : deps.counters?.(agentId);
          if (counters) details.counters = counters;
          let missing = false;
          try {
            const status = await deps.client().callTool("mempalace_status", {}, HEALTH_TIMEOUT_MS);
            assertCurrent();
            if (!denial && typeof status?.total_drawers === "number") details.drawers = status.total_drawers;
          } catch (error) {
            assertCurrent();
            if (!noPalace(error)) {
              return { status: "unavailable", message: "MemPalace did not answer a status probe. Check the Gateway log.", details };
            }
            // MemPalace answered, but with no palace: a new one, or one it can't open. Not healthy.
            missing = true;
            details.noPalace = true;
          }
          if (cfg.invalid) {
            return { status: "degraded", message: "The plugin config is invalid; memory is off until it is fixed.", details };
          }
          if (deps.cooldown(agentId)) {
            return { status: "degraded", message: "MemPalace recall failed several times in a row; recall is backing off.", details };
          }
          if (missing) return { status: "degraded", message: NO_PALACE_STATUS, details };
          return { status: "ready", details };
        },
        async close() {},
      };
      return { provider };
    },
  };
}
