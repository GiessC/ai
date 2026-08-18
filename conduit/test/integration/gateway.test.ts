import type { FastifyInstance } from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import { MockBackend } from "../helpers/mockBackend.js";
import { createHarness, TEST_AGENTS, type Harness } from "../helpers/harness.js";
import { createServer } from "../../src/gateway/server.js";
import { parseModelField } from "../../src/gateway/routes.chat.js";

/**
 * The public contract. Everything else depends on this being exactly right, so
 * these tests go through real HTTP rather than calling handlers directly.
 */

const started: MockBackend[] = [];
let harness: Harness | null = null;
let server: FastifyInstance | null = null;
let base = "";

async function backend(opts: ConstructorParameters<typeof MockBackend>[0] = {}) {
  const b = await new MockBackend(opts).start();
  started.push(b);
  return b;
}

async function serve(h: Harness): Promise<string> {
  harness = h;
  await h.app.init({ probe: true, connectMcp: false });
  server = createServer(h.app);
  await server.listen({ host: "127.0.0.1", port: 0 });
  const address = server.addresses()[0]!;
  base = `http://127.0.0.1:${address.port}`;
  return base;
}

afterEach(async () => {
  await server?.close();
  server = null;
  await harness?.cleanup();
  harness = null;
  await Promise.all(started.splice(0).map((b) => b.stop()));
});

/** Reads an SSE body into its parsed data frames. */
async function readSse(res: Response): Promise<{ frames: any[]; done: boolean; text: string }> {
  const body = await res.text();
  const frames: any[] = [];
  let done = false;
  let text = "";
  for (const line of body.split("\n")) {
    if (!line.startsWith("data:")) continue;
    const payload = line.slice(5).trim();
    if (payload === "[DONE]") {
      done = true;
      continue;
    }
    const parsed = JSON.parse(payload);
    frames.push(parsed);
    const delta = parsed?.choices?.[0]?.delta?.content;
    if (typeof delta === "string") text += delta;
  }
  return { frames, done, text };
}

describe("model field parsing", () => {
  it("maps every addressing mode", () => {
    expect(parseModelField("conduit", "conduit").kind).toBe("route");
    expect(parseModelField(undefined, "conduit").kind).toBe("route");
    expect(parseModelField("conduit:raw", "conduit").kind).toBe("raw");
    expect(parseModelField("conduit:coder", "conduit")).toMatchObject({
      kind: "agent",
      agentId: "coder",
    });
    expect(parseModelField("something-else", "conduit").kind).toBe("unknown");
  });

  it("honours a renamed prefix", () => {
    expect(parseModelField("relay:coder", "relay")).toMatchObject({ kind: "agent", agentId: "coder" });
    expect(parseModelField("conduit:coder", "relay").kind).toBe("unknown");
  });
});

