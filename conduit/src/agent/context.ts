import type { Config } from "../config.js";
import type { Logger } from "../observability/log.js";
import type { ProviderPool } from "../providers/pool.js";
import type { ChatMessage } from "../providers/types.js";
import type { LoadedAgent } from "../registry/schema.js";
import type { MemoryStore } from "../store/memory.js";
import type { ThreadStore } from "../store/threads.js";

/**
 * Message assembly, memory injection, and context-window management.
 *
 * Order is: system prompt -> memory injection -> thread history -> current
 * message. When the result exceeds the budget, the oldest half is summarized by
 * the `fast` role and replaced with a single system message; when `fast` is
 * unreachable, it is truncated oldest-first instead.
 */

/**
 * Character-per-token heuristic. A real tokenizer would have to match whichever
 * backend is answering, which is exactly the coupling this system refuses, so
 * the budget is deliberately approximate and deliberately conservative.
 */
const CHARS_PER_TOKEN = 3.6;

export function estimateTokens(text: string | null | undefined): number {
  if (!text) return 0;
  return Math.ceil(text.length / CHARS_PER_TOKEN);
}

export function estimateMessageTokens(message: ChatMessage): number {
  let total = 4; // role and framing overhead
  total += estimateTokens(message.content);
  for (const call of message.tool_calls ?? []) {
    total += estimateTokens(call.function.name) + estimateTokens(call.function.arguments) + 8;
  }
  return total;
}

export function estimateConversationTokens(messages: ChatMessage[]): number {
  return messages.reduce((sum, m) => sum + estimateMessageTokens(m), 0);
}

export interface AssembleOptions {
  agent: LoadedAgent;
  /** Client-provided messages, oldest first. */
  clientMessages: ChatMessage[];
  threadId: string | null;
  config: Config;
  pool: ProviderPool;
  memory: MemoryStore | null;
  threads: ThreadStore | null;
  logger: Logger;
  signal?: AbortSignal;
  /** Extra system context supplied by a handoff caller. */
  extraSystemContext?: string;
}

export interface AssembledContext {
  messages: ChatMessage[];
  estimatedTokens: number;
  budgetTokens: number;
  injectedFacts: number;
  /** How the context was brought under budget, if it had to be. */
  compaction: "none" | "summarized" | "truncated";
  droppedMessages: number;
}

/** The token budget for one agent's assembled context. */
export function contextBudget(config: Config, pool: ProviderPool, role: string): number {
  if (config.agent.context_budget_tokens) return config.agent.context_budget_tokens;
  const contextLength = pool.contextLengthFor(role);
  return Math.max(1024, Math.floor(contextLength * config.agent.context_budget_ratio));
}

function latestUserText(messages: ChatMessage[]): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]!;
    if (m.role === "user" && m.content) return m.content;
  }
  return "";
}

/**
 * Deliberately crude retrieval: the top-k FTS matches for the current message,
 * injected as one system message. This is not a retrieval pipeline and must not
 * grow into one.
 */
export function buildMemoryInjection(opts: {
  agent: LoadedAgent;
  memory: MemoryStore | null;
  query: string;
  k: number;
}): { message: ChatMessage | null; count: number } {
  const scope = opts.agent.manifest.memory.scope;
  if (!opts.memory || scope === "none" || opts.k <= 0 || !opts.query.trim()) {
    return { message: null, count: 0 };
  }
  const hits = opts.memory.search({
    query: opts.query,
    scope,
    agentId: opts.agent.manifest.id,
    limit: opts.k,
  });
  if (!hits.length) return { message: null, count: 0 };
  const body = hits.map((h) => `- ${h.fact}`).join("\n");
  return {
    message: {
      role: "system",
      content:
        `Possibly relevant facts recorded earlier. Use them only if they apply; ` +
        `they were retrieved by keyword and may be irrelevant.\n${body}`,
    },
    count: hits.length,
  };
}

/** Splits leading system messages from the conversation proper. */
function partition(messages: ChatMessage[]): {
  clientSystem: ChatMessage[];
  conversation: ChatMessage[];
} {
  const clientSystem: ChatMessage[] = [];
  const conversation: ChatMessage[] = [];
  for (const m of messages) {
    if (m.role === "system") clientSystem.push(m);
    else conversation.push(m);
  }
  return { clientSystem, conversation };
}

