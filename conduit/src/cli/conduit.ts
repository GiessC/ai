#!/usr/bin/env node
import { createApp, type App } from "../app.js";
import { ConfigError } from "../config.js";
import { createLogger } from "../observability/log.js";
import { noopTrace } from "../observability/tracer.js";
import { ConduitRouter } from "../router/index.js";
import type { SpanRow } from "../store/traces.js";

/**
 * `conduit doctor` is the first thing to run when something breaks, so its
 * output has to be good: it resolves every role, prints the capability matrix,
 * connects every MCP server, and explains every disabled agent.
 */

const USAGE = `conduit - personal multi-agent orchestrator

Usage:
  conduit doctor                 Validate config, probe endpoints, connect MCP servers
  conduit agents                 List loaded agents with validation and tool resolution
  conduit route "<message>"      Dry-run the router and print every stage
  conduit trace <id>             Pretty-print one trace's span tree
  conduit trace --last           Pretty-print the most recent trace
  conduit traces [--limit N]     List recent traces

Options:
  --config <path>                Path to conduit.config.yaml (default: ./conduit.config.yaml)
  --json                         Machine-readable output where supported
  -h, --help                     Show this help
`;

const C = {
  reset: "\x1b[0m",
  dim: "\x1b[2m",
  bold: "\x1b[1m",
  red: "\x1b[31m",
  green: "\x1b[32m",
  yellow: "\x1b[33m",
  blue: "\x1b[34m",
  cyan: "\x1b[36m",
};

const useColor = process.stdout.isTTY && !process.env.NO_COLOR;
function color(text: string, c: keyof typeof C): string {
  return useColor ? `${C[c]}${text}${C.reset}` : text;
}
function out(line = ""): void {
  process.stdout.write(`${line}\n`);
}

const OK = () => color("ok", "green");
const BAD = () => color("FAIL", "red");
const WARN = () => color("warn", "yellow");

interface Args {
  command: string;
  positional: string[];
  configPath?: string;
  json: boolean;
  last: boolean;
  limit: number;
}

function parseArgs(argv: string[]): Args {
  const args: Args = { command: "", positional: [], json: false, last: false, limit: 25 };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--config") args.configPath = argv[++i];
    else if (a === "--json") args.json = true;
    else if (a === "--last") args.last = true;
    else if (a === "--limit") args.limit = Number(argv[++i] ?? 25);
    else if (a === "-h" || a === "--help") args.command = "help";
    else if (!args.command) args.command = a;
    else args.positional.push(a);
  }
  return args;
}

/** The CLI shares the server's wiring so it diagnoses exactly what would run. */
function buildApp(args: Args): App {
  return createApp({
    ...(args.configPath ? { configPath: args.configPath } : {}),
    logger: createLogger({ level: process.env.CONDUIT_LOG_LEVEL ?? "warn", pretty: false }),
  });
}

/**
 * Rough lexical overlap between two descriptions. Router accuracy degrades
 * sharply as agent descriptions start to look alike, so this is a warning, not
 * a measurement.
 */
export function descriptionOverlap(a: string, b: string): number {
  const words = (s: string) =>
    new Set(
      s
        .toLowerCase()
        .split(/[^a-z0-9]+/)
        .filter((w) => w.length > 3),
    );
  const left = words(a);
  const right = words(b);
  if (!left.size || !right.size) return 0;
  let shared = 0;
  for (const w of left) if (right.has(w)) shared++;
  return shared / Math.min(left.size, right.size);
}

