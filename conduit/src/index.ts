import { createApp } from "./app.js";
import { ConfigError } from "./config.js";
import { startServer } from "./gateway/server.js";

/** Entrypoint: wire the process, start the server, shut down cleanly. */
async function main(): Promise<void> {
  let app;
  try {
    app = createApp();
  } catch (err) {
    if (err instanceof ConfigError) {
      process.stderr.write(`${err.message}\n`);
      process.exit(78); // EX_CONFIG
    }
    throw err;
  }

  await app.init();

  const roles = await app.pool.status();
  for (const role of roles) {
    app.logger[role.reachable ? "info" : "warn"](
      {
        role: role.role,
        endpoints: role.endpoints.map((e) => ({
          url: e.url,
          model: e.model,
          reachable: e.reachable,
          tool_calls: e.capabilities.toolCalls,
          json_schema: e.capabilities.jsonSchema,
          streaming: e.capabilities.streaming,
          context_length: e.capabilities.contextLength,
        })),
      },
      role.reachable ? "role ready" : "role has no reachable endpoint",
    );
  }

  const server = await startServer(app);
  const cfg = app.config();
  app.logger.info(
    { host: cfg.gateway.host, port: cfg.gateway.port, prefix: app.modelPrefix() },
    "conduit listening",
  );

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    app.logger.info({ signal }, "shutting down");
    try {
      await server.close();
      await app.close();
    } catch (err) {
      app.logger.error({ err }, "error during shutdown");
    } finally {
      process.exit(0);
    }
  };

  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  process.on("unhandledRejection", (reason) => {
    app.logger.error({ reason }, "unhandled rejection");
  });
}

main().catch((err) => {
  process.stderr.write(`conduit failed to start: ${err?.stack ?? err}\n`);
  process.exit(1);
});
