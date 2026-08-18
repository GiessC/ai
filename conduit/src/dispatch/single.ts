import { AgentRunError, runAgent, type AgentRunSummary } from "../agent/run.js";
import type { LoadedAgent } from "../registry/schema.js";
import { RoleUnavailableError, addUsage, emptyUsage, type Usage } from "../providers/types.js";
import { checkHandoff } from "../tools/builtin/handoff.js";
import type { HandoffRequest, ToolResult } from "../tools/registry.js";
import type { DispatchContext, DispatchDeps, DispatchEvent, Dispatcher } from "./index.js";

/**
 * v1 dispatch strategy: route to exactly one agent, which may hand off.
 *
 * Handoff constraints - depth, permission, and cycles - are enforced here in
 * code. A prompt that asks an agent not to recurse is not a constraint.
 */
export class SingleAgentDispatcher implements Dispatcher {
  readonly id = "single";

  constructor(private readonly deps: DispatchDeps) {}

  async *run(ctx: DispatchContext): AsyncIterable<DispatchEvent> {
    const cfg = this.deps.config();
    const routeSpan = ctx.trace.root.child("route", "route");

    let agent: LoadedAgent | null = null;
    let totalUsage: Usage = emptyUsage();

    try {
      const decision = await this.deps.router.route({
        message: latestUserText(ctx.messages),
        recentTurns: ctx.messages.filter((m) => m.role !== "system").slice(-6, -1),
        threadId: ctx.threadId,
        explicitAgentId: ctx.explicitAgentId,
        signal: ctx.signal,
        span: routeSpan,
      });
      routeSpan.end();
      yield { type: "route", decision };

      agent = this.deps.registry.get(decision.agentId);
      if (!agent || !agent.available) {
        // Routing chose something unrunnable. Say so rather than silently
        // answering as a different agent.
        const reason = agent
          ? (agent.unavailableReason ?? "agent is unavailable")
          : "agent is not loaded";
        yield {
          type: "error",
          message: `Routed to "${decision.agentId}" but it cannot run: ${reason}.`,
          recoverable: false,
        };
        yield { type: "done", finishReason: "error" };
        ctx.trace.end({ status: "error", finalAgent: decision.agentId, error: reason });
        return;
      }

      this.deps.threads.recordRoute(ctx.threadId, agent.manifest.id);
    } catch (err) {
      routeSpan.fail(err);
      const message = err instanceof Error ? err.message : String(err);
      yield { type: "error", message, recoverable: false };
      yield { type: "done", finishReason: "error" };
      ctx.trace.end({ status: "error", error: message });
      return;
    }

    // Events produced by sub-runs, drained into the main stream between the
    // parent's own events.
    const pending: DispatchEvent[] = [];
    const callStack = [agent.manifest.id];

    const handoff = agent.manifest.handoff.canInitiate
      ? async (req: HandoffRequest): Promise<ToolResult> => {
          const target = this.deps.registry.get(req.targetId);
          const refusal = checkHandoff({
            fromId: agent!.manifest.id,
            targetId: req.targetId,
            target,
            fromCanInitiate: agent!.manifest.handoff.canInitiate,
            depth: 0,
            maxDepth: cfg.agent.max_handoff_depth,
            callStack,
          });
          if (refusal || !target) {
            ctx.trace.root
              .child("handoff", `${agent!.manifest.id} -> ${req.targetId}`, {
                from: agent!.manifest.id,
                to: req.targetId,
                task: req.task,
              })
              .fail(new Error(refusal ?? "target missing"));
            return { ok: false, text: refusal ?? `No agent with id "${req.targetId}" exists.` };
          }
          if (!target.available) {
            return {
              ok: false,
              text: `Agent "${req.targetId}" cannot run: ${target.unavailableReason ?? "unavailable"}.`,
            };
          }

          const handoffSpan = ctx.trace.root.child(
            "handoff",
            `${agent!.manifest.id} -> ${target.manifest.id}`,
            { from: agent!.manifest.id, to: target.manifest.id, task: req.task },
          );
          pending.push({
            type: "handoff",
            from: agent!.manifest.id,
            to: target.manifest.id,
            task: req.task,
          });

          let summary: AgentRunSummary | null = null;
          try {
            const sub = runAgent(
              {
                agent: target,
                clientMessages: [{ role: "user", content: req.task }],
                threadId: ctx.threadId,
                depth: 1,
                callStack: [...callStack, target.manifest.id],
                config: cfg,
                pool: this.deps.pool,
                tools: this.deps.tools,
                threads: this.deps.threads,
                memory: this.deps.memory,
                logger: ctx.logger,
                span: handoffSpan,
                signal: ctx.signal,
                ...(req.context ? { extraSystemContext: req.context } : {}),
                // No handoff callback: a sub-agent cannot hand off again in v1.
              },
              (s) => {
                summary = s;
              },
            );
            for await (const event of sub) {
              // The sub-agent's prose is the caller's tool result, not the
              // client's answer, so its content deltas are not forwarded.
              if (event.type === "content") continue;
              pending.push(event);
            }
          } catch (err) {
            handoffSpan.fail(err);
            const message = err instanceof Error ? err.message : String(err);
            return { ok: false, text: `Handoff to "${target.manifest.id}" failed: ${message}` };
          }

          const done = summary as AgentRunSummary | null;
          if (done) totalUsage = addUsage(totalUsage, done.usage);
          handoffSpan.end({
            output_chars: done?.text.length ?? 0,
            prompt_tokens: done?.usage.promptTokens ?? 0,
            completion_tokens: done?.usage.completionTokens ?? 0,
          });
          return {
            ok: true,
            text: done?.text?.trim() || `Agent "${target.manifest.id}" returned nothing.`,
          };
        }
      : undefined;

    let summary: AgentRunSummary | null = null;
    try {
      const events = runAgent(
        {
          agent,
          clientMessages: ctx.messages,
          threadId: ctx.threadId,
          depth: 0,
          callStack,
          config: cfg,
          pool: this.deps.pool,
          tools: this.deps.tools,
          threads: this.deps.threads,
          memory: this.deps.memory,
          logger: ctx.logger,
          span: ctx.trace.root,
          signal: ctx.signal,
          clientParams: {
            ...(ctx.temperature !== undefined ? { temperature: ctx.temperature } : {}),
            ...(ctx.maxTokens !== undefined ? { maxTokens: ctx.maxTokens } : {}),
            ...(ctx.stop?.length ? { stop: ctx.stop } : {}),
          },
          ...(handoff ? { handoff } : {}),
        },
        (s) => {
          summary = s;
        },
      );

      for await (const event of events) {
        while (pending.length) yield pending.shift()!;
        yield event;
      }
      while (pending.length) yield pending.shift()!;

      const done = summary as AgentRunSummary | null;
      if (done) totalUsage = addUsage(totalUsage, done.usage);

      // Store the turn so traces and future clients can reconstruct it.
      this.deps.threads.append(
        ctx.threadId,
        [
          ...ctx.messages.filter((m) => m.role === "user").slice(-1),
          { role: "assistant", content: done?.text ?? "" },
        ],
        agent.manifest.id,
      );

      yield { type: "done", finishReason: done?.finishReason ?? "stop" };
      ctx.trace.end({ status: "ok", finalAgent: agent.manifest.id });
    } catch (err) {
      while (pending.length) yield pending.shift()!;
      const message =
        err instanceof RoleUnavailableError || err instanceof AgentRunError
          ? err.message
          : `agent run failed: ${(err as Error).message}`;
      const partial = err instanceof AgentRunError ? err.partialText : "";
      if (partial) ctx.logger.debug({ chars: partial.length }, "agent failed after partial output");
      yield { type: "error", message, recoverable: false };
      yield { type: "done", finishReason: "error" };
      ctx.trace.end({ status: "error", finalAgent: agent.manifest.id, error: message });
    }
  }
}

function latestUserText(messages: DispatchContext["messages"]): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]!;
    if (m.role === "user" && m.content) return m.content;
  }
  return "";
}
