import { loadConfig, modelPrefix, resolveFromConfig, type Config, type LoadedConfig } from "./config.js";
import { DispatcherRegistry, type DispatchDeps } from "./dispatch/index.js";
import { RawDispatcher } from "./dispatch/raw.js";
import { SingleAgentDispatcher } from "./dispatch/single.js";
import { createLogger, type Logger } from "./observability/log.js";
import { Tracer } from "./observability/tracer.js";
import { ProviderPool } from "./providers/pool.js";
import { AgentRegistry } from "./registry/loader.js";
import type { LoadedAgent } from "./registry/schema.js";
import { ConduitRouter } from "./router/index.js";
import { openDb, type Db } from "./store/db.js";
import { MemoryStore } from "./store/memory.js";
import { ThreadStore } from "./store/threads.js";
import { TraceStore } from "./store/traces.js";
import { McpHost } from "./tools/mcp.js";
import { ToolRegistry } from "./tools/registry.js";

/**
 * Process wiring.
 *
 * Everything is constructed once here and shared by the HTTP server and the CLI,
 * so `conduit doctor` diagnoses exactly the system the server would run.
 */

export interface App {
  loaded: LoadedConfig;
  config: () => Config;
  modelPrefix: () => string;
  logger: Logger;
  db: Db;
  threads: ThreadStore;
  memory: MemoryStore;
  traces: TraceStore;
  tracer: Tracer;
  pool: ProviderPool;
  registry: AgentRegistry;
  mcp: McpHost;
  tools: ToolRegistry;
  dispatchers: DispatcherRegistry;
  /** Probes endpoints, connects MCP servers, loads agents, computes availability. */
  init(opts?: { probe?: boolean; connectMcp?: boolean }): Promise<void>;
  /** Re-reads the config file and repoints roles without a restart. */
  reloadConfig(): Promise<void>;
  refreshAvailability(): Promise<void>;
  close(): Promise<void>;
}

export interface CreateAppOptions {
  configPath?: string;
  /** Overrides the database path; used by tests. */
  dbPath?: string;
  logger?: Logger;
}

export function createApp(opts: CreateAppOptions = {}): App {
  let loaded = loadConfig(opts.configPath);
  const config = () => loaded.config;

  const logger =
    opts.logger ??
    createLogger({ level: loaded.config.logging.level, pretty: loaded.config.logging.pretty });

  const dbPath = opts.dbPath ?? resolveFromConfig(loaded, loaded.config.store.path);
  const db = openDb({ path: dbPath, logger });

  const threads = new ThreadStore(db);
  const memory = new MemoryStore(db);
  const traces = new TraceStore(db);
  const tracer = new Tracer(traces);

  const pool = new ProviderPool({ getConfig: config, logger });

  const registry = new AgentRegistry({
    dir: resolveFromConfig(loaded, loaded.config.registry.dir),
    promptsDir: resolveFromConfig(loaded, loaded.config.registry.prompts_dir),
    baseDir: loaded.baseDir,
    watch: loaded.config.registry.watch,
    debounceMs: loaded.config.registry.debounce_ms,
    logger,
  });

  let mcp = new McpHost(loaded.config.mcp.servers, logger);
  const tools = new ToolRegistry({
    mcp: () => mcp,
    memory,
    config,
    logger,
  });

  const router = new ConduitRouter({ registry, pool, threads, config, logger });

  const deps: DispatchDeps = {
    config,
    registry,
    router,
    pool,
    tools,
    threads,
    memory,
    logger,
  };

  const dispatchers = new DispatcherRegistry();
  dispatchers.register(new SingleAgentDispatcher(deps));
  dispatchers.register(new RawDispatcher(deps));

  /**
   * An agent is unavailable when the deployment cannot actually run it. A role
   * that is merely unreachable does not count: that is a degraded request (503),
   * not a broken manifest, and hiding agents whenever a backend blinks would be
   * worse than answering with an error.
   */
  const evaluateAvailability = (agent: LoadedAgent): string | null => {
    const role = agent.manifest.role;
    if (!pool.hasRole(role)) {
      return `role "${role}" is not declared in config`;
    }
    if (agent.manifest.tools.allow.length) {
      const caps = pool.peekCapabilities(role);
      if (caps.reachable && !caps.toolCalls) {
        return `role "${role}" does not support tool calls, and this agent requires tools`;
      }
    }
    return null;
  };

  const refreshAvailability = async (): Promise<void> => {
    registry.applyAvailability(evaluateAvailability);
  };

  registry.on("reload", () => {
    void refreshAvailability();
  });

  return {
    // Getters, so a config reload is visible to everything holding the app.
    get loaded() {
      return loaded;
    },
    config,
    modelPrefix: () => modelPrefix(loaded.config),
    logger,
    db,
    threads,
    memory,
    traces,
    tracer,
    pool,
    registry,
    get mcp() {
      return mcp;
    },
    tools,
    dispatchers,

    async init(initOpts = {}) {
      const { probe = config().providers.probe_on_boot, connectMcp = true } = initOpts;
      registry.load();
      const jobs: Promise<unknown>[] = [];
      if (probe) jobs.push(pool.probeAll());
      if (connectMcp) jobs.push(mcp.connectAll());
      await Promise.all(jobs);
      await refreshAvailability();
      registry.startWatching();

      const retentionDays = config().store.trace_retention_days;
      if (retentionDays > 0) {
        const pruned = traces.prune(retentionDays * 24 * 60 * 60 * 1000);
        if (pruned) logger.info({ pruned }, "pruned expired traces");
      }
    },

    async reloadConfig() {
      const next = loadConfig(opts.configPath);
      loaded = next;
      pool.invalidateCapabilities();
      await mcp.close();
      mcp = new McpHost(next.config.mcp.servers, logger);
      registry.load();
      await Promise.all([pool.probeAll(true), mcp.connectAll(true)]);
      await refreshAvailability();
      logger.info("configuration reloaded");
    },

    refreshAvailability,

    async close() {
      await registry.stop();
      await mcp.close();
      db.close();
    },
  };
}
