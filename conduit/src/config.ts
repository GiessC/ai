import { readFileSync, existsSync } from "node:fs";
import { resolve, dirname, isAbsolute } from "node:path";
import { parse as parseYaml } from "yaml";
import { z } from "zod";

/**
 * Configuration loading and validation.
 *
 * The only two role names this file (or any other file in src/) is permitted to
 * know about are "default" and "fast". Every other role name reaches the code as
 * an opaque string key from this file.
 */

export const REQUIRED_ROLES = ["default", "fast"] as const;
export type RequiredRole = (typeof REQUIRED_ROLES)[number];

/** Free-form role name declared in config. */
export type RoleName = string;

const EndpointSchema = z.object({
  /** Base URL of an OpenAI-compatible server, with or without a trailing /v1. */
  url: z.string().min(1),
  model: z.string().min(1),
  apiKey: z.string().optional().default(""),
  /** Optional per-endpoint label used in diagnostics. */
  label: z.string().optional(),
  /** Extra headers sent with every request to this endpoint. */
  headers: z.record(z.string(), z.string()).optional().prefault({}),
  /** Per-request timeout for this endpoint; falls back to gateway.request_timeout_ms. */
  timeout_ms: z.number().int().positive().optional(),
});

const RoleSchema = z.object({
  endpoints: z.array(EndpointSchema).min(1),
});

const McpServerSchema = z.object({
  id: z
    .string()
    .regex(/^[a-z0-9][a-z0-9_-]*$/, "mcp server id must be a lowercase slug"),
  enabled: z.boolean().default(true),
  transport: z.enum(["stdio", "http"]).default("stdio"),
  // stdio
  command: z.string().optional(),
  args: z.array(z.string()).default([]),
  env: z.record(z.string(), z.string()).prefault({}),
  cwd: z.string().optional(),
  // http
  url: z.string().optional(),
  headers: z.record(z.string(), z.string()).prefault({}),
  // shared
  connect_timeout_ms: z.number().int().positive().default(20_000),
  call_timeout_ms: z.number().int().positive().default(60_000),
});

