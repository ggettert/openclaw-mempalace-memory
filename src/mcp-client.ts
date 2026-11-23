const PROTOCOL_VERSION = "2025-06-18";

export class McpError extends Error {
  constructor(message: string, readonly kind: "timeout" | "auth" | "http" | "protocol" | "tool" | "closed") {
    super(message);
  }
}

export type McpClientOptions = {
  url: string;
  /** Resolves the API key on demand; never logged. */
  apiKey: () => Promise<string>;
  /** Called after a 401/403 so a rotated secret is re-resolved. */
  onAuthFailure?: () => void;
  fetch?: typeof fetch;
};

type JsonRpcResponse = { id?: unknown; result?: any; error?: { message?: string } };

function parseBody(contentType: string, body: string, id: number): JsonRpcResponse {
  if (contentType.includes("text/event-stream")) {
    for (const block of body.split(/\r?\n\r?\n/)) {
      const data = block.split(/\r?\n/).filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trimStart()).join("\n");
      if (!data) continue;
      const message = JSON.parse(data) as JsonRpcResponse;
      if (message.id === id) return message;
    }
    throw new McpError("no JSON-RPC response in event stream", "protocol");
  }
  return JSON.parse(body) as JsonRpcResponse;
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
      "x-api-key": await this.opts.apiKey(),
    };
    if (this.sessionId) headers["mcp-session-id"] = this.sessionId;
    let res: Response;
    try {
      res = await this.doFetch(this.opts.url, { method: "POST", headers, body: JSON.stringify(payload), signal });
    } catch (error) {
      if (signal.aborted) {
        throw this.closed ? new McpError("client closed", "closed") : new McpError("request timed out", "timeout");
      }
      throw new McpError(`network error: ${(error as Error)?.message ?? "unknown"}`, "http");
    }
    const session = res.headers.get("mcp-session-id");
    if (session) this.sessionId = session;
    const body = await res.text();
    if (res.status === 401 || res.status === 403) {
      this.opts.onAuthFailure?.();
      throw new McpError(`authentication rejected (HTTP ${res.status})`, "auth");
    }
    if (res.status === 404 && this.sessionId) {
      // Stateful server dropped our session: re-initialize on the next call.
      this.sessionId = undefined;
      this.initialized = undefined;
    }
    if (!res.ok && res.status !== 202) throw new McpError(`HTTP ${res.status}`, "http");
    if (!("id" in payload) || !body.trim()) return undefined;
    return parseBody(res.headers.get("content-type") ?? "", body, payload.id as number);
  }

  private async rpc(method: string, params: unknown, signal: AbortSignal): Promise<any> {
    const id = this.nextId++;
    const response = await this.post({ jsonrpc: "2.0", id, method, params }, signal);
    if (!response) throw new McpError(`empty response to ${method}`, "protocol");
    if (response.error) throw new McpError(response.error.message ?? "JSON-RPC error", "protocol");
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
    await this.ensureInitialized(signal);
    const result = await this.rpc("tools/call", { name, arguments: args }, signal);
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
      throw new McpError(`${name}: ${String(payload?.error ?? payload?.text ?? "tool error").slice(0, 200)}`, "tool");
    }
    return payload;
  }
}
