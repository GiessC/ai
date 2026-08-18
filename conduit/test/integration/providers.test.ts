import { afterEach, describe, expect, it } from "vitest";
import { MockBackend } from "../helpers/mockBackend.js";
import { createHarness, type Harness } from "../helpers/harness.js";
import { RoleUnavailableError } from "../../src/providers/types.js";

/**
 * Backend conformance.
 *
 * The same build has to work unchanged against endpoints with different
 * capability profiles, and against a single endpoint serving both roles. Any
 * engine-specific failure is a bug in Conduit, not in the engine.
 */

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

describe("capability probing", () => {
  it("detects a fully-featured endpoint", async () => {
    const b = await backend({ contextLength: 32_768 });
    harness = createHarness({ defaultBackend: b });
    await harness.app.pool.probeAll();
    const caps = await harness.app.pool.capabilitiesFor("default");
    expect(caps).toMatchObject({
      reachable: true,
      toolCalls: true,
      jsonSchema: true,
      streaming: true,
      contextLength: 32_768,
    });
  });

  it("detects an endpoint that rejects tools", async () => {
    const b = await backend({ supportsTools: false });
    harness = createHarness({ defaultBackend: b });
    await harness.app.pool.probeAll();
    const caps = await harness.app.pool.capabilitiesFor("default");
    expect(caps.reachable).toBe(true);
    expect(caps.toolCalls).toBe(false);
    expect(caps.streaming).toBe(true);
  });

  it("detects an endpoint without constrained decoding", async () => {
    const b = await backend({ supportsJsonSchema: false });
    harness = createHarness({ defaultBackend: b });
    await harness.app.pool.probeAll();
    expect((await harness.app.pool.capabilitiesFor("default")).jsonSchema).toBe(false);
  });

  it("detects an endpoint that cannot stream", async () => {
    const b = await backend({ supportsStreaming: false });
    harness = createHarness({ defaultBackend: b });
    await harness.app.pool.probeAll();
    expect((await harness.app.pool.capabilitiesFor("default")).streaming).toBe(false);
  });

  it("stays reachable when the endpoint has no /v1/models route", async () => {
    const b = await backend({ omitModelsRoute: true });
    harness = createHarness({ defaultBackend: b });
    await harness.app.pool.probeAll();
    const caps = await harness.app.pool.capabilitiesFor("default");
    expect(caps.reachable).toBe(true);
    expect(caps.contextLength).toBeNull();
  });

  it("falls back to the assumed context when none is reported", async () => {
    const b = await backend({ contextLength: null });
    harness = createHarness({ defaultBackend: b });
    await harness.app.pool.probeAll();
    expect(harness.app.pool.contextLengthFor("default")).toBe(8192);
  });

  it("reports an unreachable endpoint as a result, not an exception", async () => {
    const dead = await backend();
    await dead.stop();
    started.splice(started.indexOf(dead), 1);
    harness = createHarness({ defaultBackend: dead });
    await harness.app.pool.probeAll();
    const caps = await harness.app.pool.capabilitiesFor("default");
    expect(caps.reachable).toBe(false);
    expect(caps.detail).toBeTruthy();
  });
});

describe("single endpoint serving both roles", () => {
  it("works, and is the simplest valid deployment", async () => {
    const only = await backend();
    harness = createHarness({ defaultBackend: only, fastBackend: only });
    await harness.app.pool.probeAll();

    expect((await harness.app.pool.capabilitiesFor("default")).reachable).toBe(true);
    expect((await harness.app.pool.capabilitiesFor("fast")).reachable).toBe(true);

    only.enqueue({ content: "from the shared endpoint" });
    const result = await harness.app.pool.complete("default", {
      messages: [{ role: "user", content: "hi" }],
    });
    expect(result.content).toBe("from the shared endpoint");
  });
});

describe("two different backends behind two roles", () => {
  it("keeps their capabilities separate", async () => {
    const rich = await backend({ model: "rich", contextLength: 65_536 });
    const plain = await backend({ model: "plain", supportsTools: false, supportsJsonSchema: false });
    harness = createHarness({ defaultBackend: rich, fastBackend: plain });
    await harness.app.pool.probeAll();

    expect((await harness.app.pool.capabilitiesFor("default")).toolCalls).toBe(true);
    expect((await harness.app.pool.capabilitiesFor("fast")).toolCalls).toBe(false);
    expect(harness.app.pool.contextLengthFor("default")).toBe(65_536);
    expect(harness.app.pool.contextLengthFor("fast")).toBe(8192);
  });
});

describe("failover", () => {
  it("tries the next endpoint in declaration order on a 5xx", async () => {
    const broken = await backend({ model: "broken", failWith: 503 });
    const good = await backend({ model: "good" });
    harness = createHarness({ defaultBackend: broken, defaultFailover: [good] });
    await harness.app.pool.probeAll();

    good.enqueue({ content: "answered by the second endpoint" });
    const result = await harness.app.pool.complete("default", {
      messages: [{ role: "user", content: "hi" }],
    });
    expect(result.content).toBe("answered by the second endpoint");
  });

  it("fails over for a streamed request too", async () => {
    const broken = await backend({ model: "broken", failWith: 502 });
    const good = await backend({ model: "good" });
    harness = createHarness({ defaultBackend: broken, defaultFailover: [good] });
    await harness.app.pool.probeAll();

    good.enqueue({ content: "streamed from the second endpoint" });
    let text = "";
    for await (const chunk of harness.app.pool.stream("default", {
      messages: [{ role: "user", content: "hi" }],
    })) {
      if (chunk.content) text += chunk.content;
    }
    expect(text).toBe("streamed from the second endpoint");
  });

  it("does not fail over on a 4xx, which would fail identically elsewhere", async () => {
    const badRequest = await backend({ model: "bad", failWith: 400 });
    const good = await backend({ model: "good" });
    harness = createHarness({ defaultBackend: badRequest, defaultFailover: [good] });
    await harness.app.pool.probeAll();

    good.reset();
    await expect(
      harness.app.pool.complete("default", { messages: [{ role: "user", content: "hi" }] }),
    ).rejects.toThrow(/returned 400/);
    expect(good.chatRequests).toHaveLength(0);
  });

  it("names the role and every url attempted when nothing is reachable", async () => {
    const dead = await backend();
    const alsoDead = await backend();
    await dead.stop();
    await alsoDead.stop();
    started.length = 0;
    harness = createHarness({ defaultBackend: dead, defaultFailover: [alsoDead] });
    await harness.app.pool.probeAll();

    const err = await harness.app.pool
      .complete("default", { messages: [{ role: "user", content: "hi" }] })
      .catch((e) => e);
    expect(err).toBeInstanceOf(RoleUnavailableError);
    expect(err.message).toContain('role "default"');
    expect(err.message).toContain(dead.url);
    expect(err.message).toContain(alsoDead.url);
  });
});

describe("recovery without a restart", () => {
  it("re-probes an endpoint that comes back", async () => {
    const b = await backend({ model: "flaky" });
    harness = createHarness({ defaultBackend: b });
    await harness.app.pool.probeAll();
    expect((await harness.app.pool.capabilitiesFor("default")).reachable).toBe(true);

    await b.stop();
    await harness.app.pool.probeAll(true);
    expect((await harness.app.pool.capabilitiesFor("default")).reachable).toBe(false);

    await b.start();
    await harness.app.pool.probeAll(true);
    expect((await harness.app.pool.capabilitiesFor("default")).reachable).toBe(true);
  });
});