async function doctor(args: Args): Promise<number> {
  let app: App;
  try {
    app = buildApp(args);
  } catch (err) {
    out(`${BAD()} configuration`);
    out((err as Error).message);
    return 1;
  }

  let problems = 0;
  let warnings = 0;

  out(color("Configuration", "bold"));
  out(`  ${OK()} loaded ${app.loaded.path ?? "(inline)"}`);
  if (app.loaded.unresolved.length) {
    warnings++;
    out(`  ${WARN()} unset environment variables: ${app.loaded.unresolved.join(", ")}`);
  }
  out(`  model prefix: ${color(app.modelPrefix(), "cyan")}`);
  out();

  await app.init({ probe: true, connectMcp: true });

  out(color("Roles and endpoints", "bold"));
  const roles = await app.pool.status();
  for (const role of roles) {
    const required = role.role === "default" || role.role === "fast";
    if (!role.reachable) {
      if (required) problems++;
      else warnings++;
    }
    out(
      `  ${role.reachable ? OK() : BAD()} ${color(role.role, "bold")}` +
        (required ? color(" (required)", "dim") : ""),
    );
    for (const ep of role.endpoints) {
      const caps = ep.capabilities;
      const flags = [
        `tools=${caps.toolCalls ? "yes" : "no"}`,
        `json_schema=${caps.jsonSchema ? "yes" : "no"}`,
        `stream=${caps.streaming ? "yes" : "no"}`,
        `ctx=${caps.contextLength ?? `${app.config().providers.assumed_context} (assumed)`}`,
      ].join("  ");
      out(`      ${ep.reachable ? OK() : BAD()} ${ep.url}  model=${ep.model}`);
      out(`         ${color(flags, "dim")}`);
      if (caps.detail) out(`         ${color(caps.detail, "dim")}`);
    }
  }
  for (const required of ["default", "fast"]) {
    if (!roles.some((r) => r.role === required)) {
      problems++;
      out(`  ${BAD()} required role "${required}" is not declared`);
    }
  }
  out();

  out(color("MCP servers", "bold"));
  const states = app.tools.mcpStates();
  if (!states.length) out(`  ${color("none enabled", "dim")}`);
  for (const state of states) {
    if (!state.connected) warnings++;
    out(
      `  ${state.connected ? OK() : WARN()} ${color(state.id, "bold")} ` +
        `(${state.transport}) ${color(state.target, "dim")}`,
    );
    if (state.error) out(`      ${color(state.error, "yellow")}`);
    for (const tool of state.tools) out(`      - ${tool.name}`);
  }
  out();

  out(color("Agents", "bold"));
  const snapshot = app.registry.current();
  for (const err of snapshot.errors) {
    problems++;
    out(`  ${BAD()} ${err.message}`);
  }
  for (const agent of snapshot.agents) {
    const resolved = app.tools.specsFor(agent);
    const unresolved = app.tools.unresolvedPatternsFor(agent);
    out(
      `  ${agent.available ? OK() : WARN()} ${color(agent.manifest.id, "bold")} ` +
        `role=${agent.manifest.role} tools=${resolved.length}`,
    );
    if (!agent.available) {
      warnings++;
      out(`      ${color(agent.unavailableReason ?? "unavailable", "yellow")}`);
    }
    if (unresolved.length) {
      warnings++;
      out(
        `      ${color(`no tool matches: ${unresolved.join(", ")}`, "yellow")}` +
          color(" (is the MCP server enabled and connected?)", "dim"),
      );
    }
  }
  out();

  out(color("Routing health", "bold"));
  const routable = app.registry.routable();
  const cfg = app.config();
  if (routable.length > cfg.router.max_agents_warn) {
    warnings++;
    out(
      `  ${WARN()} ${routable.length} enabled agents. Router accuracy degrades sharply ` +
        `past about ${cfg.router.max_agents_warn}; measure before adding more.`,
    );
  } else {
    out(`  ${OK()} ${routable.length} enabled agents`);
  }
  if (!routable.some((a) => a.manifest.id === cfg.router.default_agent)) {
    problems++;
    out(`  ${BAD()} router.default_agent "${cfg.router.default_agent}" is not a routable agent`);
  }
  let overlapFound = false;
  for (let i = 0; i < routable.length; i++) {
    for (let j = i + 1; j < routable.length; j++) {
      const a = routable[i]!;
      const b = routable[j]!;
      const score = descriptionOverlap(a.manifest.description, b.manifest.description);
      if (score >= cfg.router.description_overlap_warn) {
        overlapFound = true;
        warnings++;
        out(
          `  ${WARN()} "${a.manifest.id}" and "${b.manifest.id}" have similar descriptions ` +
            `(${score.toFixed(2)}). The classifier sees only these; make each say what it ` +
            `does NOT handle.`,
        );
      }
    }
  }
  if (!overlapFound) out(`  ${OK()} agent descriptions are distinct`);
  out();

  const capsDefault = await app.pool.capabilitiesFor("default");
  if (capsDefault.reachable && !capsDefault.jsonSchema) {
    out(
      `${WARN()} the default role does not support constrained JSON; the router will use ` +
        `the prompted-JSON fallback.`,
    );
  }

  await app.close();

  if (problems) {
    out(`${BAD()} ${problems} problem(s), ${warnings} warning(s)`);
    return 1;
  }
  out(`${OK()} no problems, ${warnings} warning(s)`);
  return 0;
}

