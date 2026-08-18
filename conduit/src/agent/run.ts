import { randomUUID } from "node:crypto";
import type { Config } from "../config.js";
import type { DispatchEvent } from "../dispatch/index.js";
import type { Logger } from "../observability/log.js";
import type { Span } from "../observability/tracer.js";
import type { ProviderPool } from "../providers/pool.js";
import type { ChatMessage, ToolCall, Usage } from "../providers/types.js";
import { RoleUnavailableError, addUsage, emptyUsage } from "../providers/types.js";
import type { LoadedAgent } from "../registry/schema.js";
import type { MemoryStore } from "../store/memory.js";
import type { ThreadStore } from "../store/threads.js";
import type { HandoffRequest, ToolRegistry, ToolResult } from "../tools/registry.js";
import { assembleContext } from "./context.js";

/**
 * The agent loop: assemble context, stream a completion with the agent's allowed
 * tools, execute any tool calls, repeat. Stops on a text finish, on
 * `maxToolTurns`, or on `timeoutMs`.
 *
 * Hitting the turn limit is not an error. The agent returns what it has with a
 * clear note appended, and the trace records that the limit was reached.
 */

export interface AgentRunOptions {
  agent: LoadedAgent;
  clientMessages: ChatMessage[];
  threadId: string;
  depth: number;
  /** Agent ids already on the call stack, used to refuse cycles. */
  callStack: string[];
  config: Config;
  pool: ProviderPool;
  tools: ToolRegistry;
  threads: ThreadStore | null;
  memory: MemoryStore;
  logger: Logger;
  span: Span;
  signal: AbortSignal;
  extraSystemContext?: string;
  /**
   * Sampling parameters from the client request. A manifest that sets a value
   * wins - agents are tuned deliberately - but anything the manifest leaves
   * unset falls through to what the client asked for.
   */
  clientParams?: { temperature?: number; maxTokens?: number; stop?: string[] };
  /** Provided by the dispatcher when this run may hand off. */
  handoff?: (req: HandoffRequest) => Promise<ToolResult>;
}

export interface AgentRunSummary {
  agentId: string;
  text: string;
  usage: Usage;
  finishReason: string;
  toolTurns: number;
  hitTurnLimit: boolean;
}

const TURN_LIMIT_NOTE =
  "\n\n_(Stopped after reaching this agent's tool-turn limit. The answer above may be incomplete.)_";

/** Merges streamed tool-call deltas into whole calls, keyed by their index. */
class ToolCallAccumulator {
  private readonly byIndex = new Map<number, ToolCall>();

  add(delta: { index: number; id?: string; function?: { name?: string; arguments?: string } }): void {
    const existing = this.byIndex.get(delta.index) ?? {
      id: "",
      type: "function" as const,
      function: { name: "", arguments: "" },
      index: delta.index,
    };
    if (delta.id) existing.id = delta.id;
    if (delta.function?.name) existing.function.name += delta.function.name;
    if (delta.function?.arguments) existing.function.arguments += delta.function.arguments;
    this.byIndex.set(delta.index, existing);
  }

