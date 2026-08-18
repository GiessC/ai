import type { FastifyInstance } from "fastify";
import type { App } from "../app.js";
import { errorBody } from "./sse.js";

/**
 * Conduit-native endpoints. Not part of the OpenAI protocol; these exist for
 * diagnosing the registry, the provider pool, and individual requests.
 */
export function registerAdminRoutes(server: FastifyInstance, app: App): void {
  /** Liveness, plus per-role reachability and cached capabilities. */
  server.get("/healthz", async (_request, reply) => {
    const roles = await app.pool.status();
    const defaultRole = roles.find((r) => r.role === "default");
    const ok = Boolean(defaultRole?.reachable);
    const snapshot = app.registry.current();

    reply.code(ok ? 200 : 503);
    return {
      ok,
      // The service is up either way; `ok` reports whether it can answer.
      status: ok ? "healthy" : "degraded",
      uptime_s: Math.round(process.uptime()),
      agents: {
        loaded: snapshot.agents.length,
        routable: app.registry.routable().length,
        errors: snapshot.errors.length,
      },
      mcp: app.tools.mcpStates().map((s) => ({
        id: s.id,
        connected: s.connected,
        tools: s.tools.length,
        error: s.error,
      })),
      roles: roles.map((role) => ({
        role: role.role,
        reachable: role.reachable,
        endpoints: role.endpoints.map((ep) => ({
          url: ep.url,
          model: ep.model,
          reachable: ep.reachable,
          capabilities: {
            tool_calls: ep.capabilities.toolCalls,
            json_schema: ep.capabilities.jsonSchema,
            streaming: ep.capabilities.streaming,
            context_length: ep.capabilities.contextLength,
            probed_at: ep.capabilities.probedAt || null,
            detail: ep.capabilities.detail ?? null,
          },
        })),
      })),
    };
  });

  /** Full agent manifests exactly as loaded, for debugging the registry. */
  server.get("/v1/agents", async () => {
    const snapshot = app.registry.current();
    return {
      loaded_at: snapshot.loadedAt,
      agents: snapshot.agents.map((agent) => ({
        id: agent.manifest.id,
        file: agent.file,
        available: agent.available,
        unavailable_reason: agent.unavailableReason,
        tools_resolved: app.tools.specsFor(agent).map((t) => t.name),
        tools_unresolved: app.tools.unresolvedPatternsFor(agent),
        system_prompt_chars: agent.systemPrompt.length,
        manifest: agent.manifest,
      })),
      errors: snapshot.errors,
    };
  });

  server.post("/v1/agents/reload", async () => {
    const snapshot = app.registry.load();
    await app.refreshAvailability();
    return {
      reloaded: true,
      agents: snapshot.agents.length,
      routable: app.registry.routable().length,
      errors: snapshot.errors,
    };
  });

  /** Re-reads config so a role can be repointed without a restart. */
  server.post("/v1/config/reload", async (_request, reply) => {
    try {
      await app.reloadConfig();
      return { reloaded: true, roles: app.pool.roleNames() };
    } catch (err) {
      reply.code(400);
      return errorBody((err as Error).message, "invalid_request_error", "config_invalid");
    }
  });

  server.get("/v1/traces", async (request) => {
    const query = request.query as { limit?: string };
    const limit = query.limit ? Number(query.limit) : 25;
    return {
      traces: app.traces.listTraces(Number.isFinite(limit) ? limit : 25).map((t) => ({
        ...t,
        duration_ms: t.ended_at ? t.ended_at - t.started_at : null,
      })),
    };
  });

  server.get("/v1/traces/:traceId", async (request, reply) => {
    const { traceId } = request.params as { traceId: string };
    const id = traceId === "last" ? (app.traces.latestTrace()?.id ?? "") : traceId;
    const trace = id ? app.traces.getTrace(id) : null;
    if (!trace) {
      reply.code(404);
      return errorBody(`No trace with id "${traceId}".`, "invalid_request_error", "not_found");
    }
    return { trace, spans: app.traces.spans(trace.id) };
  });
}
