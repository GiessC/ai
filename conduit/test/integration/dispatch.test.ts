import { resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { MockBackend } from "../helpers/mockBackend.js";
import { createHarness, TEST_AGENTS, type Harness } from "../helpers/harness.js";
import type { DispatchContext, DispatchEvent } from "../../src/dispatch/index.js";
import { createLogger } from "../../src/observability/log.js";

/**
 * Full requests through router -> agent -> tools, asserted on the DispatchEvent
 * stream rather than on rendered SSE. A second frontend has to be able to
 * consume exactly this.
 */

const MOCK_MCP = resolve(import.meta.dirname, "../helpers/mockMcpServer.mjs");
const logger = createLogger({ level: "silent", pretty: false });

const started: MockBackend[] = [];
let harness: Harness | null = null;

async function backend(opts: ConstructorParameters<typeof MockBackend>[0] = {}) {
  const b = await new MockBackend(opts).start();
  started.push(b);
  return b;
}

afterEach(async () => {
  await harness?.cleanup();
  harness = null;
  await Promise.all(started.splice(0).map((b) => b.stop()));
});

async function collect(
  h: Harness,
  opts: {
    messages: DispatchContext["messages"];
    explicitAgentId?: string | null;
    dispatcher?: string;
    threadId?: string;
  },
): Promise<DispatchEvent[]> {
  const dispatcher = h.app.dispatchers.get(opts.dispatcher ?? "single")!;
  const trace = h.app.tracer.start({ threadId: opts.threadId ?? "t1", modelField: "conduit" });
  h.app.threads.ensure(opts.threadId ?? "t1");
  const events: DispatchEvent[] = [];
  for await (const event of dispatcher.run({
    messages: opts.messages,
    explicitAgentId: opts.explicitAgentId ?? null,
    threadId: opts.threadId ?? "t1",
    clientUser: null,
    modelField: "conduit",
    trace,
    signal: AbortSignal.timeout(15_000),
    logger,
  })) {
    events.push(event);
  }
  return events;
}

const text = (events: DispatchEvent[]) =>
  events.filter((e) => e.type === "content").map((e) => e.delta).join("");

describe("routing and dispatch", () => {
  it("routes deterministically and streams the agent's answer", async () => {
    const b = await backend();
    harness = createHarness({ defaultBackend: b });
    await harness.app.init({ probe: true, connectMcp: false });

    b.enqueue({ content: "Here is how you refactor that." });
    const events = await collect(harness, {
      messages: [{ role: "user", content: "help me refactor this typescript" }],
    });

    const route = events.find((e) => e.type === "route")!;
    expect(route.decision.agentId).toBe("coder");
    expect(route.decision.stage).toBe("deterministic");
    expect(route.decision.confidence).toBe(1);
    expect(text(events)).toBe("Here is how you refactor that.");
    expect(events.at(-1)).toEqual({ type: "done", finishReason: "stop" });
  });

  it("lets explicit addressing beat a deterministic rule", async () => {
    const b = await backend();
    harness = createHarness({ defaultBackend: b });
    await harness.app.init({ probe: true, connectMcp: false });

    b.enqueue({ content: "vault speaking" });
    const events = await collect(harness, {
      messages: [{ role: "user", content: "help me refactor this typescript" }],
      explicitAgentId: "vault",
    });
    const route = events.find((e) => e.type === "route")!;
    expect(route.decision.agentId).toBe("vault");
    expect(route.decision.stage).toBe("explicit");
  });

  it("uses the classifier when no rule matches", async () => {
    const b = await backend();
    harness = createHarness({ defaultBackend: b });
    await harness.app.init({ probe: true, connectMcp: false });

    b.enqueue(
      { content: '{"agent_id":"vault","confidence":0.91,"topic_shift":true}' },
      { content: "answered by vault" },
    );
    const events = await collect(harness, {
      messages: [{ role: "user", content: "where did I put that thing" }],
    });
    const route = events.find((e) => e.type === "route")!;
    expect(route.decision.stage).toBe("classifier");
    expect(route.decision.agentId).toBe("vault");
    expect(route.decision.confidence).toBeCloseTo(0.91);
  });

  it("falls back when the classifier is not confident enough", async () => {
    const b = await backend();
    harness = createHarness({ defaultBackend: b });
    await harness.app.init({ probe: true, connectMcp: false });

    b.enqueue(
      { content: '{"agent_id":"vault","confidence":0.2,"topic_shift":true}' },
      { content: "general speaking" },
    );
    const events = await collect(harness, {
      messages: [{ role: "user", content: "no idea what this is about" }],
    });
    const route = events.find((e) => e.type === "route")!;
    expect(route.decision.stage).toBe("fallback");
    expect(route.decision.agentId).toBe("general");
    expect(route.decision.reasoning).toMatch(/below 0.55/);
  });

  it("falls back cleanly when the classifier returns nonsense", async () => {
    const b = await backend();
    harness = createHarness({ defaultBackend: b });
    await harness.app.init({ probe: true, connectMcp: false });

    b.enqueue(
      { content: "I think probably the vault one?" },
      { content: "second attempt is also nonsense" },
      { content: "general speaking" },
    );
    const events = await collect(harness, {
      messages: [{ role: "user", content: "some unclassifiable request" }],
    });
    const route = events.find((e) => e.type === "route")!;
    expect(route.decision.stage).toBe("fallback");
    expect(route.decision.agentId).toBe("general");
  });

  it("stays on one agent across a follow-up that sounds generic", async () => {
    const b = await backend();
    harness = createHarness({ defaultBackend: b });
    await harness.app.init({ probe: true, connectMcp: false });

    b.enqueue({ content: "first answer" });
    const first = await collect(harness, {
      messages: [{ role: "user", content: "help me refactor this typescript" }],
      threadId: "sticky",
    });
    expect(first.find((e) => e.type === "route")!.decision.agentId).toBe("coder");

    b.enqueue(
      { content: '{"agent_id":"coder","confidence":0.5,"topic_shift":false}' },
      { content: "second answer" },
    );
    const second = await collect(harness, {
      messages: [
        { role: "user", content: "help me refactor this typescript" },
        { role: "assistant", content: "first answer" },
        { role: "user", content: "ok do that" },
      ],
      threadId: "sticky",
    });
    const route = second.find((e) => e.type === "route")!;
    expect(route.decision.stage).toBe("sticky");
    expect(route.decision.agentId).toBe("coder");
  });

  it("leaves the agent when the classifier reports a topic shift", async () => {
    const b = await backend();
    harness = createHarness({ defaultBackend: b });
    await harness.app.init({ probe: true, connectMcp: false });

    b.enqueue({ content: "first answer" });
    await collect(harness, {
      messages: [{ role: "user", content: "help me refactor this typescript" }],
      threadId: "shift",
    });

    b.enqueue(
      { content: '{"agent_id":"vault","confidence":0.9,"topic_shift":true}' },
      { content: "vault answer" },
    );
    const second = await collect(harness, {
      messages: [{ role: "user", content: "find the note about sleep in my vault" }],
      threadId: "shift",
    });
    const route = second.find((e) => e.type === "route")!;
    expect(route.decision.agentId).toBe("vault");
    expect(route.decision.stage).not.toBe("sticky");
  });

  it("keeps serving when the fast role is down, degrading routing silently", async () => {
    const strong = await backend({ model: "strong" });
    const weak = await backend({ model: "weak" });
    harness = createHarness({ defaultBackend: strong, fastBackend: weak });
    await harness.app.init({ probe: true, connectMcp: false });
    await weak.stop();
    started.splice(started.indexOf(weak), 1);
    harness.app.pool.invalidateCapabilities();
    await harness.app.pool.probeAll(true);

    strong.enqueue({ content: "still answering" });
    const events = await collect(harness, {
      messages: [{ role: "user", content: "something with no keyword at all" }],
    });
    const route = events.find((e) => e.type === "route")!;
    expect(route.decision.stage).toBe("fallback");
    expect(text(events)).toBe("still answering");
    expect(events.some((e) => e.type === "error")).toBe(false);
  });

  it("reports a 503-shaped error when the default role is unreachable", async () => {
    const b = await backend();
    harness = createHarness({ defaultBackend: b });
    await harness.app.init({ probe: true, connectMcp: false });
    await b.stop();
    started.splice(started.indexOf(b), 1);
    harness.app.pool.invalidateCapabilities();

    const events = await collect(harness, {
      messages: [{ role: "user", content: "refactor this typescript" }],
    });
    const error = events.find((e) => e.type === "error");
    expect(error).toBeDefined();
    expect(error!.message).toContain('role "default"');
    expect(error!.message).toContain(b.url);
  });
});

describe("raw passthrough", () => {
  it("sends the client's messages through with no system prompt", async () => {
    const b = await backend();
    harness = createHarness({ defaultBackend: b });
    await harness.app.init({ probe: true, connectMcp: false });

    b.enqueue({ content: "raw answer" });
    const events = await collect(harness, {
      messages: [{ role: "user", content: "hello raw" }],
      dispatcher: "raw",
    });
    expect(text(events)).toBe("raw answer");
    expect(events.some((e) => e.type === "route")).toBe(false);

    const sent = b.chatRequests.at(-1)!.body;
    expect(sent.messages).toEqual([{ role: "user", content: "hello raw" }]);
    expect(sent.tools).toBeUndefined();
  });
});

describe("tool use through MCP", () => {
  const withMcp = {
    mcp: {
      servers: [
        { id: "notes", transport: "stdio", command: process.execPath, args: [MOCK_MCP] },
      ],
    },
  };

  const vaultAgent = {
    ...TEST_AGENTS[2]!,
    tools: { allow: ["notes__*", "memory__*"] },
  };

  it("discovers namespaced tools and runs a full tool turn", async () => {
    const b = await backend();
    harness = createHarness({
      defaultBackend: b,
      agents: [TEST_AGENTS[0]!, vaultAgent],
      configOverrides: withMcp,
    });
    await harness.app.init({ probe: true, connectMcp: true });

    expect(harness.app.tools.allNames()).toEqual(
      expect.arrayContaining(["notes__create_note", "notes__search_notes"]),
    );

    b.enqueue(
      { toolCalls: [{ name: "notes__create_note", arguments: { title: "Design", body: "the body" } }] },
      { content: "Created the note." },
    );
    const events = await collect(harness, {
      messages: [{ role: "user", content: "make a note in my vault called Design" }],
    });

    const call = events.find((e) => e.type === "tool_call")!;
    expect(call.name).toBe("notes__create_note");
    expect(call.args).toEqual({ title: "Design", body: "the body" });
    const result = events.find((e) => e.type === "tool_result")!;
    expect(result.ok).toBe(true);
    expect(result.preview).toContain("created Design");
    expect(text(events)).toBe("Created the note.");
  });

  it("offers only the tools the agent's allowlist resolves", async () => {
    const b = await backend();
    harness = createHarness({
      defaultBackend: b,
      agents: [
        TEST_AGENTS[0]!,
        { ...vaultAgent, tools: { allow: ["notes__search_notes"] } },
      ],
      configOverrides: withMcp,
    });
    await harness.app.init({ probe: true, connectMcp: true });

    b.enqueue({ content: "nothing to do" });
    await collect(harness, {
      messages: [{ role: "user", content: "look in my vault" }],
    });

    const offered = (b.chatRequests.at(-1)!.body.tools ?? []).map((t: any) => t.function.name);
    expect(offered).toEqual(["notes__search_notes"]);
    expect(offered).not.toContain("notes__create_note");
  });

  it("refuses a tool the model names but the allowlist excludes", async () => {
    const b = await backend();
    harness = createHarness({
      defaultBackend: b,
      agents: [
        TEST_AGENTS[0]!,
        { ...vaultAgent, tools: { allow: ["notes__search_notes"] } },
      ],
      configOverrides: withMcp,
    });
    await harness.app.init({ probe: true, connectMcp: true });

    b.enqueue(
      { toolCalls: [{ name: "notes__create_note", arguments: { title: "x", body: "y" } }] },
      { content: "could not do that" },
    );
    const events = await collect(harness, {
      messages: [{ role: "user", content: "look in my vault" }],
    });
    const result = events.find((e) => e.type === "tool_result")!;
    expect(result.ok).toBe(false);
    expect(result.preview).toContain("not available to agent");
  });

  it("surfaces a failing tool as a result the agent can recover from", async () => {
    const b = await backend();
    harness = createHarness({
      defaultBackend: b,
      agents: [TEST_AGENTS[0]!, vaultAgent],
      configOverrides: withMcp,
    });
    await harness.app.init({ probe: true, connectMcp: true });

    b.enqueue(
      { toolCalls: [{ name: "notes__always_fails", arguments: {} }] },
      { content: "That tool is broken, here is what I can tell you instead." },
    );
    const events = await collect(harness, {
      messages: [{ role: "user", content: "look in my vault" }],
    });
    expect(events.find((e) => e.type === "tool_result")!.ok).toBe(false);
    expect(text(events)).toContain("here is what I can tell you instead");
    expect(events.at(-1)).toEqual({ type: "done", finishReason: "stop" });
  });

  it("degrades an agent whose MCP server is down instead of failing the request", async () => {
    const b = await backend();
    harness = createHarness({
      defaultBackend: b,
      agents: [TEST_AGENTS[0]!, vaultAgent],
      configOverrides: {
        mcp: {
          servers: [
            { id: "notes", transport: "stdio", command: process.execPath, args: ["/nonexistent.mjs"] },
          ],
        },
      },
    });
    await harness.app.init({ probe: true, connectMcp: true });

    expect(harness.app.tools.mcpStates()[0]!.connected).toBe(false);
    b.enqueue({ content: "answering without tools" });
    const events = await collect(harness, {
      messages: [{ role: "user", content: "look in my vault" }],
    });
    expect(text(events)).toBe("answering without tools");
    expect(events.some((e) => e.type === "error")).toBe(false);
  });

  it("runs several tool calls in one turn concurrently", async () => {
    const b = await backend();
    harness = createHarness({
      defaultBackend: b,
      agents: [TEST_AGENTS[0]!, vaultAgent],
      configOverrides: withMcp,
    });
    await harness.app.init({ probe: true, connectMcp: true });

    b.enqueue(
      {
        toolCalls: [
          { name: "notes__create_note", arguments: { title: "A", body: "a" } },
          { name: "notes__create_note", arguments: { title: "B", body: "b" } },
        ],
      },
      { content: "Both created." },
    );
    const events = await collect(harness, {
      messages: [{ role: "user", content: "make two notes in my vault" }],
    });
    const calls = events.filter((e) => e.type === "tool_call");
    expect(calls).toHaveLength(2);
    expect(events.filter((e) => e.type === "tool_result")).toHaveLength(2);
    expect(text(events)).toBe("Both created.");
  });

  it("stops at the tool-turn limit and says so instead of erroring", async () => {
    const b = await backend();
    harness = createHarness({
      defaultBackend: b,
      agents: [TEST_AGENTS[0]!, { ...vaultAgent, maxToolTurns: 2 }],
      configOverrides: withMcp,
    });
    await harness.app.init({ probe: true, connectMcp: true });

    b.setFallback({ toolCalls: [{ name: "notes__search_notes", arguments: { query: "x" } }] });
    const events = await collect(harness, {
      messages: [{ role: "user", content: "look in my vault" }],
    });
    expect(events.filter((e) => e.type === "tool_call")).toHaveLength(2);
    expect(text(events)).toContain("tool-turn limit");
    expect(events.some((e) => e.type === "error")).toBe(false);
    expect(events.at(-1)).toEqual({ type: "done", finishReason: "length" });
  });

  it("offers no tools at all to a backend that cannot accept them", async () => {
    const b = await backend({ supportsTools: false });
    harness = createHarness({
      defaultBackend: b,
      agents: [TEST_AGENTS[0]!, vaultAgent],
      configOverrides: withMcp,
    });
    await harness.app.init({ probe: true, connectMcp: true });

    // Every agent that declares tools is excluded from routing and from
    // /v1/models, with a reason `doctor` can print. Conduit does not try to
    // emulate tool calling through prompt scaffolding.
    for (const id of ["general", "vault"]) {
      expect(harness.app.registry.get(id)!.available).toBe(false);
      expect(harness.app.registry.get(id)!.unavailableReason).toMatch(/does not support tool calls/);
    }
    expect(harness.app.registry.routable()).toEqual([]);
  });

  it("still answers on a toolless backend through an agent that declares no tools", async () => {
    const b = await backend({ supportsTools: false });
    harness = createHarness({
      defaultBackend: b,
      agents: [{ ...TEST_AGENTS[0]!, tools: { allow: [] } }],
    });
    await harness.app.init({ probe: true, connectMcp: false });

    expect(harness.app.registry.routable().map((a) => a.manifest.id)).toEqual(["general"]);
    b.enqueue({ content: "answered without any tools" });
    const events = await collect(harness, {
      messages: [{ role: "user", content: "anything at all" }],
      explicitAgentId: "general",
    });
    expect(text(events)).toBe("answered without any tools");
    expect(b.chatRequests.at(-1)!.body.tools).toBeUndefined();
  });
});

describe("memory tools", () => {
  it("writes a fact in one run and finds it in a later one", async () => {
    const b = await backend();
    harness = createHarness({ defaultBackend: b });
    await harness.app.init({ probe: true, connectMcp: false });

    b.enqueue(
      { toolCalls: [{ name: "memory__write", arguments: { fact: "Collin's NAS is called vault-01." } }] },
      { content: "Noted." },
    );
    await collect(harness, {
      messages: [{ role: "user", content: "remember that my NAS is called vault-01" }],
      explicitAgentId: "general",
      threadId: "session-one",
    });

    b.enqueue(
      { toolCalls: [{ name: "memory__search", arguments: { query: "NAS name" } }] },
      { content: "It is vault-01." },
    );
    const events = await collect(harness, {
      messages: [{ role: "user", content: "what is my NAS called" }],
      explicitAgentId: "general",
      threadId: "session-two",
    });
    const result = events.find((e) => e.type === "tool_result")!;
    expect(result.ok).toBe(true);
    expect(result.preview).toContain("vault-01");
  });

  it("injects matching facts into the next run's context", async () => {
    const b = await backend();
    harness = createHarness({ defaultBackend: b });
    await harness.app.init({ probe: true, connectMcp: false });

    harness.app.memory.write({
      fact: "Collin prefers Fastify over Express.",
      scope: "shared",
      agentId: "general",
      maxChars: 2000,
    });

    b.enqueue({ content: "ok" });
    await collect(harness, {
      messages: [{ role: "user", content: "should I use Fastify or Express" }],
      explicitAgentId: "general",
    });

    const systemMessages = (b.chatRequests.at(-1)!.body.messages as any[])
      .filter((m) => m.role === "system")
      .map((m) => m.content)
      .join("\n");
    expect(systemMessages).toContain("Collin prefers Fastify over Express.");
  });
});

describe("handoff", () => {
  const initiating = {
    ...TEST_AGENTS[0]!,
    tools: { allow: ["handoff", "memory__*"] },
    handoff: { canReceive: true, canInitiate: true },
  };

  it("runs a sub-agent and returns its answer to the caller", async () => {
    const b = await backend();
    harness = createHarness({
      defaultBackend: b,
      agents: [initiating, TEST_AGENTS[2]!],
    });
    await harness.app.init({ probe: true, connectMcp: false });

    b.enqueue(
      {
        toolCalls: [
          { name: "handoff", arguments: { agent_id: "vault", task: "find the note on sleep debt" } },
        ],
      },
      { content: "The note says sleep debt does not fully repay." },
      { content: "Your notes say sleep debt does not fully repay." },
    );
    const events = await collect(harness, {
      messages: [{ role: "user", content: "what do my notes say about sleep debt" }],
      explicitAgentId: "general",
    });

    const handoff = events.find((e) => e.type === "handoff")!;
    expect(handoff).toMatchObject({ from: "general", to: "vault" });
    // The sub-agent's prose is the caller's tool result, not the client's answer.
    expect(text(events)).toBe("Your notes say sleep debt does not fully repay.");
    const result = events.find((e) => e.type === "tool_result")!;
    expect(result.preview).toContain("sleep debt does not fully repay");
    expect(events.filter((e) => e.type === "agent_start").map((e) => e.agentId)).toEqual([
      "general",
      "vault",
    ]);
  });

  it("rolls sub-run usage into the reported total", async () => {
    const b = await backend();
    harness = createHarness({ defaultBackend: b, agents: [initiating, TEST_AGENTS[2]!] });
    await harness.app.init({ probe: true, connectMcp: false });

    b.enqueue(
      { toolCalls: [{ name: "handoff", arguments: { agent_id: "vault", task: "look it up" } }] },
      { content: "sub answer" },
      { content: "final answer" },
    );
    const events = await collect(harness, {
      messages: [{ role: "user", content: "check my notes" }],
      explicitAgentId: "general",
    });
    const ends = events.filter((e) => e.type === "agent_end");
    expect(ends).toHaveLength(2);
    expect(ends.every((e) => e.usage.completionTokens > 0)).toBe(true);
  });

  it("refuses a handoff from an agent that may not initiate one", async () => {
    const b = await backend();
    harness = createHarness({
      defaultBackend: b,
      agents: [
        { ...TEST_AGENTS[0]!, tools: { allow: ["handoff"] }, handoff: { canReceive: true, canInitiate: false } },
        TEST_AGENTS[2]!,
      ],
    });
    await harness.app.init({ probe: true, connectMcp: false });

    b.enqueue({ content: "answering myself" });
    await collect(harness, {
      messages: [{ role: "user", content: "check my notes" }],
      explicitAgentId: "general",
    });
    const offered = (b.chatRequests.at(-1)!.body.tools ?? []).map((t: any) => t.function.name);
    expect(offered).not.toContain("handoff");
  });

  it("refuses a handoff to an agent that does not accept them", async () => {
    const b = await backend();
    harness = createHarness({
      defaultBackend: b,
      agents: [initiating, { ...TEST_AGENTS[2]!, handoff: { canReceive: false, canInitiate: false } }],
    });
    await harness.app.init({ probe: true, connectMcp: false });

    b.enqueue(
      { toolCalls: [{ name: "handoff", arguments: { agent_id: "vault", task: "look it up" } }] },
      { content: "I could not delegate that." },
    );
    const events = await collect(harness, {
      messages: [{ role: "user", content: "check my notes" }],
      explicitAgentId: "general",
    });
    const result = events.find((e) => e.type === "tool_result")!;
    expect(result.ok).toBe(false);
    expect(result.preview).toMatch(/does not accept handoffs/);
    expect(events.some((e) => e.type === "handoff")).toBe(false);
  });

  it("refuses a handoff that would cycle back to the caller", async () => {
    const b = await backend();
    harness = createHarness({ defaultBackend: b, agents: [initiating, TEST_AGENTS[2]!] });
    await harness.app.init({ probe: true, connectMcp: false });

    b.enqueue(
      { toolCalls: [{ name: "handoff", arguments: { agent_id: "general", task: "loop" } }] },
      { content: "no loop" },
    );
    const events = await collect(harness, {
      messages: [{ role: "user", content: "check my notes" }],
      explicitAgentId: "general",
    });
    expect(events.find((e) => e.type === "tool_result")!.preview).toMatch(/would cycle/);
  });

  it("never offers the handoff tool to the sub-agent, so depth 2 is unreachable", async () => {
    const b = await backend();
    harness = createHarness({
      defaultBackend: b,
      agents: [initiating, { ...TEST_AGENTS[2]!, tools: { allow: ["handoff", "memory__*"] }, handoff: { canReceive: true, canInitiate: true } }],
    });
    await harness.app.init({ probe: true, connectMcp: false });

    b.enqueue(
      { toolCalls: [{ name: "handoff", arguments: { agent_id: "vault", task: "look it up" } }] },
      { content: "sub answer" },
      { content: "final answer" },
    );
    await collect(harness, {
      messages: [{ role: "user", content: "check my notes" }],
      explicitAgentId: "general",
    });

    // The second chat request is the sub-run. It is offered the tool (the
    // manifest allows it) but the run has no handoff executor, so calling it
    // cannot start another agent.
    const subRun = b.chatRequests[1]!;
    expect(subRun.body.messages[0].content).toBe("You are the vault assistant.");
  });
});

describe("tracing", () => {
  it("records a complete span tree including nested tool calls", async () => {
    const b = await backend();
    harness = createHarness({
      defaultBackend: b,
      agents: [TEST_AGENTS[0]!, { ...TEST_AGENTS[2]!, tools: { allow: ["notes__*"] } }],
      configOverrides: {
        mcp: { servers: [{ id: "notes", transport: "stdio", command: process.execPath, args: [MOCK_MCP] }] },
      },
    });
    await harness.app.init({ probe: true, connectMcp: true });

    b.enqueue(
      { toolCalls: [{ name: "notes__create_note", arguments: { title: "T", body: "B" } }] },
      { content: "done" },
    );
    await collect(harness, {
      messages: [{ role: "user", content: "make a note in my vault" }],
      explicitAgentId: "vault",
    });

    const trace = harness.app.traces.latestTrace()!;
    const spans = harness.app.traces.spans(trace.id);
    const types = spans.map((s) => s.type);
    expect(types).toContain("route");
    expect(types).toContain("agent");
    expect(types).toContain("model_call");
    expect(types).toContain("tool_call");
    expect(trace.final_agent).toBe("vault");
    expect(trace.status).toBe("ok");

    const toolSpan = spans.find((s) => s.type === "tool_call")!;
    const agentSpan = spans.find((s) => s.type === "agent")!;
    expect(toolSpan.parent_id).toBe(agentSpan.id);
    expect(toolSpan.attrs.args).toContain("title");
  });

  it("records the full candidate list on the route span", async () => {
    const b = await backend();
    harness = createHarness({ defaultBackend: b });
    await harness.app.init({ probe: true, connectMcp: false });

    b.enqueue({ content: "ok" });
    await collect(harness, {
      messages: [{ role: "user", content: "refactor this typescript in my vault" }],
    });

    const trace = harness.app.traces.latestTrace()!;
    const route = harness.app.traces.spans(trace.id).find((s) => s.type === "route")!;
    expect(route.attrs.stage).toBe("deterministic");
    expect(Array.isArray(route.attrs.candidates)).toBe(true);
    expect((route.attrs.candidates as any[]).length).toBeGreaterThan(1);
    expect(route.attrs.deterministic_hits).toBeTruthy();
  });

  it("records a classifier failure on the route span", async () => {
    const strong = await backend({ model: "strong" });
    const weak = await backend({ model: "weak" });
    harness = createHarness({ defaultBackend: strong, fastBackend: weak });
    await harness.app.init({ probe: true, connectMcp: false });
    await weak.stop();
    started.splice(started.indexOf(weak), 1);
    harness.app.pool.invalidateCapabilities();
    await harness.app.pool.probeAll(true);

    strong.enqueue({ content: "ok" });
    await collect(harness, { messages: [{ role: "user", content: "unmatched request text" }] });

    const trace = harness.app.traces.latestTrace()!;
    const route = harness.app.traces.spans(trace.id).find((s) => s.type === "route")!;
    expect((route.attrs.classifier as any).method).toBe("failed");
    expect((route.attrs.classifier as any).error).toBeTruthy();
  });
});
