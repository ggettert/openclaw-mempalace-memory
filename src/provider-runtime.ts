import type { MemoryPluginCapability } from "openclaw/plugin-sdk/memory-host-core";
import { normalizeAgentId } from "openclaw/plugin-sdk/routing";
import { type PalaceConfig, wingAllowed } from "./config.js";
import type { McpHttpClient } from "./mcp-client.js";
import { getDrawer, searchPalace } from "./palace.js";

type ProviderRuntime = NonNullable<MemoryPluginCapability["providerRuntime"]>;
type OpenParams = Parameters<ProviderRuntime["open"]>[0];
type Handle = NonNullable<Awaited<ReturnType<ProviderRuntime["open"]>>["provider"]>;
type Authority = OpenParams["context"]["authority"];

export const PROVIDER_ID = "mempalace-memory";
const HEALTH_TIMEOUT_MS = 5000;

export type ProviderDeps = {
  client(): McpHttpClient;
  config(): PalaceConfig;
  resolveEnabledAgentId(raw: string | undefined): string | undefined;
  cooldown(agentId: string): string | undefined;
  recordFailure(agentId: string, error: unknown): void;
  onSearchOk?(): void;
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
      const assertRead = () => {
        if (denial) throw new Error(`mempalace-memory: memory access denied: ${denial}`);
        assertCurrent();
      };
      const reference = (id: string) => ({ providerId: PROVIDER_ID, id });
      const provider: Handle = {
        capabilities: { sources: ["memory"], pagination: false, candidates: [], projectFilter: false },
        async search(request) {
          if (denial) {
            assertCurrent();
            return { hits: [], warning: `mempalace-memory: not searched: ${denial}` };
          }
          assertCurrent();
          const cooling = deps.cooldown(agentId);
          if (cooling) throw new Error(`mempalace-memory: search unavailable: ${cooling}`);
          const cfg = deps.config();
          const limit = Math.min(20, Math.max(1, Math.floor(request.maxResults ?? 5)));
          let hits;
          try {
            hits = await searchPalace(deps.client(), cfg, request.query, limit, cfg.recallTimeoutMs);
            deps.onSearchOk?.();
          } catch (error) {
            deps.recordFailure(agentId, error);
            throw new Error(`mempalace-memory: search failed: ${(error as Error).message}`);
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
                excerpt: hit.text.slice(0, 1000),
                score,
                source: "memory",
                citations: [{ label: `mempalace:${hit.wing}/${hit.room}`, reference: reference(hit.id) }],
              })),
          };
        },
        async get(request) {
          assertRead();
          const { id, revision } = request.reference;
          if (revision !== undefined || !/^drawer_[A-Za-z0-9 _.-]+$/.test(id)) return { status: "not_found" };
          const cfg = deps.config();
          let drawer;
          try {
            drawer = await getDrawer(deps.client(), id, cfg.getTimeoutMs);
          } catch (error) {
            // A failed fetch is not "not found"; it also never trips the recall back-off.
            throw new Error(`mempalace-memory: memory get unavailable: ${(error as Error).message}`);
          }
          assertRead();
          // Wing scope applies to reads too: excluded wings are invisible through this provider.
          if (!drawer || !wingAllowed(cfg, drawer.wing)) return { status: "not_found" };
          return {
            status: "ok",
            reference: reference(id),
            citations: [{ label: `mempalace:${drawer.wing}/${drawer.room}`, reference: reference(id) }],
            ...sliceLines(drawer.content, request.from, request.lines),
          };
        },
        async health() {
          assertCurrent();
          const cfg = deps.config();
          const details: Record<string, unknown> = {
            backend: "mempalace-http",
            autoRecall: cfg.autoRecall,
            autoCapture: cfg.autoCapture,
          };
          const counters = denial ? undefined : deps.counters?.(agentId);
          if (counters) details.counters = counters;
          try {
            const status = await deps.client().callTool("mempalace_status", {}, HEALTH_TIMEOUT_MS);
            assertCurrent();
            if (!denial && typeof status?.total_drawers === "number") details.drawers = status.total_drawers;
          } catch {
            assertCurrent();
            return { status: "unavailable", message: "MemPalace did not answer a status probe. Check the Gateway log.", details };
          }
          if (deps.cooldown(agentId)) {
            return { status: "degraded", message: "A recent MemPalace recall failed; recall is backing off.", details };
          }
          return { status: "ready", details };
        },
        async close() {},
      };
      return { provider };
    },
  };
}