  drain(): ToolCall[] {
    const calls = [...this.byIndex.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([, call]) => call)
      .filter((c) => c.function.name);
    // Some servers omit ids entirely; the loop needs one to correlate results.
    for (const call of calls) {
      if (!call.id) call.id = `call_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
    }
    this.byIndex.clear();
    return calls;
  }

  get size(): number {
    return this.byIndex.size;
  }
}

function parseArgs(raw: string): { ok: true; args: Record<string, unknown> } | { ok: false; error: string } {
  const text = raw.trim();
  if (!text) return { ok: true, args: {} };
  try {
    const parsed = JSON.parse(text);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return { ok: true, args: parsed as Record<string, unknown> };
    }
    return { ok: false, error: `arguments must be a JSON object, got ${typeof parsed}` };
  } catch (err) {
    return { ok: false, error: `arguments were not valid JSON: ${(err as Error).message}` };
  }
}

function preview(text: string, max = 240): string {
  const single = text.replace(/\s+/g, " ").trim();
  return single.length > max ? `${single.slice(0, max)}...` : single;
}

/**
 * Runs one agent to completion, yielding events as they happen.
 * The final summary is delivered through `onSummary` because an async generator
 * cannot both stream events and return a value the caller can await.
 */
export async function* runAgent(
  opts: AgentRunOptions,
  onSummary?: (summary: AgentRunSummary) => void,
): AsyncIterable<DispatchEvent> {
  const { agent, config } = opts;
  const agentId = agent.manifest.id;
  const agentSpan = opts.span.child("agent", agentId, {
    depth: opts.depth,
    role: agent.manifest.role,
    call_stack: opts.callStack,
  });

  // The agent's own timeout composes with, and cannot exceed, the caller's budget.
  const agentTimeout = AbortSignal.timeout(agent.manifest.timeoutMs);
  const signal = AbortSignal.any([opts.signal, agentTimeout]);

  let usage = emptyUsage();
  let finalText = "";
  let finishReason = "stop";
  let toolTurns = 0;
  let hitTurnLimit = false;

  yield { type: "agent_start", agentId, depth: opts.depth };

  try {
    const assembled = await assembleContext({
      agent,
      clientMessages: opts.clientMessages,
      threadId: opts.threadId,
      config,
      pool: opts.pool,
      memory: opts.memory,
      threads: opts.threads,
      logger: opts.logger,
      signal,
      ...(opts.extraSystemContext ? { extraSystemContext: opts.extraSystemContext } : {}),
    });
    agentSpan.set({
      estimated_tokens: assembled.estimatedTokens,
      budget_tokens: assembled.budgetTokens,
      compaction: assembled.compaction,
      dropped_messages: assembled.droppedMessages,
      injected_facts: assembled.injectedFacts,
    });

    const messages = [...assembled.messages];
    const toolSpecs = opts.tools.specsFor(agent);
    const caps = await opts.pool.capabilitiesFor(agent.manifest.role);
    // An agent whose tools the backend cannot accept runs without them rather
    // than pretending through prompt scaffolding.
    const offeredTools = caps.toolCalls ? toolSpecs : [];
    agentSpan.set({ tools_offered: offeredTools.map((t) => t.name) });

    const temperature = agent.manifest.temperature ?? opts.clientParams?.temperature;
    const maxTokens = agent.manifest.maxTokens ?? opts.clientParams?.maxTokens;
    const stop = opts.clientParams?.stop;

    for (let turn = 0; turn <= agent.manifest.maxToolTurns; turn++) {
      const accumulator = new ToolCallAccumulator();
      let turnText = "";
      let turnFinish: string | null = null;

      const callSpan = agentSpan.child("model_call", `${agent.manifest.role}:${agentId}`, {
        turn,
        role: agent.manifest.role,
        message_count: messages.length,
        tools: offeredTools.length,
      });
      const startedAt = Date.now();

      try {
        const stream = opts.pool.stream(agent.manifest.role, {
          messages,
          ...(offeredTools.length ? { tools: offeredTools } : {}),
          ...(temperature !== undefined ? { temperature } : {}),
          ...(maxTokens !== undefined ? { maxTokens } : {}),
          ...(stop?.length ? { stop } : {}),
          signal,
        });
        for await (const chunk of stream) {
          if (chunk.content) {
            turnText += chunk.content;
            yield { type: "content", delta: chunk.content };
          }
          if (chunk.toolCallDelta) accumulator.add(chunk.toolCallDelta);
          if (chunk.finishReason) turnFinish = chunk.finishReason;
          if (chunk.usage) usage = addUsage(usage, chunk.usage);
        }
        callSpan.end({
          latency_ms: Date.now() - startedAt,
          finish_reason: turnFinish ?? "stop",
          content_chars: turnText.length,
          tool_calls: accumulator.size,
          prompt_tokens: usage.promptTokens,
          completion_tokens: usage.completionTokens,
        });
      } catch (err) {
        callSpan.fail(err, { latency_ms: Date.now() - startedAt });
        throw err;
      }

      finalText += turnText;
      const toolCalls = accumulator.drain();

      if (!toolCalls.length) {
        finishReason = turnFinish ?? "stop";
        break;
      }

      if (turn === agent.manifest.maxToolTurns) {
        hitTurnLimit = true;
        finishReason = "length";
        break;
      }

      toolTurns++;
      messages.push({ role: "assistant", content: turnText || null, tool_calls: toolCalls });

      // Tool calls in one turn are independent as far as the protocol is
      // concerned, so they run concurrently and results are appended in the
      // order the model asked for them.
      const results = await Promise.all(
        toolCalls.map(async (call) => {
          const parsed = parseArgs(call.function.arguments);
          const toolSpan = agentSpan.child("tool_call", call.function.name, {
            call_id: call.id,
            args: call.function.arguments,
          });
          const toolStarted = Date.now();
          if (!parsed.ok) {
            toolSpan.fail(new Error(parsed.error), { duration_ms: Date.now() - toolStarted });
            return { call, result: { ok: false, text: parsed.error }, args: {} as Record<string, unknown> };
          }
          const result = await opts.tools.call(call.function.name, parsed.args, {
            agent,
            threadId: opts.threadId,
            span: agentSpan,
            signal,
            memory: opts.memory,
            maxFactChars: config.memory.max_fact_chars,
            ...(opts.handoff ? { handoff: opts.handoff } : {}),
          });
          toolSpan.end({
            duration_ms: Date.now() - toolStarted,
            ok: result.ok,
            result_size: result.text.length,
            result_preview: preview(result.text, 400),
          });
          return { call, result, args: parsed.args };
        }),
      );

      for (const { call, result, args } of results) {
        yield { type: "tool_call", name: call.function.name, args, callId: call.id };
        yield {
          type: "tool_result",
          callId: call.id,
          ok: result.ok,
          preview: preview(result.text),
        };
        messages.push({
          role: "tool",
          tool_call_id: call.id,
          name: call.function.name,
          content: result.text || (result.ok ? "(empty result)" : "(tool failed with no detail)"),
        });
      }
    }

    if (hitTurnLimit) {
      finalText += TURN_LIMIT_NOTE;
      yield { type: "content", delta: TURN_LIMIT_NOTE };
      opts.logger.warn({ agent: agentId, turns: toolTurns }, "agent hit its tool-turn limit");
    }

    agentSpan.end({
      finish_reason: finishReason,
      tool_turns: toolTurns,
      hit_turn_limit: hitTurnLimit,
      prompt_tokens: usage.promptTokens,
      completion_tokens: usage.completionTokens,
      output_chars: finalText.length,
    });
    yield { type: "agent_end", agentId, usage };
    onSummary?.({ agentId, text: finalText, usage, finishReason, toolTurns, hitTurnLimit });
  } catch (err) {
    agentSpan.fail(err, { tool_turns: toolTurns });
    const message =
      err instanceof RoleUnavailableError
        ? err.message
        : `agent "${agentId}" failed: ${(err as Error).message}`;
    onSummary?.({
      agentId,
      text: finalText,
      usage,
      finishReason: "error",
      toolTurns,
      hitTurnLimit,
    });
    throw new AgentRunError(message, err, finalText);
  }
}

export class AgentRunError extends Error {
  constructor(
    message: string,
    cause: unknown,
    readonly partialText: string,
  ) {
    super(message, { cause });
    this.name = "AgentRunError";
  }
}
