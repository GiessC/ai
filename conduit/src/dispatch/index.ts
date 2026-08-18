import type { Config } from "../config.js";
import type { Logger } from "../observability/log.js";
import type { Trace } from "../observability/tracer.js";
import type { ProviderPool } from "../providers/pool.js";
import type { ChatMessage, Usage } from "../providers/types.js";
import type { AgentRegistry } from "../registry/loader.js";
import type { Router, RouteDecision } from "../router/index.js";
import type { MemoryStore } from "../store/memory.js";
import type { ThreadStore } from "../store/threads.js";
import type { ToolRegistry } from "../tools/registry.js";

/**
 * The event stream every frontend consumes.
 *
 * The gateway translates these into OpenAI SSE chunks. Nothing outside
 * `dispatch/` and `gateway/` may know about SSE: adding a chat-bot or CLI
 * adapter later must be a matter of writing a second consumer of this stream,
 * not a fork of the request path.
 */
export type DispatchEvent =
  | { type: "route"; decision: RouteDecision }
  | { type: "agent_start"; agentId: string; depth: number }
  | { type: "content"; delta: string }
  | { type: "tool_call"; name: string; args: unknown; callId: string }
  | { type: "tool_result"; callId: string; ok: boolean; preview: string }
  | { type: "handoff"; from: string; to: string; task: string }
  | { type: "agent_end"; agentId: string; usage: Usage }
  | { type: "error"; message: string; recoverable: boolean }
  | { type: "done"; finishReason: string };

export interface DispatchContext {
  /** Messages exactly as the client sent them, system messages included. */
  messages: ChatMessage[];
  /** Agent named by the `model` field, when the client bypassed the router. */
  explicitAgentId: string | null;
  threadId: string;
  clientUser: string | null;
  modelField: string;
  temperature?: number;
  maxTokens?: number;
  stop?: string[];
  trace: Trace;
  signal: AbortSignal;
  logger: Logger;
}

export interface Dispatcher {
  readonly id: string;
  run(ctx: DispatchContext): AsyncIterable<DispatchEvent>;
}

/** Everything a dispatcher needs from the rest of the process. */
export interface DispatchDeps {
  config: () => Config;
  registry: AgentRegistry;
  router: Router;
  pool: ProviderPool;
  tools: ToolRegistry;
  threads: ThreadStore;
  memory: MemoryStore;
  logger: Logger;
}

/** Registry of dispatch strategies. v1 ships exactly one. */
export class DispatcherRegistry {
  private readonly dispatchers = new Map<string, Dispatcher>();

  register(dispatcher: Dispatcher): void {
    this.dispatchers.set(dispatcher.id, dispatcher);
  }

  get(id: string): Dispatcher | null {
    return this.dispatchers.get(id) ?? null;
  }

  ids(): string[] {
    return [...this.dispatchers.keys()];
  }
}