describe("GET /v1/models", () => {
  it("lists the router, raw, and every routable agent", async () => {
    const b = await backend();
    await serve(createHarness({ defaultBackend: b }));

    const res = await fetch(`${base}/v1/models`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    const ids = body.data.map((m: any) => m.id);
    // Agents appear in registry order, which is the manifest filename order.
    expect(ids).toEqual(["conduit", "conduit:raw", "conduit:coder", "conduit:general", "conduit:vault"]);
    const coder = body.data.find((m: any) => m.id === "conduit:coder");
    expect(coder.description).toBe(TEST_AGENTS[1]!.description);
  });

  it("omits an agent that cannot run", async () => {
    const b = await backend({ supportsTools: false });
    await serve(createHarness({ defaultBackend: b, agents: [{ ...TEST_AGENTS[0]!, tools: { allow: [] } }, TEST_AGENTS[1]!] }));

    const ids = ((await (await fetch(`${base}/v1/models`)).json()) as any).data.map((m: any) => m.id);
    expect(ids).toContain("conduit:general");
    expect(ids).not.toContain("conduit:coder");
  });
});

describe("GET /healthz", () => {
  it("returns 200 and per-role capabilities while default is up", async () => {
    const b = await backend({ contextLength: 16_384 });
    await serve(createHarness({ defaultBackend: b }));

    const res = await fetch(`${base}/healthz`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    expect(body.ok).toBe(true);
    const roles = Object.fromEntries(body.roles.map((r: any) => [r.role, r]));
    expect(roles.default.reachable).toBe(true);
    expect(roles.default.endpoints[0].capabilities.context_length).toBe(16_384);
    expect(roles.fast.reachable).toBe(true);
    expect(body.agents.routable).toBe(3);
  });

  it("returns 503 when default is down, and recovers without a restart", async () => {
    const b = await backend();
    await serve(createHarness({ defaultBackend: b }));
    expect((await fetch(`${base}/healthz`)).status).toBe(200);

    await b.stop();
    harness!.app.pool.invalidateCapabilities();
    const down = await fetch(`${base}/healthz`);
    expect(down.status).toBe(503);
    expect(((await down.json()) as any).status).toBe("degraded");

    await b.start();
    harness!.app.pool.invalidateCapabilities();
    expect((await fetch(`${base}/healthz`)).status).toBe(200);
  });
});

describe("POST /v1/chat/completions", () => {
  it("streams tokens for conduit:raw", async () => {
    const b = await backend();
    await serve(createHarness({ defaultBackend: b }));

    b.enqueue({ content: "streaming straight through" });
    const res = await fetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "conduit:raw",
        stream: true,
        messages: [{ role: "user", content: "hello" }],
      }),
    });

    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    expect(res.headers.get("x-conduit-trace")).toMatch(/^tr_/);
    const { frames, done, text } = await readSse(res);
    expect(done).toBe(true);
    expect(text).toBe("streaming straight through");
    expect(frames[0].choices[0].delta.role).toBe("assistant");
    expect(frames.at(-1).choices[0].finish_reason).toBe("stop");
    // Content arrives in more than one chunk, as a real client expects.
    expect(frames.filter((f) => f.choices?.[0]?.delta?.content).length).toBeGreaterThan(1);
  });

  it("returns a buffered completion when stream is false", async () => {
    const b = await backend();
    await serve(createHarness({ defaultBackend: b }));

    b.enqueue({ content: "buffered answer" });
    const res = await fetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "conduit:raw", messages: [{ role: "user", content: "hi" }] }),
    });
    const body = (await res.json()) as any;
    expect(res.status).toBe(200);
    expect(body.object).toBe("chat.completion");
    expect(body.choices[0].message.content).toBe("buffered answer");
    expect(body.usage.total_tokens).toBeGreaterThan(0);
  });

  it("emits inline status lines before the agent's prose", async () => {
    const b = await backend();
    await serve(createHarness({ defaultBackend: b }));

    b.enqueue({ content: "the actual answer" });
    const res = await fetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "conduit",
        stream: true,
        messages: [{ role: "user", content: "refactor this typescript" }],
      }),
    });
    const { text } = await readSse(res);
    expect(text).toMatch(/^> ⟢ routed to \*\*coder\*\* \(1\.00, deterministic\)\n/);
    expect(text).toContain("the actual answer");
  });

  it("puts status in reasoning_content when configured to", async () => {
    const b = await backend();
    await serve(
      createHarness({
        defaultBackend: b,
        configOverrides: {
          gateway: { host: "127.0.0.1", port: 0, request_timeout_ms: 20_000, status_events: "reasoning" },
        },
      }),
    );

    b.enqueue({ content: "the actual answer" });
    const res = await fetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "conduit",
        stream: true,
        messages: [{ role: "user", content: "refactor this typescript" }],
      }),
    });
    const { frames, text } = await readSse(res);
    expect(text).toBe("the actual answer");
    const reasoning = frames
      .map((f) => f.choices?.[0]?.delta?.reasoning_content)
      .filter(Boolean)
      .join("");
    expect(reasoning).toContain("routed to **coder**");
  });

  it("emits no status lines when they are turned off", async () => {
    const b = await backend();
    await serve(
      createHarness({
        defaultBackend: b,
        configOverrides: {
          gateway: { host: "127.0.0.1", port: 0, request_timeout_ms: 20_000, status_events: "off" },
        },
      }),
    );

    b.enqueue({ content: "just the answer" });
    const res = await fetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "conduit",
        stream: true,
        messages: [{ role: "user", content: "refactor this typescript" }],
      }),
    });
    expect((await readSse(res)).text).toBe("just the answer");
  });

  it("routes to the agent named in the model field", async () => {
    const b = await backend();
    await serve(createHarness({ defaultBackend: b }));

    b.enqueue({ content: "vault here" });
    const res = await fetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "conduit:vault",
        messages: [{ role: "user", content: "refactor this typescript" }],
      }),
    });
    const body = (await res.json()) as any;
    expect(body.choices[0].message.content).toContain("routed to **vault**");
    expect(b.chatRequests[0]!.body.messages[0].content).toBe("You are the vault assistant.");
  });

  it("strips a leading @mention before the agent sees the message", async () => {
    const b = await backend();
    await serve(createHarness({ defaultBackend: b }));

    b.enqueue({ content: "ok" });
    await fetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "conduit",
        messages: [{ role: "user", content: "@vault find my sleep notes" }],
      }),
    });
    const sent = b.chatRequests[0]!.body.messages;
    expect(sent[0].content).toBe("You are the vault assistant.");
    expect(sent.at(-1).content).toBe("find my sleep notes");
  });

  it("keeps a thread across turns via the response header", async () => {
    const b = await backend();
    await serve(createHarness({ defaultBackend: b }));

    b.enqueue({ content: "first" });
    const first = await fetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "conduit:general",
        messages: [{ role: "user", content: "hello there" }],
      }),
    });
    const threadId = first.headers.get("x-conduit-thread")!;
    expect(threadId).toBeTruthy();

    b.enqueue({ content: "second" });
    const second = await fetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-conduit-thread": threadId },
      body: JSON.stringify({
        model: "conduit:general",
        messages: [{ role: "user", content: "and again" }],
      }),
    });
    expect(second.headers.get("x-conduit-thread")).toBe(threadId);
    expect(harness!.app.threads.get(threadId)!.turn_count).toBe(2);
  });

  it("returns an OpenAI-shaped 404 for an unknown model", async () => {
    const b = await backend();
    await serve(createHarness({ defaultBackend: b }));

    const res = await fetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "gpt-nonexistent", messages: [{ role: "user", content: "hi" }] }),
    });
    expect(res.status).toBe(404);
    const body = (await res.json()) as any;
    expect(body.error.code).toBe("model_not_found");
    expect(body.error.message).toContain("conduit:<agent-id>");
  });

  it("returns 404 for an agent that is not loaded", async () => {
    const b = await backend();
    await serve(createHarness({ defaultBackend: b }));

    const res = await fetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "conduit:nope", messages: [{ role: "user", content: "hi" }] }),
    });
    expect(res.status).toBe(404);
    expect(((await res.json()) as any).error.message).toContain("/v1/agents");
  });

  it("rejects a malformed request body", async () => {
    const b = await backend();
    await serve(createHarness({ defaultBackend: b }));

    const res = await fetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "conduit", messages: [] }),
    });
    expect(res.status).toBe(400);
    expect(((await res.json()) as any).error.type).toBe("invalid_request_error");
  });

  it("returns 503 naming the role and every url when nothing is reachable", async () => {
    const b = await backend();
    await serve(createHarness({ defaultBackend: b }));
    const url = b.url;
    await b.stop();
    started.splice(started.indexOf(b), 1);
    harness!.app.pool.invalidateCapabilities();

    const res = await fetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "conduit",
        stream: true,
        messages: [{ role: "user", content: "hi" }],
      }),
    });
    expect(res.status).toBe(503);
    const body = (await res.json()) as any;
    expect(body.error.code).toBe("role_unavailable");
    expect(body.error.message).toContain('role "default"');
    expect(body.error.message).toContain(url);
  });

  it("flattens a multimodal content array to its text parts", async () => {
    const b = await backend();
    await serve(createHarness({ defaultBackend: b }));

    b.enqueue({ content: "ok" });
    await fetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "conduit:raw",
        messages: [
          { role: "user", content: [{ type: "text", text: "first part" }, { type: "text", text: "second part" }] },
        ],
      }),
    });
    expect(b.chatRequests[0]!.body.messages[0].content).toBe("first part\nsecond part");
  });
});