/**
 * A tool result cannot survive without the assistant message that requested it,
 * so compaction may only cut at a boundary where no orphaned tool message is
 * left behind.
 */
function safeCutPoint(conversation: ChatMessage[], desired: number): number {
  let cut = Math.max(0, Math.min(desired, conversation.length));
  while (cut < conversation.length && conversation[cut]!.role === "tool") cut++;
  return cut;
}

async function summarize(opts: {
  messages: ChatMessage[];
  pool: ProviderPool;
  logger: Logger;
  signal?: AbortSignal;
}): Promise<string | null> {
  const transcript = opts.messages
    .map((m) => {
      const calls = m.tool_calls?.length
        ? ` [called ${m.tool_calls.map((c) => c.function.name).join(", ")}]`
        : "";
      return `${m.role}${calls}: ${(m.content ?? "").slice(0, 1200)}`;
    })
    .join("\n");
  try {
    const result = await opts.pool.complete("fast", {
      messages: [
        {
          role: "system",
          content:
            "Summarize the conversation excerpt for an assistant that must continue it. " +
            "Keep decisions, constraints, names, file paths, and unresolved questions. " +
            "Drop pleasantries. Write compact prose under 250 words.",
        },
        { role: "user", content: transcript },
      ],
      temperature: 0,
      maxTokens: 400,
      ...(opts.signal ? { signal: opts.signal } : {}),
    });
    const text = result.content?.trim();
    return text ? text : null;
  } catch (err) {
    opts.logger.warn({ err: (err as Error).message }, "summarization failed; truncating instead");
    return null;
  }
}

export async function assembleContext(opts: AssembleOptions): Promise<AssembledContext> {
  const { agent, config } = opts;
  const budget = contextBudget(config, opts.pool, agent.manifest.role);
  const { clientSystem, conversation } = partition(opts.clientMessages);

  const head: ChatMessage[] = [{ role: "system", content: agent.systemPrompt }];
  if (opts.extraSystemContext?.trim()) {
    head.push({
      role: "system",
      content: `Context from the agent that delegated this task:\n${opts.extraSystemContext.trim()}`,
    });
  }
  for (const m of clientSystem) {
    if (m.content?.trim()) {
      head.push({ role: "system", content: `Client-supplied context:\n${m.content.trim()}` });
    }
  }

  const injection = buildMemoryInjection({
    agent,
    memory: opts.memory,
    query: latestUserText(conversation),
    k: config.memory.auto_inject_k,
  });
  if (injection.message) head.push(injection.message);

  const headTokens = estimateConversationTokens(head);
  let body = conversation;
  let compaction: AssembledContext["compaction"] = "none";
  let dropped = 0;

  if (headTokens + estimateConversationTokens(body) > budget && body.length > 2) {
    // Summarize the oldest half, keeping the most recent turns verbatim.
    const cut = safeCutPoint(body, Math.floor(body.length / 2));
    const older = body.slice(0, cut);
    const newer = body.slice(cut);

    if (older.length) {
      const upToSeq = older.length;
      const cached = opts.threadId ? opts.threads?.getSummary(opts.threadId, upToSeq) ?? null : null;
      const summary =
        cached ??
        (await summarize({
          messages: older,
          pool: opts.pool,
          logger: opts.logger,
          ...(opts.signal ? { signal: opts.signal } : {}),
        }));

      if (summary) {
        if (!cached && opts.threadId) opts.threads?.putSummary(opts.threadId, upToSeq, summary);
        head.push({
          role: "system",
          content: `Summary of the earlier part of this conversation:\n${summary}`,
        });
        body = newer;
        dropped = older.length;
        compaction = "summarized";
      } else {
        body = newer;
        dropped = older.length;
        compaction = "truncated";
      }
    }
  }

  // Whatever compaction produced, the result still has to fit. Drop oldest-first
  // until it does, never orphaning a tool message.
  let messages = [...head, ...body];
  let total = estimateConversationTokens(messages);
  while (total > budget && body.length > 1) {
    const cut = safeCutPoint(body, 1);
    dropped += cut;
    body = body.slice(cut);
    if (compaction === "none") compaction = "truncated";
    messages = [...head, ...body];
    total = estimateConversationTokens(messages);
  }

  return {
    messages,
    estimatedTokens: total,
    budgetTokens: budget,
    injectedFacts: injection.count,
    compaction,
    droppedMessages: dropped,
  };
}
