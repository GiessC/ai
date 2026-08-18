import picomatch from "picomatch";
import type { Config } from "../config.js";
import type { Logger } from "../observability/log.js";
import type { Span } from "../observability/tracer.js";
import type { ToolSpec } from "../providers/types.js";
import type { LoadedAgent } from "../registry/schema.js";
import type { MemoryStore } from "../store/memory.js";
import { handoffTool } from "./builtin/handoff.js";
import { memoryTools } from "./builtin/memory.js";
import { McpHost, splitNamespaced, type McpServerState } from "./mcp.js";

/**
 * Resolves which tools an agent may see, and executes them.
 *
 * A tool outside an agent's allowlist is never offered to the model - filtering
 * happens when the request is built, not after the model has already asked for
 * something it should not have.
 */

export interface ToolResult {
  ok: boolean;
  text: string;
}

export interface HandoffRequest {
  targetId: string;
  task: string;
  context?: string;
}

export interface ToolContext {
  agent: LoadedAgent;
  threadId: string | null;
  span: Span;
  signal?: AbortSignal;
  memory: MemoryStore;
  maxFactChars: number;
  /** Supplied by the dispatcher when this run is allowed to hand off. */
  handoff?: (req: HandoffRequest) => Promise<ToolResult>;
}

export interface BuiltinTool {
  spec: ToolSpec;
  /** Whether this agent's manifest entitles it to the tool at all. */
  availableFor: (agent: LoadedAgent) => boolean;
  run: (args: Record<string, unknown>, ctx: ToolContext) => Promise<ToolResult>;
}

/**
 * Resolves a glob allowlist then a denylist over namespaced tool names.
 * Deny is evaluated after allow, so a deny entry always wins.
 */
export function resolveAllowed(
  available: string[],
  allow: string[],
  deny: string[],
): string[] {
  if (!allow.length) return [];
  const isAllowed = picomatch(allow, { nobrace: false, dot: true });
  const isDenied = deny.length ? picomatch(deny, { nobrace: false, dot: true }) : () => false;
  return available.filter((name) => isAllowed(name) && !isDenied(name));
}

export class ToolRegistry {
  private readonly builtins: BuiltinTool[];

  constructor(
    private readonly opts: {
      /** Getter, so a config reload can swap the host without rebuilding consumers. */
      mcp: () => McpHost;
      memory: MemoryStore;
      config: () => Config;
      logger: Logger;
    },
  ) {
    this.builtins = [...memoryTools(), handoffTool()];
  }

  /** Every tool name known to the host, namespaced. */
  allNames(): string[] {
    return [
      ...this.builtins.map((b) => b.spec.name),
      ...this.opts.mcp().tools().map((t) => t.name),
    ];
  }

  allSpecs(): ToolSpec[] {
    return [...this.builtins.map((b) => b.spec), ...this.opts.mcp().tools()];
  }

  mcpStates(): McpServerState[] {
    return this.opts.mcp().states();
  }

  /**
   * Tool specs offered to one agent's model calls: entitled builtins plus MCP
   * tools, filtered by the manifest's allow and deny globs.
   */
  specsFor(agent: LoadedAgent): ToolSpec[] {
    const entitled = new Map<string, ToolSpec>();
    for (const b of this.builtins) {
      if (b.availableFor(agent)) entitled.set(b.spec.name, b.spec);
    }
    for (const t of this.opts.mcp().tools()) entitled.set(t.name, t);

    const allowed = resolveAllowed(
      [...entitled.keys()],
      agent.manifest.tools.allow,
      agent.manifest.tools.deny,
    );
    return allowed.map((name) => entitled.get(name)!);
  }

  /**
   * Tool names an agent's manifest asks for that no configured server provides.
   * Used by `doctor` to explain a silently toolless agent.
   */
  unresolvedPatternsFor(agent: LoadedAgent): string[] {
    const resolved = new Set(this.specsFor(agent).map((s) => s.name));
    const unresolved: string[] = [];
    for (const pattern of agent.manifest.tools.allow) {
      const matcher = picomatch(pattern, { dot: true });
      if (![...resolved].some((name) => matcher(name))) unresolved.push(pattern);
    }
    return unresolved;
  }

  /** MCP servers an agent's allowlist references. */
  serversReferencedBy(agent: LoadedAgent): string[] {
    const servers = new Set<string>();
    for (const pattern of agent.manifest.tools.allow) {
      const parts = splitNamespaced(pattern);
      if (parts && this.opts.mcp().has(parts.server)) servers.add(parts.server);
    }
    return [...servers];
  }

  /**
   * Executes one tool call. Enforces the allowlist again here: the model must
   * never be able to reach a tool by naming it, even if a prompt talked it into
   * trying.
   */
  async call(
    name: string,
    args: Record<string, unknown>,
    ctx: ToolContext,
  ): Promise<ToolResult> {
    const permitted = new Set(this.specsFor(ctx.agent).map((s) => s.name));
    if (!permitted.has(name)) {
      return {
        ok: false,
        text: `Tool "${name}" is not available to agent "${ctx.agent.manifest.id}".`,
      };
    }
    const builtin = this.builtins.find((b) => b.spec.name === name);
    if (builtin) {
      try {
        return await builtin.run(args, ctx);
      } catch (err) {
        this.opts.logger.error({ tool: name, err }, "builtin tool threw");
        return { ok: false, text: `${name} failed: ${(err as Error).message}` };
      }
    }
    const result = await this.opts.mcp().call(name, args, ctx.signal);
    return { ok: result.ok, text: result.text };
  }
}
