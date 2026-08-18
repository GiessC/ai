import { mkdtempSync, writeFileSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stringify as toYaml } from "yaml";
import { createApp, type App } from "../../src/app.js";
import { createLogger } from "../../src/observability/log.js";
import type { MockBackend } from "./mockBackend.js";

/**
 * Builds a throwaway Conduit installation on disk - config, agents, prompts, and
 * a fresh database - so tests exercise the same wiring the server uses.
 */

export interface HarnessOptions {
  /** Endpoint backing the `default` role. */
  defaultBackend: MockBackend;
  /** Endpoint backing the `fast` role. Defaults to the same one, which is the
   *  simplest valid deployment and must work. */
  fastBackend?: MockBackend;
  /** Extra endpoints appended to `default`, in failover order. */
  defaultFailover?: MockBackend[];
  agents?: Array<Record<string, unknown>>;
  configOverrides?: Record<string, unknown>;
}

export interface Harness {
  app: App;
  dir: string;
  configPath: string;
  writeAgent(id: string, manifest: Record<string, unknown>): void;
  removeAgent(id: string): void;
  cleanup(): Promise<void>;
}

export const TEST_AGENTS: Array<Record<string, unknown>> = [
  {
    id: "general",
    name: "General",
    description:
      "Open-ended conversation, explanation, and drafting. The fallback agent. Does not write code and does not touch notes.",
    systemPrompt: "You are the general assistant.",
    tools: { allow: ["memory__*", "handoff"] },
    routing: { priority: -10, examples: ["Explain why the sky is blue."] },
    handoff: { canReceive: true, canInitiate: true },
  },
  {
    id: "coder",
    name: "Coder",
    description: "Writing, reviewing, and debugging code. Does not administer servers or notes.",
    systemPrompt: "You are the coding assistant.",
    tools: { allow: ["memory__search", "fs__*"], deny: ["fs__write_file"] },
    routing: { keywords: ["typescript", "refactor"], priority: 5 },
  },
  {
    id: "vault",
    name: "Vault",
    description: "Creating and retrieving Obsidian notes. Does not write code.",
    systemPrompt: "You are the vault assistant.",
    tools: { allow: ["obsidian__*", "memory__*"] },
    routing: { keywords: ["my vault", "obsidian"], priority: 10 },
  },
];

function endpointFor(backend: MockBackend): Record<string, unknown> {
  return { url: backend.url, model: backend.model };
}

export function createHarness(opts: HarnessOptions): Harness {
  const dir = mkdtempSync(join(tmpdir(), "conduit-test-"));
  mkdirSync(join(dir, "agents"), { recursive: true });
  mkdirSync(join(dir, "prompts"), { recursive: true });

  const config: Record<string, unknown> = {
    name: "conduit",
    gateway: { host: "127.0.0.1", port: 0, request_timeout_ms: 20_000, status_events: "inline" },
    providers: { probe_timeout_ms: 3_000, capability_ttl_ms: 60_000, assumed_context: 8192 },
    roles: {
      default: {
        endpoints: [
          endpointFor(opts.defaultBackend),
          ...(opts.defaultFailover ?? []).map(endpointFor),
        ],
      },
      fast: { endpoints: [endpointFor(opts.fastBackend ?? opts.defaultBackend)] },
    },
    router: { default_agent: "general", min_confidence: 0.55, sticky_turns: 6 },
    agent: { context_budget_tokens: null, context_budget_ratio: 0.7 },
    memory: { auto_inject_k: 3 },
    store: { path: join(dir, "conduit.db"), trace_retention_days: 0 },
    registry: { dir: join(dir, "agents"), prompts_dir: join(dir, "prompts"), watch: false },
    mcp: { servers: [] },
    logging: { level: "silent", pretty: false },
    ...opts.configOverrides,
  };

  const configPath = join(dir, "conduit.config.yaml");
  writeFileSync(configPath, toYaml(config), "utf8");

  const writeAgent = (id: string, manifest: Record<string, unknown>) => {
    writeFileSync(join(dir, "agents", `${id}.yaml`), toYaml(manifest), "utf8");
  };
  for (const agent of opts.agents ?? TEST_AGENTS) {
    writeAgent(String(agent.id), agent);
  }

  const app = createApp({
    configPath,
    logger: createLogger({ level: "silent", pretty: false }),
  });

  return {
    app,
    dir,
    configPath,
    writeAgent,
    removeAgent(id: string) {
      rmSync(join(dir, "agents", `${id}.yaml`), { force: true });
    },
    async cleanup() {
      await app.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