describe("admin routes", () => {
  it("returns full manifests with resolution detail", async () => {
    const b = await backend();
    await serve(createHarness({ defaultBackend: b }));

    const body = (await (await fetch(`${base}/v1/agents`)).json()) as any;
    expect(body.agents).toHaveLength(3);
    const coder = body.agents.find((a: any) => a.id === "coder");
    expect(coder.manifest.routing.keywords).toContain("typescript");
    expect(coder.tools_resolved).toEqual(["memory__search"]);
    expect(coder.tools_unresolved).toEqual(["fs__*"]);
  });

  it("reloads the registry on demand", async () => {
    const b = await backend();
    await serve(createHarness({ defaultBackend: b }));

    harness!.writeAgent("extra", {
      id: "extra",
      name: "Extra",
      description: "An agent added after boot, to prove reload works without a restart.",
      systemPrompt: "extra",
    });
    const body = (await (await fetch(`${base}/v1/agents/reload`, { method: "POST" })).json()) as any;
    expect(body.agents).toBe(4);
    const ids = ((await (await fetch(`${base}/v1/models`)).json()) as any).data.map((m: any) => m.id);
    expect(ids).toContain("conduit:extra");
  });

  it("exposes traces and one trace's span tree", async () => {
    const b = await backend();
    await serve(createHarness({ defaultBackend: b }));

    b.enqueue({ content: "traced" });
    const res = await fetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "conduit:general",
        messages: [{ role: "user", content: "hello" }],
      }),
    });
    const traceId = res.headers.get("x-conduit-trace")!;
    await res.json();

    const list = (await (await fetch(`${base}/v1/traces?limit=5`)).json()) as any;
    expect(list.traces[0].id).toBe(traceId);

    const detail = (await (await fetch(`${base}/v1/traces/${traceId}`)).json()) as any;
    expect(detail.trace.final_agent).toBe("general");
    expect(detail.spans.map((s: any) => s.type)).toEqual(
      expect.arrayContaining(["request", "route", "agent", "model_call"]),
    );

    const last = (await (await fetch(`${base}/v1/traces/last`)).json()) as any;
    expect(last.trace.id).toBe(traceId);
  });

  it("404s an unknown trace", async () => {
    const b = await backend();
    await serve(createHarness({ defaultBackend: b }));
    const res = await fetch(`${base}/v1/traces/tr_nope`);
    expect(res.status).toBe(404);
  });
});

