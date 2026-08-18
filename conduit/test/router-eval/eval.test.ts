import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import { createApp } from "../../src/app.js";
import { createLogger } from "../../src/observability/log.js";
import { noopSpan } from "../../src/observability/tracer.js";
import { ConduitRouter, type RouteDecision } from "../../src/router/index.js";
import { parseExplicitMention, scoreDeterministic } from "../../src/router/deterministic.js";
import type { ChatMessage } from "../../src/providers/types.js";
import type { ThreadStore, ThreadRow } from "../../src/store/threads.js";

/**
 * Router evaluation.
 *
 * The cases were written before the router was tuned. Running the full eval
 * needs a live `fast` endpoint, so it is gated behind RUN_MODEL_TESTS=1:
 *
 *   RUN_MODEL_TESTS=1 npx vitest run test/router-eval
 *
 * Without that flag the suite still checks the parts that need no model - the
 * cases file itself, explicit addressing, and every deterministic rule - so a
 * regression in the manifests is caught on every ordinary test run.
 */

interface Case {
  prompt: string;
  expect: string;
  note?: string;
  sticky?: string;
  history?: ChatMessage[];
}

const CASES: Case[] = (
  parseYaml(readFileSync(resolve(import.meta.dirname, "cases.yaml"), "utf8")) as { cases: Case[] }
).cases;

const RUN_MODEL_TESTS = process.env.RUN_MODEL_TESTS === "1";
const PASS_THRESHOLD = 0.9;

/** Renders a confusion matrix so a systematic misroute is obvious at a glance. */
function confusionMatrix(rows: Array<{ expected: string; actual: string }>, agents: string[]): string {
  const counts = new Map<string, Map<string, number>>();
  for (const agent of agents) counts.set(agent, new Map(agents.map((a) => [a, 0])));
  for (const row of rows) {
    const byActual = counts.get(row.expected);
    if (!byActual) continue;
    byActual.set(row.actual, (byActual.get(row.actual) ?? 0) + 1);
  }
  const width = Math.max(10, ...agents.map((a) => a.length + 2));
  const pad = (s: string) => s.padEnd(width);
  const lines = [`${pad("expected\\got")}${agents.map(pad).join("")}`];
  for (const agent of agents) {
    const row = counts.get(agent)!;
    lines.push(`${pad(agent)}${agents.map((a) => pad(String(row.get(a) ?? 0))).join("")}`);
  }
  return lines.join("\n");
}

describe("router eval cases", () => {
  it("has at least 40 cases", () => {
    expect(CASES.length).toBeGreaterThanOrEqual(40);
  });

  it("covers every seed agent", () => {
    const expected = new Set(CASES.map((c) => c.expect));
    expect([...expected].sort()).toEqual(["coder", "general", "homelab", "vault"]);
  });

  it("names only agents that exist", () => {
    const app = createApp({
      configPath: resolve(import.meta.dirname, "../../conduit.config.yaml"),
      dbPath: ":memory:",
      logger: createLogger({ level: "silent", pretty: false }),
    });
    app.registry.load();
    const ids = new Set(app.registry.all().map((a) => a.manifest.id));
    for (const c of CASES) expect(ids.has(c.expect), `unknown agent "${c.expect}"`).toBe(true);
    void app.close();
  });
});

