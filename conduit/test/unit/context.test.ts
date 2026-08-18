import { describe, expect, it } from "vitest";
import {
  assembleContext,
  buildMemoryInjection,
  contextBudget,
  estimateConversationTokens,
} from "../../src/agent/context.js";
import { parseConfig } from "../../src/config.js";
import { createLogger } from "../../src/observability/log.js";
import type { ProviderPool } from "../../src/providers/pool.js";
import type { ChatMessage } from "../../src/providers/types.js";
import { AgentManifestSchema, type LoadedAgent } from "../../src/registry/schema.js";
import type { Fact, MemoryStore } from "../../src/store/memory.js";

const logger = createLogger({ level: "silent", pretty: false });

const { config } = parseConfig(
  {
    roles: {
      default: { endpoints: [{ url: "http://127.0.0.1:1", model: "m" }] },
      fast: { endpoints: [{ url: "http://127.0.0.1:1", model: "m" }] },
    },
  },
  "/tmp",
);

function loadedAgent(overrides: Record<string, unknown> = {}): LoadedAgent {
  const manifest = AgentManifestSchema.parse({
    id: "general",
    name: "General",
    description: "The fallback agent for anything without a specialist.",
    systemPrompt: "SYSTEM PROMPT",
    ...overrides,
  });
  return {
    manifest,
    systemPrompt: manifest.systemPrompt,
    file: "general.yaml",
    patterns: [],
    available: true,
    unavailableReason: null,
  };
}

/** A pool stub: context length is all `assembleContext` asks of it. */
function poolWithContext(contextLength: number, summary?: string | null): ProviderPool {
  return {
    contextLengthFor: () => contextLength,
    complete: async () =>
      summary === null
        ? Promise.reject(new Error("fast role unreachable"))
        : { content: summary ?? "SUMMARY", toolCalls: [], finishReason: "stop", usage: { promptTokens: 0, completionTokens: 0 } },
  } as unknown as ProviderPool;
}

function memoryWith(facts: Fact[]): MemoryStore {
  return {
    search: () => facts,
    write: () => facts[0]!,
  } as unknown as MemoryStore;
}

function conversation(turns: number, chars = 400): ChatMessage[] {
  return Array.from({ length: turns }, (_, i) => ({
    role: i % 2 === 0 ? ("user" as const) : ("assistant" as const),
    content: `turn ${i} ${"x".repeat(chars)}`,
  }));
}

describe("token budget", () => {
  it("derives the budget from the endpoint's context length", () => {
    expect(contextBudget(config, poolWithContext(10_000), "default")).toBe(7000);
  });

  it("uses an explicit budget when configured", () => {
    const explicit = { ...config, agent: { ...config.agent, context_budget_tokens: 1234 } };
    expect(contextBudget(explicit, poolWithContext(10_000), "default")).toBe(1234);
  });

  it("never returns a uselessly small budget", () => {
    expect(contextBudget(config, poolWithContext(100), "default")).toBe(1024);
  });
});

describe("memory injection", () => {
  const facts: Fact[] = [
    { id: "1", fact: "Collin prefers TypeScript.", tags: [], scope: "shared", agent_id: null, created_at: 0 },
  ];

  it("injects matching facts as a system message", () => {
    const { message, count } = buildMemoryInjection({
      agent: loadedAgent(),
      memory: memoryWith(facts),
      query: "typescript",
      k: 3,
    });
    expect(count).toBe(1);
    expect(message!.role).toBe("system");
    expect(message!.content).toContain("Collin prefers TypeScript.");
  });

  it("injects nothing for an agent with memory scope none", () => {
    const { message } = buildMemoryInjection({
      agent: loadedAgent({ memory: { scope: "none" } }),
      memory: memoryWith(facts),
      query: "typescript",
      k: 3,
    });
    expect(message).toBeNull();
  });

  it("injects nothing when k is zero", () => {
    expect(
      buildMemoryInjection({ agent: loadedAgent(), memory: memoryWith(facts), query: "x", k: 0 })
        .message,
    ).toBeNull();
  });
});

