import { isLoopbackHost, type AuthScheme } from "./config.js";

const PROTOCOL_VERSION = "2025-06-18";
/** Response body cap. A search or a get_drawer answer is a few hundred kB at most. */
export const MAX_BODY_BYTES = 4 * 1024 * 1024;

export type McpErrorKind = "timeout" | "auth" | "http" | "protocol" | "tool" | "closed";

/** Fixed reason codes for a tool-level error (`kind: "tool"`); docs/troubleshooting.md lists them. */
export const TOOL_REASONS = ["invalid-argument", "not-found", "timeout", "storage", "rate-limited", "internal", "unknown"] as const;
export type ToolReason = (typeof TOOL_REASONS)[number];

/**
 * First match wins. Fixed alternations of literal words, each anchored on word boundaries; they run
 * on debugText output (one line, at most 200 characters), so scanning stays linear.
 */
const TOOL_REASON_PATTERNS: [ToolReason, RegExp][] = [
  ["timeout", /\b(?:timed out|time ?outs?|deadline exceeded)\b/i],
  ["rate-limited", /\b(?:rate[- ]?limit(?:ed|s|ing)?|too many requests|throttl(?:ed|ing)|quota|429)\b/i],
  ["not-found", /\b(?:not found|does not exist|doesn't exist|no such (?:drawer|wing|room|source|palace)|unknown (?:drawer|wing|room|tool))\b/i],
  ["storage", /\b(?:sqlite3?|chroma(?:db)?|database|disk|i\/o|corrupt(?:ed|ion)?|integrity|locked|no space left|hnsw|(?:vector|diverged) index|collections?)\b/i],
  ["invalid-argument", /\b(?:invalid|must be|must not|is required|requires|expected|not supported|does not support|unsupported|cannot be combined|out of range|malformed|too (?:long|short|many|large))\b/i],
  ["internal", /\b(?:internal|exception|traceback|unexpected)\b/i],
];

/** The fixed reason code for a tool error's server text. Only the code ever leaves the client. */
export function toolReason(text: string): ToolReason {
  const clipped = debugText(text);
  return TOOL_REASON_PATTERNS.find(([, pattern]) => pattern.test(clipped))?.[0] ?? "unknown";
}

/**
 * Error with a fixed, content-free message. `detail` may hold server-supplied text (truncated,
 * single-line); it is for debug logs only and is never returned to the model.
 */
export class McpError extends Error {
  /**
   * `hint`: a fixed operator hint for logs and status (never server text, host or port).
   * `reason`: a tool error's fixed reason code (toolReason), also part of `message`.
   */
  constructor(message: string, readonly kind: McpErrorKind, readonly detail?: string, readonly hint?: string, readonly reason?: ToolReason) {
    super(message);
  }
}

/** Fixed hint for a refused connection to a loopback url: the local hub probably isn't running. */
export const LOOPBACK_REFUSED_HINT = "is `mempalace serve` running?";

/** The hint for a refused connection to `url`: the fixed string for a loopback url, else undefined. */
export function loopbackRefusedHint(url: string): string | undefined {
  try {
    return isLoopbackHost(new URL(url).hostname) ? LOOPBACK_REFUSED_HINT : undefined;
  } catch {
    return undefined;
  }
}

export type McpClientOptions = {
  url: string;
  /** Resolves the API key on demand; never logged. Omitted: no auth header (loopback servers only). */
  apiKey?: () => Promise<string>;
  /** Header the key travels in; default `bearer` (`Authorization: Bearer <key>`). */
  authScheme?: AuthScheme;
  /** Called after a 401/403 so a rotated secret is re-resolved. */
  onAuthFailure?: () => void;
  fetch?: typeof fetch;
};

type JsonRpcResponse = { id?: unknown; result?: any; error?: { message?: string } };

/** Server text for debug logs: one line, bounded. */
export const debugText = (value: unknown) => String(value ?? "").replace(/[\p{Cc}\p{Cf}]+/gu, " ").slice(0, 200);

function parseJson(text: string): JsonRpcResponse {
  try {
    return JSON.parse(text) as JsonRpcResponse;
  } catch {
    // SyntaxError messages quote the body; never pass them on.
    throw new McpError("invalid JSON response", "protocol");
  }
}

function parseBody(contentType: string, body: string, id: number): JsonRpcResponse {
  if (contentType.includes("text/event-stream")) {
    for (const block of body.split(/\r?\n\r?\n/)) {
      const data = block.split(/\r?\n/).filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trimStart()).join("\n");
      if (!data) continue;
      const message = parseJson(data);
      if (message.id === id) return message;
    }
    throw new McpError("no JSON-RPC response in event stream", "protocol");
  }
  return parseJson(body);
}

/** Reads the body up to `max` bytes; larger bodies are cancelled and rejected. */
async function readBody(res: Response, max: number): Promise<string> {
  if (Number(res.headers.get("content-length") ?? 0) > max) {
    await res.body?.cancel().catch(() => {});
    throw new McpError("response too large", "protocol");
  }
  if (!res.body) return "";
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel().catch(() => {});
      throw new McpError("response too large", "protocol");
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** HTTP 404 for a stateful session; callTool re-initializes and retries once. */
class SessionExpired extends McpError {
  constructor() {
    super("MCP session expired (HTTP 404)", "http");
  }
}

/** Minimal stateless-friendly MCP streamable-HTTP client. Connects lazily; no background work. */
export class McpHttpClient {
  private nextId = 1;
  private sessionId: string | undefined;
  private initialized: Promise<void> | undefined;
  private readonly closer = new AbortController();
  private readonly doFetch: typeof fetch;

  constructor(private readonly opts: McpClientOptions) {
    this.doFetch = opts.fetch ?? fetch;
  }

  get closed(): boolean {
    return this.closer.signal.aborted;
  }

  close(): void {
    this.closer.abort();
  }

  private async post(payload: Record<string, unknown>, signal: AbortSignal): Promise<JsonRpcResponse | undefined> {
    if (this.closed) throw new McpError("client closed", "closed");
    const headers: Record<string, string> = {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": PROTOCOL_VERSION,
    };
    if (this.opts.apiKey) {
      const key = await this.opts.apiKey();
      if (this.opts.authScheme === "x-api-key") headers["x-api-key"] = key;
      else headers.authorization = `Bearer ${key}`;
    }
    if (this.sessionId) headers["mcp-session-id"] = this.sessionId;
    let res: Response;
    try {
      // Never follow redirects: fetch would replay the auth header and the body to the new origin.
      res = await this.doFetch(this.opts.url, { method: "POST", headers, body: JSON.stringify(payload), signal, redirect: "manual" });
    } catch (error) {
      if (signal.aborted) {
        throw this.closed ? new McpError("client closed", "closed") : new McpError("request timed out", "timeout");
      }
      // fetch error messages can quote header values (the key); keep only the error code.
      const code = (error as { cause?: { code?: unknown } })?.cause?.code;
      const hint = code === "ECONNREFUSED" ? loopbackRefusedHint(this.opts.url) : undefined;
      throw new McpError(`network error (${typeof code === "string" ? debugText(code) : "unknown"})`, "http", undefined, hint);
    }
    if (res.status >= 300 && res.status < 400) {
      await res.body?.cancel().catch(() => {});
      throw new McpError(`redirect refused (HTTP ${res.status})`, "http");
    }
    const session = res.headers.get("mcp-session-id");
    if (session) this.sessionId = session;
    let body: string;
    try {
      body = await readBody(res, MAX_BODY_BYTES);
    } catch (error) {
      if (error instanceof McpError) throw error;
      if (signal.aborted) throw this.closed ? new McpError("client closed", "closed") : new McpError("request timed out", "timeout");
      throw new McpError("response read failed", "http");
    }
    if (res.status === 401 || res.status === 403) {
      this.opts.onAuthFailure?.();
      throw new McpError(`authentication rejected (HTTP ${res.status})`, "auth");
    }
    if (res.status === 404 && this.sessionId) {
      // Stateful server dropped our session (e.g. it restarted): callTool re-initializes and retries once.
      this.sessionId = undefined;
      this.initialized = undefined;
      throw new SessionExpired();
    }
    if (!res.ok && res.status !== 202) throw new McpError(`HTTP ${res.status}`, "http");
    if (!("id" in payload) || !body.trim()) return undefined;
    return parseBody(res.headers.get("content-type") ?? "", body, payload.id as number);
  }

  private async rpc(method: string, params: unknown, signal: AbortSignal): Promise<any> {
    const id = this.nextId++;
    const response = await this.post({ jsonrpc: "2.0", id, method, params }, signal);
    if (!response) throw new McpError(`empty response to ${method}`, "protocol");
    if (response.error) throw new McpError("JSON-RPC error", "protocol", debugText(response.error.message));
    return response.result;
  }

  /** Initializes the MCP session; used lazily by callTool and for background warm-up. */
  connect(timeoutMs: number): Promise<void> {
    return this.ensureInitialized(AbortSignal.any([this.closer.signal, AbortSignal.timeout(timeoutMs)]));
  }

  private ensureInitialized(signal: AbortSignal): Promise<void> {
    this.initialized ??= (async () => {
      await this.rpc("initialize", {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: "openclaw-mempalace-memory", version: "2" },
      }, signal);
      await this.post({ jsonrpc: "2.0", method: "notifications/initialized" }, signal);
    })().catch((error) => {
      this.initialized = undefined;
      throw error;
    });
    return this.initialized;
  }

  /** Calls a MemPalace tool and returns its parsed JSON payload. Tool-level `{error}` throws. */
  async callTool(name: string, args: Record<string, unknown>, timeoutMs: number): Promise<any> {
    const signal = AbortSignal.any([this.closer.signal, AbortSignal.timeout(timeoutMs)]);
    let result: any;
    try {
      await this.ensureInitialized(signal);
      result = await this.rpc("tools/call", { name, arguments: args }, signal);
    } catch (error) {
      if (!(error instanceof SessionExpired)) throw error;
      // One fresh session within the same deadline.
      await this.ensureInitialized(signal);
      result = await this.rpc("tools/call", { name, arguments: args }, signal);
    }
    const text = result?.content?.find?.((c: { type?: string }) => c?.type === "text")?.text;
    let payload: any = text;
    if (typeof text === "string") {
      try {
        payload = JSON.parse(text);
      } catch {
        payload = { text };
      }
    }
    if (result?.isError || (payload && typeof payload === "object" && typeof payload.error === "string")) {
      const detail = debugText(payload?.error ?? payload?.text ?? "");
      const reason = toolReason(detail);
      throw new McpError(`${name}: tool error (${reason})`, "tool", detail, undefined, reason);
    }
    return payload;
  }
}