async function agentsCommand(args: Args): Promise<number> {
  const app = buildApp(args);
  await app.init({ probe: false, connectMcp: true });
  const snapshot = app.registry.current();

  if (args.json) {
    out(
      JSON.stringify(
        {
          agents: snapshot.agents.map((a) => ({
            id: a.manifest.id,
            available: a.available,
            reason: a.unavailableReason,
            tools: app.tools.specsFor(a).map((t) => t.name),
            manifest: a.manifest,
          })),
          errors: snapshot.errors,
        },
        null,
        2,
      ),
    );
  } else {
    for (const agent of snapshot.agents) {
      const tools = app.tools.specsFor(agent).map((t) => t.name);
      out(
        `${agent.available ? OK() : WARN()} ${color(agent.manifest.id, "bold")}  ` +
          `${color(agent.manifest.name, "dim")}`,
      );
      out(`   role=${agent.manifest.role}  file=${agent.file}`);
      out(`   tools: ${tools.length ? tools.join(", ") : color("(none)", "dim")}`);
      if (!agent.available) out(`   ${color(agent.unavailableReason ?? "", "yellow")}`);
      out();
    }
    for (const err of snapshot.errors) out(`${BAD()} ${err.message}`);
  }

  await app.close();
  return snapshot.errors.length ? 1 : 0;
}

async function routeCommand(args: Args): Promise<number> {
  const message = args.positional.join(" ").trim();
  if (!message) {
    out("usage: conduit route \"<message>\"");
    return 2;
  }
  const app = buildApp(args);
  await app.init({ probe: true, connectMcp: false });

  const { parseExplicitMention, scoreDeterministic } = await import("../router/deterministic.js");
  const mention = parseExplicitMention(message);
  const text = mention?.rest ?? message;
  const routable = app.registry.routable();

  out(color("Stage 1 - explicit", "bold"));
  out(
    mention
      ? `  @${mention.agentId} -> ${app.registry.get(mention.agentId) ? OK() : BAD()}`
      : `  ${color("no @mention", "dim")}`,
  );

  out(color("Stage 2 - sticky", "bold"));
  out(`  ${color("dry run has no thread; stickiness is not evaluated", "dim")}`);

  out(color("Stage 3 - deterministic", "bold"));
  const hits = scoreDeterministic(text, routable);
  if (!hits.length) out(`  ${color("no keyword or pattern matched", "dim")}`);
  for (const hit of hits) {
    out(
      `  ${hit.agentId}  matches=${hit.matches} priority=${hit.priority} ` +
        `longest=${hit.longestMatch}  ${color(hit.matched.join(", "), "dim")}`,
    );
  }

  // The dry run builds its own router with no thread store, so stage 2 cannot
  // fire and the printed decision reflects stages 1, 3, 4, and 5 only.
  const router = new ConduitRouter({
    registry: app.registry,
    pool: app.pool,
    threads: null,
    config: app.config,
    logger: app.logger,
  });
  out(color("Stage 4 - classifier", "bold"));
  const decision = await router.route({
    message: text,
    recentTurns: [],
    threadId: null,
    ...(mention ? { mentionedAgentId: mention.agentId } : {}),
    span: noopTrace.root,
  });
  out(`  ${color("see classifier detail in the decision below", "dim")}`);

  out(color("\nDecision", "bold"));
  out(`  agent:      ${color(decision.agentId, "cyan")}`);
  out(`  stage:      ${decision.stage}`);
  out(`  confidence: ${decision.confidence.toFixed(2)}`);
  if (decision.reasoning) out(`  reasoning:  ${decision.reasoning}`);
  if (decision.candidates?.length) {
    out(`  candidates: ${decision.candidates.map((c) => `${c.agentId}=${c.score}`).join(", ")}`);
  }

  await app.close();
  return 0;
}

function durationOf(span: SpanRow): string {
  if (!span.ended_at) return color("running", "yellow");
  return `${span.ended_at - span.started_at}ms`;
}