describe("context assembly", () => {
  const baseOpts = {
    agent: loadedAgent(),
    threadId: "t1",
    config,
    memory: null,
    threads: null,
    logger,
  };

  it("puts the agent's system prompt first", async () => {
    const result = await assembleContext({
      ...baseOpts,
      clientMessages: [{ role: "user", content: "hello" }],
      pool: poolWithContext(8192),
    });
    expect(result.messages[0]).toEqual({ role: "system", content: "SYSTEM PROMPT" });
    expect(result.compaction).toBe("none");
  });

  it("keeps a client-supplied system message as labelled context", async () => {
    const result = await assembleContext({
      ...baseOpts,
      clientMessages: [
        { role: "system", content: "be terse" },
        { role: "user", content: "hello" },
      ],
      pool: poolWithContext(8192),
    });
    expect(result.messages[1]!.content).toContain("Client-supplied context");
    expect(result.messages[1]!.content).toContain("be terse");
  });

  it("adds handoff context when a caller supplied it", async () => {
    const result = await assembleContext({
      ...baseOpts,
      clientMessages: [{ role: "user", content: "do the thing" }],
      pool: poolWithContext(8192),
      extraSystemContext: "the user is on a Mac",
    });
    expect(result.messages[1]!.content).toContain("the user is on a Mac");
  });

  it("summarizes the oldest half when the budget is exceeded", async () => {
    const result = await assembleContext({
      ...baseOpts,
      clientMessages: conversation(20, 600),
      pool: poolWithContext(2000),
    });
    expect(result.compaction).toBe("summarized");
    expect(result.droppedMessages).toBeGreaterThan(0);
    expect(result.messages.some((m) => m.content?.includes("SUMMARY"))).toBe(true);
    expect(result.estimatedTokens).toBeLessThanOrEqual(result.budgetTokens);
  });

  it("truncates oldest-first when the fast role is unreachable", async () => {
    const result = await assembleContext({
      ...baseOpts,
      clientMessages: conversation(20, 600),
      pool: poolWithContext(2000, null),
    });
    expect(result.compaction).toBe("truncated");
    expect(result.messages.some((m) => m.content?.includes("SUMMARY"))).toBe(false);
    expect(result.estimatedTokens).toBeLessThanOrEqual(result.budgetTokens);
  });

  it("keeps the most recent turn after compaction", async () => {
    const messages = conversation(20, 600);
    const result = await assembleContext({
      ...baseOpts,
      clientMessages: messages,
      pool: poolWithContext(2000),
    });
    expect(result.messages.at(-1)!.content).toBe(messages.at(-1)!.content);
  });

  it("never leaves a tool result without the assistant turn that asked for it", async () => {
    const messages: ChatMessage[] = [
      ...conversation(8, 500),
      {
        role: "assistant",
        content: null,
        tool_calls: [{ id: "c1", type: "function", function: { name: "t", arguments: "{}" } }],
      },
      { role: "tool", tool_call_id: "c1", name: "t", content: "y".repeat(500) },
      { role: "assistant", content: "done" },
    ];
    const result = await assembleContext({
      ...baseOpts,
      clientMessages: messages,
      pool: poolWithContext(1600),
    });
    const kept = result.messages.filter((m) => m.role !== "system");
    for (const [i, m] of kept.entries()) {
      if (m.role !== "tool") continue;
      expect(kept[i - 1]?.tool_calls?.length ?? 0).toBeGreaterThan(0);
    }
  });

  it("estimates tokens for tool calls, not just content", () => {
    const plain: ChatMessage[] = [{ role: "assistant", content: "hi" }];
    const withCall: ChatMessage[] = [
      {
        role: "assistant",
        content: "hi",
        tool_calls: [
          { id: "c", type: "function", function: { name: "search", arguments: '{"q":"something"}' } },
        ],
      },
    ];
    expect(estimateConversationTokens(withCall)).toBeGreaterThan(estimateConversationTokens(plain));
  });
});
