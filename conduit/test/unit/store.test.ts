import { describe, expect, it, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb, runMigrations, type Db } from "../../src/store/db.js";
import { MemoryStore, toMatchQuery } from "../../src/store/memory.js";
import { ThreadStore, deriveThreadId } from "../../src/store/threads.js";
import { TraceStore } from "../../src/store/traces.js";
import { Tracer } from "../../src/observability/tracer.js";

let dir: string;
let db: Db;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "conduit-store-"));
  db = openDb({ path: join(dir, "test.db") });
});

afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("migrations", () => {
  it("run idempotently", () => {
    expect(runMigrations(db)).toEqual([]);
    expect(runMigrations(db)).toEqual([]);
    const tables = db
      .prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`)
      .all()
      .map((r) => (r as { name: string }).name);
    expect(tables).toEqual(expect.arrayContaining(["threads", "messages", "facts", "traces", "spans"]));
  });

  it("puts the database in WAL mode", () => {
    expect(String(db.pragma("journal_mode", { simple: true })).toLowerCase()).toBe("wal");
  });
});

describe("thread identity", () => {
  it("prefers an explicit header", () => {
    expect(deriveThreadId({ header: "abc-123", firstUserMessage: "hi" })).toBe("abc-123");
  });

  it("is stable for the same first message and user", () => {
    const a = deriveThreadId({ firstUserMessage: "hello there", user: "collin" });
    const b = deriveThreadId({ firstUserMessage: "hello there", user: "collin" });
    expect(a).toBe(b);
  });

  it("differs across users with the same opening message", () => {
    expect(deriveThreadId({ firstUserMessage: "hi", user: "a" })).not.toBe(
      deriveThreadId({ firstUserMessage: "hi", user: "b" }),
    );
  });
});

describe("threads", () => {
  it("counts consecutive turns on one agent and resets when it changes", () => {
    const threads = new ThreadStore(db);
    threads.ensure("t1");
    threads.recordRoute("t1", "coder");
    threads.recordRoute("t1", "coder");
    expect(threads.get("t1")!.agent_turns).toBe(2);
    expect(threads.get("t1")!.turn_count).toBe(2);

    threads.recordRoute("t1", "vault");
    expect(threads.get("t1")!.agent_turns).toBe(1);
    expect(threads.get("t1")!.last_agent_id).toBe("vault");
    expect(threads.get("t1")!.turn_count).toBe(3);
  });

  it("appends and reads back messages in order", () => {
    const threads = new ThreadStore(db);
    threads.ensure("t1");
    threads.append("t1", [
      { role: "user", content: "first" },
      { role: "assistant", content: "second" },
    ]);
    threads.append("t1", [{ role: "user", content: "third" }]);
    expect(threads.history("t1").map((m) => m.content)).toEqual(["first", "second", "third"]);
  });

  it("round-trips a summary", () => {
    const threads = new ThreadStore(db);
    threads.ensure("t1");
    expect(threads.getSummary("t1", 4)).toBeNull();
    threads.putSummary("t1", 4, "the summary");
    expect(threads.getSummary("t1", 4)).toBe("the summary");
  });
});

describe("memory", () => {
  it("builds a safe FTS query out of arbitrary text", () => {
    expect(toMatchQuery('what about "docker compose" OR NEAR(x)')).toBe(
      '"what" OR "about" OR "docker" OR "compose" OR "or" OR "near"',
    );
    expect(toMatchQuery("!!! ??")).toBeNull();
  });

  it("writes a fact and finds it again by keyword", () => {
    const memory = new MemoryStore(db);
    memory.write({
      fact: "The homelab NAS is reachable at nas.local over NFS.",
      tags: ["homelab"],
      scope: "shared",
      agentId: "homelab",
      maxChars: 2000,
    });
    const hits = memory.search({ query: "where is the NAS", scope: "shared", agentId: "homelab" });
    expect(hits).toHaveLength(1);
    expect(hits[0]!.fact).toContain("nas.local");
  });

  it("keeps agent-scoped facts out of another agent's search", () => {
    const memory = new MemoryStore(db);
    memory.write({ fact: "private to coder", scope: "agent", agentId: "coder", maxChars: 2000 });
    expect(memory.search({ query: "private", scope: "agent", agentId: "coder" })).toHaveLength(1);
    expect(memory.search({ query: "private", scope: "agent", agentId: "vault" })).toHaveLength(0);
    expect(memory.search({ query: "private", scope: "shared", agentId: "coder" })).toHaveLength(0);
  });

  it("returns nothing for an agent with memory scope none", () => {
    const memory = new MemoryStore(db);
    memory.write({ fact: "anything", scope: "shared", agentId: "a", maxChars: 2000 });
    expect(memory.search({ query: "anything", scope: "none", agentId: "a" })).toHaveLength(0);
  });

  it("truncates an over-long fact instead of rejecting it", () => {
    const memory = new MemoryStore(db);
    const stored = memory.write({ fact: "x".repeat(500), scope: "shared", agentId: "a", maxChars: 50 });
    expect(stored.fact).toHaveLength(50);
  });

  it("survives punctuation that would otherwise be FTS syntax", () => {
    const memory = new MemoryStore(db);
    memory.write({ fact: "Use docker compose up -d", scope: "shared", agentId: "a", maxChars: 2000 });
    expect(() =>
      memory.search({ query: 'docker "compose" AND (up OR down)*', scope: "shared", agentId: "a" }),
    ).not.toThrow();
  });
});

describe("traces", () => {
  it("records a nested span tree and reads it back", () => {
    const store = new TraceStore(db);
    const tracer = new Tracer(store);
    const trace = tracer.start({ threadId: "t1", modelField: "conduit", client: "test" });
    const route = trace.root.child("route", "route");
    route.end({ stage: "deterministic", agent: "coder" });
    const agent = trace.root.child("agent", "coder", { depth: 0 });
    const call = agent.child("model_call", "default:coder");
    call.end({ finish_reason: "stop" });
    const tool = agent.child("tool_call", "memory__search");
    tool.fail(new Error("boom"));
    agent.end({});
    trace.end({ status: "ok", finalAgent: "coder" });

    const spans = store.spans(trace.id);
    expect(spans).toHaveLength(5);
    const agentSpan = spans.find((s) => s.type === "agent")!;
    expect(spans.filter((s) => s.parent_id === agentSpan.id)).toHaveLength(2);
    expect(spans.find((s) => s.name === "memory__search")!.status).toBe("error");
    expect(store.getTrace(trace.id)!.final_agent).toBe("coder");
    expect(store.latestTrace()!.id).toBe(trace.id);
  });

  it("truncates oversized span attributes", () => {
    const store = new TraceStore(db);
    const tracer = new Tracer(store);
    const trace = tracer.start({});
    trace.root.child("tool_call", "big").end({ args: "z".repeat(50_000) });
    const span = store.spans(trace.id).find((s) => s.name === "big")!;
    expect(String(span.attrs.args).length).toBeLessThan(2200);
    expect(String(span.attrs.args)).toContain("truncated");
  });

  it("prunes traces older than the retention window", () => {
    const store = new TraceStore(db);
    store.createTrace({ id: "old" });
    db.prepare(`UPDATE traces SET started_at = ? WHERE id = 'old'`).run(Date.now() - 86_400_000 * 10);
    store.createTrace({ id: "new" });
    expect(store.prune(86_400_000 * 5)).toBe(1);
    expect(store.getTrace("old")).toBeNull();
    expect(store.getTrace("new")).not.toBeNull();
  });
});