describe("bearer auth", () => {
  it("rejects unauthenticated calls but leaves healthz open", async () => {
    const b = await backend();
    await serve(
      createHarness({
        defaultBackend: b,
        configOverrides: {
          gateway: {
            host: "127.0.0.1",
            port: 0,
            request_timeout_ms: 20_000,
            auth: { enabled: true, token: "s3cret" },
          },
        },
      }),
    );

    expect((await fetch(`${base}/healthz`)).status).toBe(200);
    expect((await fetch(`${base}/v1/models`)).status).toBe(401);
    expect(
      (await fetch(`${base}/v1/models`, { headers: { authorization: "Bearer wrong" } })).status,
    ).toBe(401);
    expect(
      (await fetch(`${base}/v1/models`, { headers: { authorization: "Bearer s3cret" } })).status,
    ).toBe(200);
  });
});

describe("sampling parameters", () => {
  it("lets a manifest value win and passes the client's through otherwise", async () => {
    const b = await backend();
    await serve(
      createHarness({
        defaultBackend: b,
        agents: [{ ...TEST_AGENTS[0]!, temperature: 0.15 }],
      }),
    );

    b.enqueue({ content: "ok" });
    await fetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "conduit:general",
        temperature: 0.9,
        max_tokens: 321,
        stop: ["<<<"],
        messages: [{ role: "user", content: "hi" }],
      }),
    });

    const sent = b.chatRequests[0]!.body;
    // The manifest set a temperature deliberately, so it wins.
    expect(sent.temperature).toBe(0.15);
    // The manifest said nothing about these, so the client's values are used.
    expect(sent.max_tokens).toBe(321);
    expect(sent.stop).toEqual(["<<<"]);
  });

  it("passes client parameters straight through on raw", async () => {
    const b = await backend();
    await serve(createHarness({ defaultBackend: b }));

    b.enqueue({ content: "ok" });
    await fetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "conduit:raw",
        temperature: 0.9,
        max_tokens: 64,
        stop: "END",
        messages: [{ role: "user", content: "hi" }],
      }),
    });
    const sent = b.chatRequests[0]!.body;
    expect(sent.temperature).toBe(0.9);
    expect(sent.max_tokens).toBe(64);
    expect(sent.stop).toEqual(["END"]);
  });
});
