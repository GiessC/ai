import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport, getDefaultEnvironment } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { McpServerConfig } from "../config.js";
import type { Logger } from "../observability/log.js";
import type { ToolSpec } from "../providers/types.js";

/**
 * Conduit is an MCP host. Every tool an agent can call comes from an MCP server
 * declared in config, with two exceptions: the builtin `handoff` and `memory_*`
 * tools. There is no bespoke tool plumbing beyond this file.
 *
 * Tools are namespaced `<serverId>__<toolName>` so two servers may expose the
 * same tool name without colliding.
 */

export const NAMESPACE_SEPARATOR = "__";

export function namespaced(serverId: string, toolName: string): string {
  return `${serverId}${NAMESPACE_SEPARATOR}${toolName}`;
}

export function splitNamespaced(name: string): { server: string; tool: string } | null {
  const idx = name.indexOf(NAMESPACE_SEPARATOR);
  if (idx <= 0) return null;
  return {
    server: name.slice(0, idx),
    tool: name.slice(idx + NAMESPACE_SEPARATOR.length),
  };
}

export interface McpToolResult {
  ok: boolean;
  text: string;
  isError?: boolean;
}

export interface McpServerState {
  id: string;
  connected: boolean;
  transport: "stdio" | "http";
  target: string;
  tools: ToolSpec[];
  error: string | null;
  lastAttemptAt: number;
}

const RECONNECT_BACKOFF_MS = 30_000;

class McpConnection {
  private client: Client | null = null;
  private connecting: Promise<void> | null = null;
  private toolSpecs: ToolSpec[] = [];
  private lastError: string | null = null;
  private lastAttemptAt = 0;

  constructor(
    readonly config: McpServerConfig,
    private readonly logger: Logger,
  ) {}

  get id(): string {
    return this.config.id;
  }

  get connected(): boolean {
    return this.client !== null;
  }

  get tools(): ToolSpec[] {
    return this.toolSpecs;
  }

  get target(): string {
    return this.config.transport === "stdio"
      ? [this.config.command, ...this.config.args].filter(Boolean).join(" ")
      : (this.config.url ?? "");
  }

  state(): McpServerState {
    return {
      id: this.id,
      connected: this.connected,
      transport: this.config.transport,
      target: this.target,
      tools: this.toolSpecs,
      error: this.lastError,
      lastAttemptAt: this.lastAttemptAt,
    };
  }

  private buildTransport() {
    if (this.config.transport === "http") {
      return new StreamableHTTPClientTransport(new URL(this.config.url!), {
        requestInit: { headers: this.config.headers },
      });
    }
    return new StdioClientTransport({
      command: this.config.command!,
      args: this.config.args,
      env: { ...getDefaultEnvironment(), ...this.config.env },
      ...(this.config.cwd ? { cwd: this.config.cwd } : {}),
      stderr: "ignore",
    });
  }

  /** Connects and lists tools. Failure is recorded, never thrown to the caller. */
  async connect(force = false): Promise<void> {
    if (this.client && !force) return;
    if (this.connecting) return this.connecting;
    // Do not hammer a server that just refused us; an agent request should fail
    // fast and degrade rather than wait out a dead process every turn.
    if (!force && this.lastError && Date.now() - this.lastAttemptAt < RECONNECT_BACKOFF_MS) {
      return;
    }

    this.connecting = (async () => {
      this.lastAttemptAt = Date.now();
      try {
        await this.close();
        const client = new Client(
          { name: "conduit", version: "0.1.0" },
          { capabilities: {} },
        );
        const transport = this.buildTransport();
        await withTimeout(
          client.connect(transport),
          this.config.connect_timeout_ms,
          `connecting to MCP server "${this.id}"`,
        );
        const listed = await withTimeout(
          client.listTools(),
          this.config.connect_timeout_ms,
          `listing tools on MCP server "${this.id}"`,
        );
        this.client = client;
        this.toolSpecs = (listed.tools ?? []).map((t) => ({
          name: namespaced(this.id, t.name),
          description: t.description ?? `${t.name} (via ${this.id})`,
          parameters: normalizeSchema(t.inputSchema as Record<string, unknown> | undefined),
        }));
        this.lastError = null;
        this.logger.info({ server: this.id, tools: this.toolSpecs.length }, "MCP server connected");
      } catch (err) {
        this.lastError = (err as Error).message;
        this.toolSpecs = [];
        this.client = null;
        this.logger.warn(
          { server: this.id, err: this.lastError },
          "MCP server unavailable; agents depending on it will degrade",
        );
      } finally {
        this.connecting = null;
      }
    })();
    return this.connecting;
  }

