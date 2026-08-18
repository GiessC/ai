import type { ToolSpec } from "../../providers/types.js";
import type { BuiltinTool, ToolContext } from "../registry.js";

/**
 * The two long-term memory tools. Scoped by the calling agent's `memory.scope`:
 * `shared` reads and writes the common pool, `agent` reads and writes only its
 * own rows, and `none` is offered neither tool.
 */

export const MEMORY_WRITE = "memory__write";
export const MEMORY_SEARCH = "memory__search";

const writeSpec: ToolSpec = {
  name: MEMORY_WRITE,
  description:
    "Record a durable fact worth remembering across conversations (a preference, a decision, " +
    "a stable detail about the user or their systems). Do not use it for transient context.",
  parameters: {
    type: "object",
    properties: {
      fact: { type: "string", description: "One self-contained fact, stated plainly." },
      tags: {
        type: "array",
        items: { type: "string" },
        description: "Optional short labels for later retrieval.",
      },
    },
    required: ["fact"],
    additionalProperties: false,
  },
};

const searchSpec: ToolSpec = {
  name: MEMORY_SEARCH,
  description:
    "Full-text search over previously recorded facts. Use it when the answer may depend on " +
    "something established in an earlier conversation.",
  parameters: {
    type: "object",
    properties: {
      query: { type: "string", description: "Keywords to search for." },
      limit: { type: "integer", minimum: 1, maximum: 25, description: "Max results, default 5." },
    },
    required: ["query"],
    additionalProperties: false,
  },
};

export function memoryTools(): BuiltinTool[] {
  return [
    {
      spec: writeSpec,
      availableFor: (agent) => agent.manifest.memory.scope !== "none",
      async run(args: Record<string, unknown>, ctx: ToolContext) {
        const fact = typeof args.fact === "string" ? args.fact.trim() : "";
        if (!fact) return { ok: false, text: "memory__write requires a non-empty `fact`." };
        const tags = Array.isArray(args.tags) ? args.tags.map(String) : [];
        const stored = ctx.memory.write({
          fact,
          tags,
          scope: ctx.agent.manifest.memory.scope,
          agentId: ctx.agent.manifest.id,
          threadId: ctx.threadId,
          maxChars: ctx.maxFactChars,
        });
        ctx.span.child("memory", MEMORY_WRITE, { scope: stored.scope, tags }).end({ id: stored.id });
        return { ok: true, text: JSON.stringify({ id: stored.id }) };
      },
    },
    {
      spec: searchSpec,
      availableFor: (agent) => agent.manifest.memory.scope !== "none",
      async run(args: Record<string, unknown>, ctx: ToolContext) {
        const query = typeof args.query === "string" ? args.query : "";
        const limit = typeof args.limit === "number" ? args.limit : 5;
        const results = ctx.memory.search({
          query,
          limit,
          scope: ctx.agent.manifest.memory.scope,
          agentId: ctx.agent.manifest.id,
        });
        ctx.span
          .child("memory", MEMORY_SEARCH, { query })
          .end({ hits: results.length });
        return {
          ok: true,
          text: JSON.stringify({
            results: results.map((r) => ({
              id: r.id,
              fact: r.fact,
              tags: r.tags,
              created_at: new Date(r.created_at).toISOString(),
            })),
          }),
        };
      },
    },
  ];
}
