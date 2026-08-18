import Fastify, { type FastifyBaseLogger, type FastifyInstance } from "fastify";
import { timingSafeEqual } from "node:crypto";
import type { App } from "../app.js";
import { registerAdminRoutes } from "./routes.admin.js";
import { registerChatRoutes } from "./routes.chat.js";
import { registerModelRoutes } from "./routes.models.js";
import { errorBody } from "./sse.js";

/**
 * The HTTP surface.
 *
 * v1 has no auth by default and binds to the LAN. A bearer-token option is
 * implemented and disabled unless the config turns it on.
 */

const PUBLIC_PATHS = new Set(["/healthz"]);

function constantTimeEquals(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

export function createServer(app: App): FastifyInstance {
  const cfg = app.config();

  const server = Fastify({
    // pino's Logger and Fastify's FastifyBaseLogger are structurally the same
    // logger; the cast keeps the instance at Fastify's default generic types.
    loggerInstance: app.logger as unknown as FastifyBaseLogger,
    bodyLimit: cfg.gateway.body_limit_bytes,
    // Streaming responses can outlive the default keep-alive window.
    keepAliveTimeout: Math.max(72_000, cfg.gateway.request_timeout_ms),
    requestTimeout: 0,
  });

  // Browser-based chat UIs are commonly served from a different origin on the
  // same LAN, so permissive CORS is the useful default for a single-user system.
  server.addHook("onRequest", async (request, reply) => {
    reply.header("access-control-allow-origin", request.headers.origin ?? "*");
    reply.header("access-control-allow-headers", "*");
    reply.header("access-control-allow-methods", "GET, POST, OPTIONS");
    reply.header("access-control-expose-headers", "x-conduit-trace, x-conduit-thread");
  });

  server.options("/*", async (_request, reply) => reply.code(204).send());

  server.addHook("onRequest", async (request, reply) => {
    const auth = app.config().gateway.auth;
    if (!auth.enabled || PUBLIC_PATHS.has(request.url.split("?")[0] ?? "")) return;
    const header = request.headers.authorization ?? "";
    const token = header.startsWith("Bearer ") ? header.slice(7) : "";
    if (!token || !constantTimeEquals(token, auth.token)) {
      reply
        .code(401)
        .send(errorBody("Missing or invalid bearer token.", "invalid_request_error", "unauthorized"));
    }
  });

  server.setNotFoundHandler((request, reply) => {
    reply
      .code(404)
      .send(
        errorBody(
          `No route ${request.method} ${request.url}. This server speaks the OpenAI chat API at /v1/chat/completions.`,
          "invalid_request_error",
          "not_found",
        ),
      );
  });

  server.setErrorHandler((error: Error & { statusCode?: number }, _request, reply) => {
    app.logger.error({ err: error }, "unhandled request error");
    const status = error.statusCode && error.statusCode >= 400 ? error.statusCode : 500;
    if (!reply.raw.headersSent) {
      reply.code(status).send(errorBody(error.message, status >= 500 ? "server_error" : "invalid_request_error"));
    }
  });

  registerChatRoutes(server, app);
  registerModelRoutes(server, app);
  registerAdminRoutes(server, app);

  return server;
}

export async function startServer(app: App): Promise<FastifyInstance> {
  const server = createServer(app);
  const cfg = app.config();
  await server.listen({ host: cfg.gateway.host, port: cfg.gateway.port });
  return server;
}
