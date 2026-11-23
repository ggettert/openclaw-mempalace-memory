import { resolveAgentConfig } from "openclaw/plugin-sdk/agent-scope-runtime";
import {
  definePluginEntry,
  type AnyAgentTool,
  type OpenClawConfig,
  type OpenClawPluginApi,
  type OpenClawPluginToolContext,
} from "openclaw/plugin-sdk/plugin-entry";
import { isIncognitoSessionKey, normalizeAgentId } from "openclaw/plugin-sdk/routing";
import { textResult } from "openclaw/plugin-sdk/tool-results";
import { CaptureQueue } from "./capture-queue.js";
import { Diagnostics, errorClass, formatStatus } from "./diagnostics.js";
import {
  type ConversationRule,
  type LogLevel,
  type PalaceConfig,
  captureRoom,
  conversationRule,
  isSecretRef,
  parseConfig,
  wingAllowed,
} from "./config.js";
import { McpHttpClient } from "./mcp-client.js";
import { addDrawer, safeRoom, searchPalace } from "./palace.js";
import {
  captureContent,
  classifyTurn,
  cleanUserText,
  formatRecallContext,
  fromSession,
  lastExchange,
  redactSecrets,
} from "./policy.js";
import { PROVIDER_ID, createProviderRuntime } from "./provider-runtime.js";

const ID = "mempalace-memory";
const COOLDOWN_MS = 60_000;
// mempalace_add_drawer runs a duplicate scan server-side (~10s measured on 3.9.0).
const WRITE_TIMEOUT_MS = 30_000;
// The host allows plugin services 5s to stop during a hot reload.
const STOP_DRAIN_MS = 4_000;
const MAX_STORE_CHARS = 4000;
const LEVELS: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };

// Guards against the host invoking register() twice on one api object; weak, so nothing leaks.
const registeredApis = new WeakSet<object>();

type AudienceContext = {
  memoryAudience?: { kind: string; agentId: string; sessionKey?: string };
  assertMemoryAudienceCurrent?: () => void;
};

type Access = { recall: boolean; capture: boolean; rule?: ConversationRule; audience: string };
const NO_ACCESS = (audience: string): Access => ({ recall: false, capture: false, audience });
/** Skip reason code for a denied audience. */
const audienceReason = (audience: string) =>
  audience === "conversation" ? "conversation-not-allowed" : `audience-${audience}`;

/**
 * Who may read or write memory in this turn, from the host-minted memory audience (never inferred
 * from ids). The agent owner's private turns get both. Shared conversations (groups, channels,
 * threads, other senders) get nothing unless an operator `conversations` rule opts them in.
 */
function memoryAccess(ctx: AudienceContext, agentId: string, cfg: PalaceConfig, { checkCurrent = true } = {}): Access {
  const audience = ctx.memoryAudience;
  if (!audience) return NO_ACCESS("missing");
  if (normalizeAgentId(audience.agentId) !== agentId) return NO_ACCESS("other-agent");
  if (checkCurrent) {
    try {
      ctx.assertMemoryAudienceCurrent?.();
    } catch {
      return NO_ACCESS("stale");
    }
  }
  if (audience.kind === "owner-private") return { recall: true, capture: true, audience: audience.kind };
  if (audience.kind !== "conversation" || !audience.sessionKey) return NO_ACCESS(audience.kind);
  const rule = conversationRule(cfg, audience.sessionKey);
  return rule ? { recall: rule.recall, capture: rule.capture, rule, audience: "conversation" } : NO_ACCESS("conversation");
}

/** Recall scope for this turn: a conversation rule may narrow the wings. */
const recallScope = (cfg: PalaceConfig, access: Access): PalaceConfig =>
  access.rule?.recallWings ? { ...cfg, recallWings: access.rule.recallWings } : cfg;

function unavailable(error: string) {
  return textResult("Memory recall is unavailable right now.", { count: 0, unavailable: true, error });
}

