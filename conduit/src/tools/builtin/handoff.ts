import type { ToolSpec } from "../../providers/types.js";
import type { BuiltinTool, ToolContext } from "../registry.js";

/**
 * The tool that makes this an orchestrator rather than a router.
 *
 * The calling agent's turn continues: the target runs as a sub-run with `task`
 * as its user message and `context` as additional system context, and its final
 * text comes back as this tool's result for the caller to synthesize.
 *
 * Every constraint below is enforced in code, not in prompts.
 */

export const HANDOFF = "handoff";

const spec: ToolSpec = {
  name: HANDOFF,
  description:
    "Delegate one self-contained sub-task to a specialist agent and receive its answer as the " +
    "result of this call. Use it when the sub-task needs tools or knowledge you do not have. " +
    "Ask for exactly what you need; you remain responsible for the final answer.",
  parameters: {
    type: "object",
    properties: {
      agent_id: { type: "string", description: "Id of the agent to delegate to." },
      task: {
        type: "string",
        description: "The sub-task, written as a complete standalone instruction.",
      },
      context: {
        type: "string",
        description: "Optional background the specialist needs but cannot infer.",
      },
    },
    required: ["agent_id", "task"],
    additionalProperties: false,
  },
};

export class HandoffRefused extends Error {}

/**
 * Validates a proposed handoff against depth, permission, and cycle rules.
 * Returns null when the handoff is allowed, or the refusal text otherwise.
 */
export function checkHandoff(opts: {
  fromId: string;
  targetId: string;
  target: { manifest: { id: string; enabled: boolean; handoff: { canReceive: boolean } } } | null;
  fromCanInitiate: boolean;
  depth: number;
  maxDepth: number;
  callStack: string[];
}): string | null {
  if (!opts.fromCanInitiate) {
    return `Agent "${opts.fromId}" is not permitted to initiate handoffs.`;
  }
  // Depth counts agent runs: the top-level agent is depth 0, so a handoff is
  // only allowed while the run it creates stays below maxDepth.
  if (opts.depth + 1 >= opts.maxDepth) {
    return `Handoff depth limit of ${opts.maxDepth} reached; answer with what you have.`;
  }
  if (!opts.target) {
    return `No agent with id "${opts.targetId}" exists.`;
  }
  if (!opts.target.manifest.enabled) {
    return `Agent "${opts.targetId}" is disabled.`;
  }
  if (!opts.target.manifest.handoff.canReceive) {
    return `Agent "${opts.targetId}" does not accept handoffs.`;
  }
  if (opts.callStack.includes(opts.targetId)) {
    return `Agent "${opts.targetId}" is already handling this request; handing off to it would cycle.`;
  }
  return null;
}

export function handoffTool(): BuiltinTool {
  return {
    spec,
    availableFor: (agent) => agent.manifest.handoff.canInitiate,
    async run(args: Record<string, unknown>, ctx: ToolContext) {
      const targetId = typeof args.agent_id === "string" ? args.agent_id.trim() : "";
      const task = typeof args.task === "string" ? args.task.trim() : "";
      if (!targetId || !task) {
        return { ok: false, text: "handoff requires both `agent_id` and `task`." };
      }
      if (!ctx.handoff) {
        return { ok: false, text: "Handoff is not available in this run." };
      }
      const context = typeof args.context === "string" ? args.context : undefined;
      const result = await ctx.handoff({ targetId, task, ...(context ? { context } : {}) });
      return { ok: result.ok, text: result.text };
    },
  };
}