describe("stages that need no model", () => {
  const app = createApp({
    configPath: resolve(import.meta.dirname, "../../conduit.config.yaml"),
    dbPath: ":memory:",
    logger: createLogger({ level: "silent", pretty: false }),
  });
  app.registry.load();
  const agents = app.registry.all();

  it("routes every explicitly addressed case correctly", () => {
    const explicit = CASES.filter((c) => parseExplicitMention(c.prompt));
    expect(explicit.length).toBeGreaterThan(0);
    for (const c of explicit) {
      expect(parseExplicitMention(c.prompt)!.agentId, c.prompt).toBe(c.expect);
    }
  });

  it("never lets a deterministic rule fire for the wrong agent", () => {
    const wrong: string[] = [];
    for (const c of CASES) {
      if (parseExplicitMention(c.prompt)) continue;
      const hits = scoreDeterministic(c.prompt, agents);
      if (hits.length && hits[0]!.agentId !== c.expect) {
        wrong.push(
          `"${c.prompt}"\n    expected ${c.expect}, deterministic chose ${hits[0]!.agentId} ` +
            `via ${hits[0]!.matched.join(", ")}`,
        );
      }
    }
    // A deterministic hit is confidence 1.0 and skips the classifier entirely,
    // so a wrong keyword rule is strictly worse than no rule at all.
    expect(wrong.join("\n  ")).toBe("");
  });

  it("reports how much of the eval the deterministic stage covers", () => {
    const covered = CASES.filter(
      (c) => !parseExplicitMention(c.prompt) && scoreDeterministic(c.prompt, agents).length > 0,
    );
    const share = covered.length / CASES.length;
    process.stdout.write(
      `\n  deterministic coverage: ${covered.length}/${CASES.length} (${(share * 100).toFixed(0)}%)\n` +
        `  the rest depend on the classifier; run with RUN_MODEL_TESTS=1 to measure them\n\n`,
    );
    expect(share).toBeGreaterThan(0);
  });
});

describe.runIf(RUN_MODEL_TESTS)("full router eval against the configured fast role", () => {
  it(`routes at least ${PASS_THRESHOLD * 100}% of cases correctly`, async () => {
    const app = createApp({
      dbPath: ":memory:",
      logger: createLogger({ level: "silent", pretty: false }),
    });
    await app.init({ probe: true, connectMcp: false });

    const fastCaps = await app.pool.capabilitiesFor("fast");
    expect(fastCaps.reachable, 'role "fast" must be reachable to run this eval').toBe(true);

    const results: Array<{ case: Case; decision: RouteDecision; ok: boolean }> = [];

    for (const c of CASES) {
      // Stickiness is simulated rather than replayed so each case is independent.
      const threads = {
        get: (): ThreadRow | null =>
          c.sticky
            ? ({
                id: "eval",
                created_at: 0,
                updated_at: 0,
                title: null,
                client_user: null,
                last_agent_id: c.sticky,
                last_route_at: Date.now(),
                turn_count: 1,
                agent_turns: 1,
                meta: "{}",
              } as ThreadRow)
            : null,
      } as unknown as ThreadStore;

      const router = new ConduitRouter({
        registry: app.registry,
        pool: app.pool,
        threads,
        config: app.config,
        logger: app.logger,
      });

      const mention = parseExplicitMention(c.prompt);
      const decision = await router.route({
        message: mention?.rest ?? c.prompt,
        recentTurns: c.history ?? [],
        threadId: c.sticky ? "eval" : null,
        ...(mention ? { mentionedAgentId: mention.agentId } : {}),
        span: noopSpan,
      });
      results.push({ case: c, decision, ok: decision.agentId === c.expect });
    }

    const agents = app.registry.routable().map((a) => a.manifest.id);
    const passed = results.filter((r) => r.ok).length;
    const accuracy = passed / results.length;

    const failures = results
      .filter((r) => !r.ok)
      .map(
        (r) =>
          `  "${r.case.prompt}"\n     expected ${r.case.expect}, got ${r.decision.agentId} ` +
          `(${r.decision.stage}, ${r.decision.confidence.toFixed(2)}) - ${r.decision.reasoning ?? ""}`,
      );

    const byStage = results.reduce<Record<string, { total: number; ok: number }>>((acc, r) => {
      const bucket = (acc[r.decision.stage] ??= { total: 0, ok: 0 });
      bucket.total++;
      if (r.ok) bucket.ok++;
      return acc;
    }, {});

    process.stdout.write(
      `\nrouter eval: ${passed}/${results.length} (${(accuracy * 100).toFixed(1)}%)\n\n` +
        `${confusionMatrix(
          results.map((r) => ({ expected: r.case.expect, actual: r.decision.agentId })),
          agents,
        )}\n\n` +
        `by stage:\n` +
        Object.entries(byStage)
          .map(([stage, s]) => `  ${stage.padEnd(14)} ${s.ok}/${s.total}`)
          .join("\n") +
        (failures.length ? `\n\nfailures:\n${failures.join("\n")}\n` : "\n"),
    );

    await app.close();
    expect(accuracy).toBeGreaterThanOrEqual(PASS_THRESHOLD);
  }, 600_000);
});
