import type { FastifyInstance } from "fastify";
import type { App } from "../app.js";
import { RAW_SUFFIX } from "./routes.chat.js";

/**
 * `GET /v1/models`.
 *
 * Every agent appears here, which is why the OpenAI protocol was chosen: in any
 * OpenAI-compatible chat UI the whole roster shows up in the model dropdown, so
 * a user can either let the router decide or pick an agent explicitly, with no
 * custom UI work.
 */
export function registerModelRoutes(server: FastifyInstance, app: App): void {
  server.get("/v1/models", async () => {
    const prefix = app.modelPrefix();
    const created = Math.floor(Date.now() / 1000);

    const entries = [
      {
        id: prefix,
        object: "model",
        created,
        owned_by: prefix,
        description: "Automatic routing: picks the best-suited agent for each message.",
      },
      {
        id: `${prefix}:${RAW_SUFFIX}`,
        object: "model",
        created,
        owned_by: prefix,
        description: "Passthrough to the default role with no agent and no system prompt.",
      },
      ...app.registry
        .routable()
        .map((agent) => ({
          id: `${prefix}:${agent.manifest.id}`,
          object: "model",
          created,
          owned_by: prefix,
          name: agent.manifest.name,
          description: agent.manifest.description,
        })),
    ];

    return { object: "list", data: entries };
  });
}
