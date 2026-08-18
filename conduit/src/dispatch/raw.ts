import { addUsage, emptyUsage, RoleUnavailableError } from "../providers/types.js";
import type { DispatchContext, DispatchDeps, DispatchEvent, Dispatcher } from "./index.js";

/**
 * The debug escape hatch behind `model: <prefix>:raw`.
 *
 * No routing, no agent, no system prompt, no tools - the client's messages go
 * straight to the `default` role. This is what you reach for when you need to
 * know whether a problem is Conduit's or the backend's.
 */
export class RawDispatcher implements Dispatcher {
  readonly id = "raw";

  constructor(private readonly deps: DispatchDeps) {}

  async *run(ctx: DispatchContext): AsyncIterable<DispatchEvent> {
    const span = ctx.trace.root.child("model_call", "default:raw", {
      role: "default",
      message_count: ctx.messages.length,
    });
    const started = Date.now();
    let usage = emptyUsage();
    let finishReason = "stop";

    try {
      const stream = this.deps.pool.stream("default", {
        messages: ctx.messages,
        ...(ctx.temperature !== undefined ? { temperature: ctx.temperature } : {}),
        ...(ctx.maxTokens !== undefined ? { maxTokens: ctx.maxTokens } : {}),
        ...(ctx.stop?.length ? { stop: ctx.stop } : {}),
        signal: ctx.signal,
      });
      for await (const chunk of stream) {
        if (chunk.content) yield { type: "content", delta: chunk.content };
        if (chunk.finishReason) finishReason = chunk.finishReason;
        if (chunk.usage) usage = addUsage(usage, chunk.usage);
      }
      span.end({
        latency_ms: Date.now() - started,
        finish_reason: finishReason,
        prompt_tokens: usage.promptTokens,
        completion_tokens: usage.completionTokens,
      });
      // Emitted so every consumer of the stream reads usage the same way,
      // whether or not an agent was involved.
      yield { type: "agent_end", agentId: "raw", usage };
      yield { type: "done", finishReason };
      ctx.trace.end({ status: "ok", finalAgent: null });
    } catch (err) {
      span.fail(err, { latency_ms: Date.now() - started });
      const message =
        err instanceof RoleUnavailableError ? err.message : `raw passthrough failed: ${(err as Error).message}`;
      yield { type: "error", message, recoverable: false };
      yield { type: "done", finishReason: "error" };
      ctx.trace.end({ status: "error", error: message });
    }
  }
}