  async call(tool: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<McpToolResult> {
    await this.connect();
    if (!this.client) {
      return { ok: false, text: `MCP server "${this.id}" is not connected: ${this.lastError ?? "unknown reason"}` };
    }
    try {
      const result = await withTimeout(
        this.client.callTool({ name: tool, arguments: args }, undefined, {
          ...(signal ? { signal } : {}),
          timeout: this.config.call_timeout_ms,
        }),
        this.config.call_timeout_ms,
        `calling ${namespaced(this.id, tool)}`,
      );
      const text = flattenContent((result as { content?: unknown }).content);
      const isError = Boolean((result as { isError?: boolean }).isError);
      return { ok: !isError, text, isError };
    } catch (err) {
      // A failed call may mean the process died; drop the client so the next
      // call reconnects instead of writing into a closed pipe.
      this.client = null;
      this.lastError = (err as Error).message;
      return { ok: false, text: `${namespaced(this.id, tool)} failed: ${this.lastError}` };
    }
  }

  async close(): Promise<void> {
    const client = this.client;
    this.client = null;
    if (!client) return;
    try {
      await client.close();
    } catch {
      // A server that will not shut down cleanly is not worth failing over.
    }
  }
}

/** MCP tool schemas are JSON Schema already, but some servers omit the wrapper. */
function normalizeSchema(schema: Record<string, unknown> | undefined): Record<string, unknown> {
  if (!schema || typeof schema !== "object") {
    return { type: "object", properties: {}, additionalProperties: true };
  }
  if (!schema.type) return { type: "object", ...schema };
  return schema;
}

function flattenContent(content: unknown): string {
  if (!Array.isArray(content)) return typeof content === "string" ? content : JSON.stringify(content ?? null);
  const parts: string[] = [];
  for (const item of content) {
    const block = item as Record<string, unknown>;
    if (block?.type === "text" && typeof block.text === "string") parts.push(block.text);
    else if (block?.type === "resource" && block.resource) parts.push(JSON.stringify(block.resource));
    else parts.push(JSON.stringify(block));
  }
  return parts.join("\n");
}

async function withTimeout<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${what} timed out after ${ms}ms`)), ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export class McpHost {
  private readonly connections = new Map<string, McpConnection>();

  constructor(
    servers: McpServerConfig[],
    private readonly logger: Logger,
  ) {
    for (const server of servers) {
      if (!server.enabled) continue;
      this.connections.set(server.id, new McpConnection(server, logger));
    }
  }

  /** Connects to every declared server. Failures are recorded, not thrown. */
  async connectAll(force = false): Promise<void> {
    await Promise.all([...this.connections.values()].map((c) => c.connect(force)));
  }

  tools(): ToolSpec[] {
    return [...this.connections.values()].flatMap((c) => c.tools);
  }

  states(): McpServerState[] {
    return [...this.connections.values()].map((c) => c.state());
  }

  has(serverId: string): boolean {
    return this.connections.has(serverId);
  }

  async call(
    name: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<McpToolResult> {
    const parts = splitNamespaced(name);
    if (!parts) return { ok: false, text: `"${name}" is not a namespaced MCP tool name` };
    const connection = this.connections.get(parts.server);
    if (!connection) {
      return { ok: false, text: `no MCP server named "${parts.server}" is configured` };
    }
    return connection.call(parts.tool, args, signal);
  }

  async close(): Promise<void> {
    await Promise.all([...this.connections.values()].map((c) => c.close()));
    this.connections.clear();
  }
}