export const ConfigSchema = z
  .object({
    /** Brand name. Also the default model prefix clients type. */
    name: z
      .string()
      .regex(/^[a-z0-9][a-z0-9_-]*$/, "name must be a lowercase slug")
      .default("conduit"),

    gateway: z
      .object({
        host: z.string().default("0.0.0.0"),
        // 0 asks the OS for any free port, which is how tests bind.
        port: z.number().int().min(0).max(65535).default(8080),
        /** Total wall-clock budget for one client request. */
        request_timeout_ms: z.number().int().positive().default(180_000),
        status_events: z.enum(["off", "inline", "reasoning"]).default("inline"),
        /** Overrides `name` as the model-field prefix if set. */
        model_prefix: z.string().optional(),
        body_limit_bytes: z.number().int().positive().default(8 * 1024 * 1024),
        auth: z
          .object({
            enabled: z.boolean().default(false),
            token: z.string().default(""),
          })
          .prefault({}),
      })
      .prefault({}),

    providers: z
      .object({
        capability_ttl_ms: z.number().int().positive().default(600_000),
        /** Context length assumed when an endpoint will not report one. */
        assumed_context: z.number().int().positive().default(8192),
        probe_timeout_ms: z.number().int().positive().default(8_000),
        /** Probe endpoints during boot rather than lazily on first use. */
        probe_on_boot: z.boolean().default(true),
      })
      .prefault({}),

    roles: z.record(z.string(), RoleSchema),

    router: z
      .object({
        enabled: z.boolean().default(true),
        default_agent: z.string().default("general"),
        min_confidence: z.number().min(0).max(1).default(0.55),
        sticky_turns: z.number().int().min(0).default(6),
        classifier_timeout_ms: z.number().int().positive().default(15_000),
        /** Warn in `doctor` above this many enabled agents. */
        max_agents_warn: z.number().int().positive().default(8),
        /** Warn in `doctor` when two descriptions are at least this similar. */
        description_overlap_warn: z.number().min(0).max(1).default(0.6),
      })
      .prefault({}),

    agent: z
      .object({
        /** Absolute token budget for assembled context. Null derives it from the endpoint. */
        context_budget_tokens: z.number().int().positive().nullable().default(null),
        /** Fraction of the resolved context length used when the budget is derived. */
        context_budget_ratio: z.number().min(0.1).max(0.95).default(0.7),
        default_max_tool_turns: z.number().int().positive().default(8),
        default_timeout_ms: z.number().int().positive().default(120_000),
        /** Depth limit for handoff chains. 2 means one sub-agent, which cannot hand off again. */
        max_handoff_depth: z.number().int().min(1).default(2),
      })
      .prefault({}),

    memory: z
      .object({
        auto_inject_k: z.number().int().min(0).default(3),
        max_fact_chars: z.number().int().positive().default(2000),
      })
      .prefault({}),

    store: z
      .object({
        path: z.string().default("./data/conduit.db"),
        /** Traces older than this are pruned at boot. 0 disables pruning. */
        trace_retention_days: z.number().int().min(0).default(30),
      })
      .prefault({}),

    registry: z
      .object({
        dir: z.string().default("./agents"),
        prompts_dir: z.string().default("./prompts"),
        watch: z.boolean().default(true),
        debounce_ms: z.number().int().min(0).default(300),
      })
      .prefault({}),

    mcp: z
      .object({
        servers: z.array(McpServerSchema).default([]),
      })
      .prefault({}),

    logging: z
      .object({
        level: z
          .enum(["trace", "debug", "info", "warn", "error", "fatal", "silent"])
          .default("info"),
        pretty: z.boolean().default(false),
      })
      .prefault({}),
  })
  .superRefine((cfg, ctx) => {
    for (const role of REQUIRED_ROLES) {
      if (!cfg.roles[role]) {
        ctx.addIssue({
          code: "custom",
          path: ["roles", role],
          message:
            `required role "${role}" is not declared. Every deployment must declare ` +
            `both required roles (${REQUIRED_ROLES.join(", ")}); they may point at the ` +
            `same endpoint.`,
        });
      }
    }
    for (const [roleName, role] of Object.entries(cfg.roles)) {
      role.endpoints.forEach((ep, i) => {
        if (!/^https?:\/\//i.test(ep.url)) {
          ctx.addIssue({
            code: "custom",
            path: ["roles", roleName, "endpoints", i, "url"],
            message: `endpoint url must start with http:// or https:// (got ${JSON.stringify(ep.url)}). ` +
              `Unresolved \${ENV} placeholders show up here when the variable is unset.`,
          });
        }
      });
    }
    for (const server of cfg.mcp.servers) {
      if (server.transport === "stdio" && !server.command) {
        ctx.addIssue({
          code: "custom",
          path: ["mcp", "servers"],
          message: `mcp server "${server.id}" uses the stdio transport and must set "command"`,
        });
      }
      if (server.transport === "http" && !server.url) {
        ctx.addIssue({
          code: "custom",
          path: ["mcp", "servers"],
          message: `mcp server "${server.id}" uses the http transport and must set "url"`,
        });
      }
    }
    if (cfg.gateway.auth.enabled && !cfg.gateway.auth.token) {
      ctx.addIssue({
        code: "custom",
        path: ["gateway", "auth", "token"],
        message: "auth is enabled but no token resolved",
      });
    }
  });

export type Config = z.infer<typeof ConfigSchema>;
export type EndpointConfig = z.infer<typeof EndpointSchema>;
export type RoleConfig = z.infer<typeof RoleSchema>;
export type McpServerConfig = z.infer<typeof McpServerSchema>;

/** Config plus everything derived from where it was loaded from. */
export interface LoadedConfig {
  config: Config;
  /** Absolute path of the config file, or null when built from an object. */
  path: string | null;
  /** Directory all relative paths in the config resolve against. */
  baseDir: string;
  /** Names of `${VAR}` references that had no value and no default. */
  unresolved: string[];
}

const ENV_REF = /\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}/g;

/**
 * Substitutes `${VAR}` and `${VAR:-fallback}` from the environment.
 * Unresolved references without a default are left verbatim and reported so the
 * error message can name them instead of failing on a nonsense URL.
 */
export function interpolate(
  value: unknown,
  env: NodeJS.ProcessEnv,
  unresolved: string[] = [],
): unknown {
  if (typeof value === "string") {
    return value.replace(ENV_REF, (whole, name: string, fallback?: string) => {
      const found = env[name];
      if (found !== undefined && found !== "") return found;
      if (fallback !== undefined) return fallback;
      if (!unresolved.includes(name)) unresolved.push(name);
      return whole;
    });
  }
  if (Array.isArray(value)) return value.map((v) => interpolate(v, env, unresolved));
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = interpolate(v, env, unresolved);
    }
    return out;
  }
  return value;
}

/**
 * A small set of environment variables may override config after interpolation.
 * These exist so a container can be retargeted without editing a mounted file.
 */