function summarize(span: SpanRow): string {
  const a = span.attrs;
  switch (span.type) {
    case "route":
      return `stage=${a.stage} agent=${a.agent} confidence=${a.confidence}`;
    case "model_call":
      return `role=${a.role} finish=${a.finish_reason} tokens=${a.prompt_tokens ?? "?"}/${a.completion_tokens ?? "?"}`;
    case "tool_call":
      return `${a.ok === false ? color("failed", "red") : "ok"} ${String(a.result_preview ?? "").slice(0, 80)}`;
    case "handoff":
      return `${a.from} -> ${a.to}`;
    case "memory":
      return `hits=${a.hits ?? a.id ?? ""}`;
    case "agent":
      return `depth=${a.depth} turns=${a.tool_turns ?? 0} finish=${a.finish_reason ?? "?"}`;
    default:
      return "";
  }
}

async function traceCommand(args: Args): Promise<number> {
  const app = buildApp(args);
  const id = args.last ? app.traces.latestTrace()?.id : args.positional[0];
  if (!id) {
    out(args.last ? "no traces recorded yet" : 'usage: conduit trace <id> | conduit trace --last');
    await app.close();
    return 1;
  }
  const trace = app.traces.getTrace(id);
  if (!trace) {
    out(`no trace with id "${id}"`);
    await app.close();
    return 1;
  }
  const spans = app.traces.spans(trace.id);

  if (args.json) {
    out(JSON.stringify({ trace, spans }, null, 2));
    await app.close();
    return 0;
  }

  const total = trace.ended_at ? trace.ended_at - trace.started_at : null;
  out(
    `${color(trace.id, "bold")}  ${new Date(trace.started_at).toISOString()}  ` +
      `${total !== null ? `${total}ms` : color("running", "yellow")}  ` +
      `${trace.status === "ok" ? OK() : BAD()}`,
  );
  out(
    `  model=${trace.model_field ?? "-"}  thread=${trace.thread_id ?? "-"}  ` +
      `final_agent=${trace.final_agent ?? "-"}`,
  );
  if (trace.error) out(`  ${color(trace.error, "red")}`);
  out();

  const byParent = new Map<string | null, SpanRow[]>();
  for (const span of spans) {
    const list = byParent.get(span.parent_id) ?? [];
    list.push(span);
    byParent.set(span.parent_id, list);
  }

  const walk = (parent: string | null, depth: number): void => {
    for (const span of byParent.get(parent) ?? []) {
      const indent = "  ".repeat(depth);
      const marker = span.status === "error" ? color("x", "red") : color("-", "dim");
      out(
        `${indent}${marker} ${color(span.type, "blue")} ${span.name} ` +
          `${color(durationOf(span), "dim")}  ${summarize(span)}`,
      );
      if (span.status === "error" && span.attrs.error) {
        out(`${indent}    ${color(String(span.attrs.error), "red")}`);
      }
      walk(span.id, depth + 1);
    }
  };
  walk(null, 0);

  await app.close();
  return 0;
}

async function tracesCommand(args: Args): Promise<number> {
  const app = buildApp(args);
  const traces = app.traces.listTraces(args.limit);
  if (args.json) {
    out(JSON.stringify(traces, null, 2));
  } else if (!traces.length) {
    out("no traces recorded yet");
  } else {
    for (const t of traces) {
      const duration = t.ended_at ? `${t.ended_at - t.started_at}ms` : "running";
      out(
        `${t.status === "ok" ? OK() : BAD()} ${color(t.id, "bold")} ` +
          `${new Date(t.started_at).toISOString()} ${duration.padStart(8)} ` +
          `${(t.final_agent ?? "-").padEnd(10)} ${t.model_field ?? ""}`,
      );
    }
  }
  await app.close();
  return 0;
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  if (!args.command || args.command === "help") {
    out(USAGE);
    process.exit(args.command ? 0 : 2);
  }

  try {
    let code = 0;
    switch (args.command) {
      case "doctor":
        code = await doctor(args);
        break;
      case "agents":
        code = await agentsCommand(args);
        break;
      case "route":
        code = await routeCommand(args);
        break;
      case "trace":
        code = await traceCommand(args);
        break;
      case "traces":
        code = await tracesCommand(args);
        break;
      default:
        out(`unknown command "${args.command}"\n`);
        out(USAGE);
        code = 2;
    }
    process.exit(code);
  } catch (err) {
    if (err instanceof ConfigError) {
      out(`${BAD()} ${err.message}`);
      process.exit(78);
    }
    out(`${BAD()} ${(err as Error).stack ?? err}`);
    process.exit(1);
  }
}

void main();