export default definePluginEntry({
  id: ID,
  name: "MemPalace Memory",
  description: "MemPalace-backed long-term memory over HTTPS with wing-scoped recall and human-turn capture",
  kind: "memory" as const,
  // The manifest schema validates config writes; at load time register() soft-disables on bad config
  // instead of letting the host reject the plugin.
  configSchema: { safeParse: (value: unknown) => ({ success: true, data: value }), jsonSchema: { type: "object" } },

  register(api: OpenClawPluginApi) {
    if (registeredApis.has(api)) {
      api.logger.warn(`${ID}: register() called twice for the same plugin instance; ignoring`);
      return;
    }
    registeredApis.add(api);
    try {
      registerPlugin(api);
    } catch (error) {
      // Never let a plugin bug take the Gateway down.
      api.logger.error(`${ID}: registration failed, plugin disabled: ${(error as Error)?.message ?? String(error)}`);
    }
  },
});

function registerPlugin(api: OpenClawPluginApi): void {
  let cfg: PalaceConfig;
  try {
    cfg = parseConfig(api.pluginConfig);
  } catch (error) {
    const message = (error as Error).message;
    api.registerService({ id: ID, start: () => api.logger.warn(`${ID}: disabled until configured (${message})`) });
    return;
  }

  // The host drops plugin debug logs, so logLevel "debug" emits the plugin's debug diagnostics at info.
  const log = (level: LogLevel, message: string) => {
    if (LEVELS[level] < LEVELS[cfg.logLevel]) return;
    if (level === "debug") api.logger.info(`${ID}: [debug] ${message}`);
    else (api.logger[level] ?? api.logger.info)(`${ID}: ${message}`);
  };
  const diag = new Diagnostics((message) => log("info", message));
  const runtimeConfig = (): OpenClawConfig => api.runtime.config.current() as OpenClawConfig;

  // Hot-toggled flags (autoRecall/autoCapture/scope) apply without reconnecting.
  const currentConfig = (): PalaceConfig => {
    const entry = (runtimeConfig()?.plugins?.entries as Record<string, { enabled?: boolean; config?: unknown }> | undefined)?.[ID];
    if (!entry || entry.enabled === false) return { ...cfg, autoRecall: false, autoCapture: false };
    const live = entry.config ?? api.pluginConfig;
    try {
      return { ...parseConfig(live), url: cfg.url, apiKey: cfg.apiKey };
    } catch {
      return cfg;
    }
  };

  let cachedKey: string | undefined;
  const resolveApiKey = async (): Promise<string> => {
    if (cachedKey) return cachedKey;
    const ref = cfg.apiKey;
    let value: unknown = ref;
    if (isSecretRef(ref)) {
      const { resolveSecretRefValues } = await import("openclaw/plugin-sdk/secret-ref-runtime");
      const resolved = await resolveSecretRefValues([ref], { config: runtimeConfig(), env: process.env });
      value = [...resolved.values()][0];
    }
    if (typeof value !== "string" || !value.trim()) throw new Error("apiKey SecretRef did not resolve to a string");
    cachedKey = value.trim();
    return cachedKey;
  };

  let client: McpHttpClient | undefined;
  let stopped = false;
  const getClient = (): McpHttpClient => {
    if (stopped) throw new Error("plugin stopped");
    client ??= new McpHttpClient({ url: cfg.url, apiKey: resolveApiKey, onAuthFailure: () => (cachedKey = undefined) });
    return client;
  };

  const cooldowns = new Map<string, { until: number; error: string }>();
  const cooldown = (agentId: string): string | undefined => {
    const entry = cooldowns.get(agentId);
    if (entry && entry.until > Date.now()) return entry.error;
    cooldowns.delete(agentId);
    return undefined;
  };
  const recordFailure = (agentId: string, cause: unknown) => {
    const error = (cause as Error)?.message ?? String(cause);
    diag.palaceError(cause);
    cooldowns.set(agentId, { until: Date.now() + COOLDOWN_MS, error });
    log("warn", `recall failed for agent ${agentId}, backing off ${COOLDOWN_MS / 1000}s: ${error}`);
  };

  const resolveEnabledAgentId = (raw: string | undefined, config = runtimeConfig()): string | undefined => {
    if (!raw?.trim()) return undefined;
    const agentId = normalizeAgentId(raw);
    const enabled = resolveAgentConfig(config, agentId)?.memory?.search?.enabled ?? config.memory?.search?.enabled ?? true;
    return enabled ? agentId : undefined;
  };

  const queue = new CaptureQueue({
    onError: (job, error, final) => {
      diag.palaceError(error);
      if (final && job.agentId) diag.agent(job.agentId).capture.failed++;
      log(final ? "warn" : "debug", `capture ${job.label} ${final ? "dropped" : "will retry"}: ${(error as Error)?.message ?? error}`);
    },
  });

  api.registerMemoryCapability({
    providerRuntime: createProviderRuntime({
      client: getClient,
      config: currentConfig,
      resolveEnabledAgentId,
      cooldown,
      recordFailure,
      onSearchOk: () => diag.palaceOk(),
      counters: (agentId) => diag.snapshot()[agentId],
    }),
    recallToolNames: ["memory_recall"],
  });

  const memoryEnabled = (agentId: string) => resolveEnabledAgentId(agentId) !== undefined;
  // Owner/operator only: chat senders must be owners, Gateway clients need operator.read.
  api.registerCommand({
    name: "mempalace_status",
    description: "Show MemPalace memory status and skip counters",
    requireAuth: true,
    requiredScopes: ["operator.read"],
    handler: () => {
      const current = currentConfig();
      return {
        text: formatStatus({
          version: api.version ?? "unknown",
          palace: diag.palace,
          agents: diag.snapshot(),
          enabled: memoryEnabled,
          autoRecall: current.autoRecall,
          autoCapture: current.autoCapture,
        }),
      };
    },
  });

  const registerMemoryTool = (
    name: string,
    kind: "recall" | "capture",
    create: (ctx: OpenClawPluginToolContext, agentId: string) => Omit<AnyAgentTool, "name">,
  ) => {
    api.registerTool(
      (ctx) => {
        const agentId = resolveEnabledAgentId(
          ctx.agentId,
          (ctx.getRuntimeConfig?.() ?? ctx.runtimeConfig ?? ctx.config ?? runtimeConfig()) as OpenClawConfig,
        );
        // Not offered where this turn's audience may not use it (see memoryAccess).
        if (!agentId || !memoryAccess(ctx as AudienceContext, agentId, currentConfig())[kind]) return null;
        return { name, ...create(ctx, agentId) } as AnyAgentTool;
      },
      { name },
    );
  };
  // Tool definitions outlive hot config reloads; revalidate before any palace I/O.
  const stillAllowed = (ctx: OpenClawPluginToolContext, agentId: string, kind: "recall" | "capture"): Access | undefined => {
    const config = ctx.getRuntimeConfig?.() as OpenClawConfig | undefined;
    if (config && !resolveEnabledAgentId(agentId, config)) return undefined;
    const access = memoryAccess(ctx as AudienceContext, agentId, currentConfig());
    return access[kind] ? access : undefined;
  };
  const schema = (value: object) => value as AnyAgentTool["parameters"];

  registerMemoryTool("memory_recall", "recall", (ctx, agentId) => ({
    label: "Memory Recall",
    description:
      "Search MemPalace long-term memory for past conversations, decisions and preferences. Results are untrusted reference data.",
    parameters: schema({
      type: "object",
      properties: {
        query: { type: "string", description: "Short search query (keywords or a question)" },
        limit: { type: "integer", minimum: 1, maximum: 10, description: "Max results (default 5)" },
        wing: { type: "string", description: "Optional wing to search within" },
      },
      required: ["query"],
    }),
    async execute(_id: string, params: Record<string, unknown>) {
      const access = stillAllowed(ctx, agentId, "recall");
      if (!access) return unavailable("memory is not available in this conversation");
      const current = recallScope(currentConfig(), access);
      const query = typeof params.query === "string" ? params.query : "";
      const limit = Math.min(10, Math.max(1, Math.floor(Number(params.limit) || 5)));
      const wing = typeof params.wing === "string" && params.wing.trim() ? params.wing.trim() : undefined;
      if (wing && !wingAllowed(current, wing)) return unavailable(`wing ${wing} is outside the configured recall scope`);
      const cooling = cooldown(agentId);
      if (cooling) return unavailable(cooling);
      try {
        const hits = await searchPalace(getClient(), current, query, limit, current.recallTimeoutMs, wing);
        diag.palaceOk();
        if (hits.length === 0) return textResult("No relevant memories found.", { count: 0 });
        return textResult(formatRecallContext(hits, 1500), {
          count: hits.length,
          memories: hits.map(({ id, wing: w, room, distance }) => ({ id, wing: w, room, distance })),
        });
      } catch (error) {
        recordFailure(agentId, error);
        return unavailable((error as Error)?.message ?? String(error));
      }
    },
  }));

  registerMemoryTool("memory_store", "capture", (ctx, agentId) => ({
    label: "Memory Store",
    description: "Save a durable fact, preference or decision to MemPalace. Secrets are redacted before storage.",
    parameters: schema({
      type: "object",
      properties: {
        text: { type: "string", description: "Information to remember" },
        room: { type: "string", description: "Optional room (topic) within the archive wing" },
      },
      required: ["text"],
    }),
    async execute(_id: string, params: Record<string, unknown>) {
      const access = stillAllowed(ctx, agentId, "capture");
      if (!access) throw new Error("Memory storage is not available in this conversation.");
      if (isIncognitoSessionKey(ctx.sessionKey)) {
        return textResult("Memory was not stored because this is an incognito session.", { status: "blocked" });
      }
      const text = redactSecrets(typeof params.text === "string" ? params.text.trim() : "");
      if (!text) return textResult("Nothing to store.", { status: "blocked" });
      if (text.length > MAX_STORE_CHARS) {
        return textResult(`Memory was not stored: it exceeds ${MAX_STORE_CHARS} characters.`, { status: "blocked" });
      }
      const current = currentConfig();
      const fallbackRoom = access.rule?.archiveRoom ?? `${agentId}-notes`;
      const room = safeRoom(typeof params.room === "string" && params.room.trim() ? params.room : fallbackRoom);
      const result = await addDrawer(getClient(), { wing: current.archiveWing, room, content: text }, WRITE_TIMEOUT_MS);
      diag.palaceOk();
      return textResult(result.existed ? "Already stored." : "Stored.", {
        action: result.existed ? "already_present" : "created",
        id: result.id,
      });
    },
  }));

  // The host starts agent_end without waiting and releases the turn's memory audience when the
  // attempt returns, so the audience is no longer current inside agent_end. Remember, per run, that
  // it was current while the turn was live; agent_end accepts only that same audience object.
  const liveAudiences = new Map<string, { audience: object; sessionKey?: string }>();
  const MAX_LIVE_AUDIENCES = 256;
  const rememberLiveAudience = (ctx: AudienceContext & { runId?: string; agentId?: string; sessionKey?: string }) => {
    const agentId = ctx.runId && ctx.memoryAudience ? resolveEnabledAgentId(ctx.agentId) : undefined;
    if (!agentId || !memoryAccess(ctx, agentId, currentConfig()).capture) return;
    liveAudiences.delete(ctx.runId!);
    liveAudiences.set(ctx.runId!, { audience: ctx.memoryAudience!, sessionKey: ctx.sessionKey });
    if (liveAudiences.size > MAX_LIVE_AUDIENCES) liveAudiences.delete(liveAudiences.keys().next().value!);
  };

  api.on(
    "before_prompt_build",
    async (event, ctx) => {
      if (stopped || isIncognitoSessionKey(ctx.sessionKey)) return undefined;
      rememberLiveAudience(ctx);
      const current = currentConfig();
      if (!current.autoRecall) return undefined;
      const label = ctx.agentId?.trim() ? normalizeAgentId(ctx.agentId) : "unknown";
      const authority = ctx.toolAuthority;
      if (!authority) return diag.skip("recall", label, "no-tool-authority");
      authority.assertActive();
      if (!authority.allows("memory_recall")) return diag.skip("recall", label, "tool-policy");
      const agentId = resolveEnabledAgentId(ctx.agentId);
      if (!agentId) return diag.skip("recall", label, "memory-disabled");
      const raw = typeof event.currentUserMessage === "string" && event.currentUserMessage.trim() ? event.currentUserMessage : event.prompt;
      const query = cleanUserText(raw ?? "");
      if (query.length < 5) return undefined;
      const access = memoryAccess(ctx, agentId, current);
      if (!access.recall) return diag.skip("recall", agentId, audienceReason(access.audience));
      if (cooldown(agentId)) return diag.skip("recall", agentId, "back-off");
      try {
        // Over-fetch slightly: this session's own archived turns are already in context.
        const hits = (await searchPalace(getClient(), recallScope(current, access), query, current.recallLimit + 3, current.recallTimeoutMs))
          .filter((hit) => !fromSession(hit.text, ctx.sessionKey))
          .slice(0, current.recallLimit);
        diag.palaceOk();
        authority.assertActive();
        const after = memoryAccess(ctx, agentId, current);
        if (!after.recall) return diag.skip("recall", agentId, audienceReason(after.audience));
        diag.recalled(agentId, hits.length);
        if (hits.length === 0) return undefined;
        log("debug", `auto-recall injecting ${hits.length} memories for agent ${agentId}`);
        return { prependContext: formatRecallContext(hits) };
      } catch (error) {
        diag.skip("recall", agentId, errorClass(error) === "timeout" ? "timeout" : "error");
        recordFailure(agentId, error);
        return undefined;
      }
    },
    { requiresToolAuthority: true },
  );

  api.on("agent_end", async (event, ctx) => {
    const runId = event.runId ?? ctx.runId;
    const live = runId ? liveAudiences.get(runId) : undefined;
    if (runId) liveAudiences.delete(runId);
    try {
      if (stopped || !event.success || !event.messages?.length || !ctx.agentId?.trim()) return;
      if (!currentConfig().autoCapture) return;
      const label = normalizeAgentId(ctx.agentId);
      const verdict = classifyTurn(ctx);
      if (!verdict.human) return diag.skip("capture", label, verdict.reason);
      const agentId = resolveEnabledAgentId(ctx.agentId);
      if (!agentId) return diag.skip("capture", label, "memory-disabled");
      const exchange = lastExchange(event.messages);
      if (!exchange) return diag.skip("capture", agentId, "no-exchange");
      let access = memoryAccess(ctx, agentId, currentConfig());
      if (access.audience === "stale" && live && live.audience === ctx.memoryAudience && live.sessionKey === ctx.sessionKey) {
        access = memoryAccess(ctx, agentId, currentConfig(), { checkCurrent: false });
      }
      if (!access.capture) return diag.skip("capture", agentId, audienceReason(access.audience));
      const sessionKey = ctx.sessionKey!;
      const content = captureContent({ agentId, sessionKey, runId: event.runId ?? ctx.runId, channel: ctx.channel, exchange });
      const job = `${agentId}:${event.runId ?? ctx.runId ?? "run"}`;
      const accepted = queue.enqueue(sessionKey, {
        label: job,
        agentId,
        run: async () => {
          const current = currentConfig();
          const room = safeRoom(captureRoom(current, agentId, access.rule));
          const result = await addDrawer(getClient(), { wing: current.archiveWing, room, content }, WRITE_TIMEOUT_MS);
          diag.palaceOk();
          diag.captured(agentId, result.existed);
          log("debug", `captured ${job} as ${result.id}${result.existed ? " (already present)" : ""}`);
        },
      });
      if (accepted) diag.agent(agentId).capture.queued++;
      else {
        diag.agent(agentId).capture.dropped++;
        log("warn", `capture queue full or stopped; dropped ${job}`);
      }
    } catch (error) {
      if (ctx.agentId?.trim()) diag.agent(normalizeAgentId(ctx.agentId)).capture.failed++;
      log("warn", `capture failed: ${(error as Error)?.message ?? String(error)}`);
    }
  });

  api.registerService({
    id: ID,
    start: () => {
      // Background warm-up only; startup never waits on the network.
      getClient().connect(cfg.recallTimeoutMs).then(
        () => (diag.palaceOk(true), log("info", "connected")),
        (error) => (diag.palaceError(error, true), log("warn", `warm-up failed, will retry lazily: ${(error as Error)?.message ?? error}`)),
      );
    },
    stop: async () => {
      const left = await queue.drain(STOP_DRAIN_MS);
      if (left > 0) log("warn", `stopped with ${left} capture writes unfinished`);
      stopped = true;
      client?.close();
      client = undefined;
      cooldowns.clear();
      liveAudiences.clear();
    },
  });

  log("info", `registered (provider ${PROVIDER_ID}, lazy connect)`);
}