function applyEnvOverlay(raw: Record<string, unknown>, env: NodeJS.ProcessEnv): void {
  const gateway = (raw.gateway ??= {}) as Record<string, unknown>;
  if (env.CONDUIT_HOST) gateway.host = env.CONDUIT_HOST;
  if (env.CONDUIT_PORT) gateway.port = Number(env.CONDUIT_PORT);
  if (env.CONDUIT_STATUS_EVENTS) gateway.status_events = env.CONDUIT_STATUS_EVENTS;
  if (env.CONDUIT_AUTH_TOKEN) {
    const auth = (gateway.auth ??= {}) as Record<string, unknown>;
    auth.enabled = true;
    auth.token = env.CONDUIT_AUTH_TOKEN;
  }
  const store = (raw.store ??= {}) as Record<string, unknown>;
  if (env.CONDUIT_DB_PATH) store.path = env.CONDUIT_DB_PATH;
  const registry = (raw.registry ??= {}) as Record<string, unknown>;
  if (env.CONDUIT_AGENTS_DIR) registry.dir = env.CONDUIT_AGENTS_DIR;
  if (env.CONDUIT_PROMPTS_DIR) registry.prompts_dir = env.CONDUIT_PROMPTS_DIR;
  const logging = (raw.logging ??= {}) as Record<string, unknown>;
  if (env.CONDUIT_LOG_LEVEL) logging.level = env.CONDUIT_LOG_LEVEL;
  if (env.CONDUIT_LOG_PRETTY) logging.pretty = env.CONDUIT_LOG_PRETTY !== "0";
}

export class ConfigError extends Error {
  constructor(
    message: string,
    readonly detail?: unknown,
  ) {
    super(message);
    this.name = "ConfigError";
  }
}

function formatZodError(err: z.ZodError): string {
  return err.issues
    .map((i) => `  - ${i.path.length ? i.path.join(".") : "(root)"}: ${i.message}`)
    .join("\n");
}

/** Validates an already-parsed object. Used by tests and by `loadConfig`. */
export function parseConfig(raw: unknown, baseDir: string, path: string | null = null): LoadedConfig {
  const unresolved: string[] = [];
  const interpolated = interpolate(raw, process.env, unresolved) as Record<string, unknown>;
  applyEnvOverlay(interpolated, process.env);

  const result = ConfigSchema.safeParse(interpolated);
  if (!result.success) {
    const hint = unresolved.length
      ? `\n\nUnset environment variables referenced by the config: ${unresolved.join(", ")}. ` +
        `Copy .env.example to .env and fill them in, or give them a \${VAR:-default}.`
      : "";
    throw new ConfigError(
      `Invalid configuration${path ? ` in ${path}` : ""}:\n${formatZodError(result.error)}${hint}`,
      result.error.issues,
    );
  }
  return { config: result.data, path, baseDir, unresolved };
}

export const DEFAULT_CONFIG_FILENAME = "conduit.config.yaml";

/** Resolves the config path from an explicit argument, the environment, or the cwd. */
export function resolveConfigPath(explicit?: string): string {
  const candidate = explicit ?? process.env.CONDUIT_CONFIG ?? DEFAULT_CONFIG_FILENAME;
  return isAbsolute(candidate) ? candidate : resolve(process.cwd(), candidate);
}

export function loadConfig(explicitPath?: string): LoadedConfig {
  const path = resolveConfigPath(explicitPath);
  if (!existsSync(path)) {
    throw new ConfigError(
      `Config file not found at ${path}. Set CONDUIT_CONFIG or run from a directory ` +
        `containing ${DEFAULT_CONFIG_FILENAME}.`,
    );
  }
  let raw: unknown;
  try {
    raw = parseYaml(readFileSync(path, "utf8"));
  } catch (err) {
    throw new ConfigError(`Could not parse ${path} as YAML: ${(err as Error).message}`);
  }
  if (raw === null || typeof raw !== "object") {
    throw new ConfigError(`${path} did not contain a YAML mapping`);
  }
  return parseConfig(raw, dirname(path), path);
}

/** Resolves a config-relative path against the config file's directory. */
export function resolveFromConfig(loaded: LoadedConfig, p: string): string {
  return isAbsolute(p) ? p : resolve(loaded.baseDir, p);
}

/** The prefix clients type in the `model` field, e.g. "conduit" in "conduit:coder". */
export function modelPrefix(config: Config): string {
  return config.gateway.model_prefix ?? config.name;
}
