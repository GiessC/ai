import { describe, expect, it } from "vitest";
import { parseExplicitMention, scoreDeterministic } from "../../src/router/deterministic.js";
import {
  buildClassifierPrompt,
  extractJsonObject,
} from "../../src/router/classifier.js";
import { AgentManifestSchema, type LoadedAgent } from "../../src/registry/schema.js";

function agent(overrides: Record<string, unknown>): LoadedAgent {
  const manifest = AgentManifestSchema.parse({
    id: "x",
    name: "X",
    description: "A test agent that handles a specific kind of thing and nothing else.",
    systemPrompt: "p",
    ...overrides,
  });
  return {
    manifest,
    systemPrompt: "p",
    file: `${manifest.id}.yaml`,
    patterns: manifest.routing.patterns.map((p) => new RegExp(p, "i")),
    available: true,
    unavailableReason: null,
  };
}

describe("explicit @mention", () => {
  it("extracts the agent and strips the mention from the message", () => {
    expect(parseExplicitMention("@coder fix this bug")).toEqual({
      agentId: "coder",
      rest: "fix this bug",
    });
  });

  it("tolerates punctuation and leading whitespace", () => {
    expect(parseExplicitMention("  @vault: make a note")).toEqual({
      agentId: "vault",
      rest: "make a note",
    });
  });

  it("lowercases the agent id", () => {
    expect(parseExplicitMention("@Coder help")?.agentId).toBe("coder");
  });

  it("ignores a mention that is not at the start", () => {
    expect(parseExplicitMention("ask @coder about this")).toBeNull();
  });

  it("ignores an email-looking string", () => {
    expect(parseExplicitMention("write to me@example.com")).toBeNull();
  });
});

describe("deterministic scoring", () => {
  const agents = [
    agent({ id: "coder", routing: { keywords: ["typescript", "refactor"], priority: 5 } }),
    agent({ id: "vault", routing: { keywords: ["my vault"], patterns: ["\\[\\[.+\\]\\]"], priority: 10 } }),
    agent({ id: "general", routing: { priority: -10 } }),
  ];

  it("returns nothing when no rule matches", () => {
    expect(scoreDeterministic("what is the weather like", agents)).toEqual([]);
  });

  it("matches a keyword on a word boundary", () => {
    const hits = scoreDeterministic("help me refactor this", agents);
    expect(hits[0]!.agentId).toBe("coder");
  });

  it("does not match a keyword inside a longer word", () => {
    expect(scoreDeterministic("this is a refactoringlike task", agents)).toEqual([]);
  });

  it("matches a multi-word keyword", () => {
    expect(scoreDeterministic("look in my vault", agents)[0]!.agentId).toBe("vault");
  });

  it("matches a regex pattern", () => {
    expect(scoreDeterministic("link it to [[Some Note]]", agents)[0]!.agentId).toBe("vault");
  });

  it("ranks more matches above higher priority", () => {
    const hits = scoreDeterministic("refactor this typescript and my vault", agents);
    expect(hits[0]!.agentId).toBe("coder");
    expect(hits[0]!.matches).toBe(2);
  });

  it("breaks a tie on matches with priority", () => {
    const hits = scoreDeterministic("refactor and my vault", agents);
    expect(hits.map((h) => h.agentId)).toEqual(["vault", "coder"]);
  });

  it("breaks a tie on priority with the longest match", () => {
    const tied = [
      agent({ id: "a", routing: { keywords: ["dns"], priority: 0 } }),
      agent({ id: "b", routing: { keywords: ["dns record"], priority: 0 } }),
    ];
    expect(scoreDeterministic("check the dns record", tied)[0]!.agentId).toBe("b");
  });

  it("reports which rules matched so a wrong route is explainable", () => {
    expect(scoreDeterministic("refactor this", agents)[0]!.matched).toEqual(["refactor"]);
  });
});

describe("classifier prompt and parsing", () => {
  const agents = [
    agent({ id: "coder", routing: { examples: ["fix this stack trace"] } }),
    agent({ id: "general" }),
  ];

  it("includes only ids, descriptions, examples, recent turns, and the message", () => {
    const messages = buildClassifierPrompt({
      message: "the new message",
      recentTurns: [
        { role: "user", content: "earlier question" },
        { role: "assistant", content: "earlier answer" },
      ],
      agents,
      stickyAgentId: "coder",
    });
    const system = messages[0]!.content!;
    const user = messages[1]!.content!;
    expect(system).toContain("coder");
    expect(system).toContain("fix this stack trace");
    expect(system).toContain('currently being handled by "coder"');
    expect(user).toContain("earlier question");
    expect(user).toContain("the new message");
  });

  it("stays small enough to sit on the critical path", () => {
    const messages = buildClassifierPrompt({
      message: "x".repeat(5000),
      recentTurns: Array.from({ length: 20 }, () => ({
        role: "user" as const,
        content: "y".repeat(2000),
      })),
      agents,
      stickyAgentId: null,
    });
    const chars = messages.reduce((n, m) => n + (m.content?.length ?? 0), 0);
    // ~1200 tokens at a conservative 3.6 chars per token.
    expect(chars).toBeLessThan(4400);
  });

  it("parses a bare JSON object", () => {
    expect(extractJsonObject('{"agent_id":"coder","confidence":0.9,"topic_shift":false}')).toEqual({
      agent_id: "coder",
      confidence: 0.9,
      topic_shift: false,
    });
  });

  it("parses JSON out of a fenced block", () => {
    expect(extractJsonObject('```json\n{"agent_id":"vault"}\n```')).toEqual({ agent_id: "vault" });
  });

  it("parses JSON surrounded by prose", () => {
    expect(extractJsonObject('Sure! {"agent_id":"vault"} Hope that helps.')).toEqual({
      agent_id: "vault",
    });
  });

  it("returns null when there is no object at all", () => {
    expect(extractJsonObject("I think the coder agent")).toBeNull();
  });
});
