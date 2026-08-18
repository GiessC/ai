import type { Config } from "../config.js";
import type { Logger } from "../observability/log.js";
import type { Span } from "../observability/tracer.js";
import type { ProviderPool } from "../providers/pool.js";
import type { ChatMessage } from "../providers/types.js";
import type { AgentRegistry } from "../registry/loader.js";
import type { LoadedAgent } from "../registry/schema.js";
import type { ThreadStore } from "../store/threads.js";
import { Classifier, type Classification } from "./classifier.js";
import { parseExplicitMention, scoreDeterministic } from "./deterministic.js";

/**
 * Two-stage routing with stickiness.
 *
 * Stages run in a fixed order and the first hit wins:
 *   1. explicit  - `model: <prefix>:<agent>` or a leading `@agent`
 *   2. sticky    - stay with the thread's current agent unless the topic shifted
 *   3. deterministic - keyword and regex rules from manifests
 *   4. classifier    - one constrained `fast` call
 *   5. fallback      - `router.default_agent`
 *
 * Routing quality decides whether this feels like magic or like a broken toy, so
 * every decision carries its full candidate list into the trace.
 */

export type RouteStage = "explicit" | "sticky" | "deterministic" | "classifier" | "fallback";

export interface RouteDecision {
  agentId: string;
  /** 0..1; deterministic hits are 1.0. */
  confidence: number;
  stage: RouteStage;
  reasoning?: string;
  candidates?: Array<{ agentId: string; score: number }>;
}

export interface RouteInput {
  /** The latest user message, with any `@mention` already stripped. */
  message: string;
  /** Prior turns, oldest first. */
  recentTurns: ChatMessage[];
  threadId: string | null;
  /** Agent named by the `model` field, if the client addressed one. */
  explicitAgentId?: string | null;
  /** Agent named by a leading `@mention`, if present. */
  mentionedAgentId?: string | null;
  signal?: AbortSignal;
  span?: Span;
}

export interface Router {
  route(input: RouteInput): Promise<RouteDecision>;
}

export interface RouterOptions {
  registry: AgentRegistry;
  pool: ProviderPool;
  threads: ThreadStore | null;
  config: () => Config;
  logger: Logger;
}

export class ConduitRouter implements Router {
  private readonly classifier: Classifier;

  constructor(private readonly opts: RouterOptions) {
    this.classifier = new Classifier({
      pool: opts.pool,
      logger: opts.logger,
      timeoutMs: opts.config().router.classifier_timeout_ms,
    });
  }

  private fallbackAgent(agents: LoadedAgent[]): LoadedAgent | null {
    const wanted = this.opts.config().router.default_agent;
    return agents.find((a) => a.manifest.id === wanted) ?? agents[0] ?? null;
  }

  /** The agent this thread is currently stuck to, if stickiness still applies. */
  private stickyCandidate(threadId: string | null, agents: LoadedAgent[]): LoadedAgent | null {
    const cfg = this.opts.config().router;
    if (!cfg.sticky_turns || !threadId || !this.opts.threads) return null;
    const thread = this.opts.threads.get(threadId);
    if (!thread?.last_agent_id) return null;
    // agent_turns counts consecutive turns handled by the same agent. Once that
    // run is longer than sticky_turns the thread is re-routed from scratch, so a
    // long conversation cannot be pinned to one agent forever.
    if (thread.agent_turns >= cfg.sticky_turns) return null;
    return agents.find((a) => a.manifest.id === thread.last_agent_id) ?? null;
  }

  async route(input: RouteInput): Promise<RouteDecision> {
    const cfg = this.opts.config();
    const agents = this.opts.registry.routable();
    const span = input.span;

    if (!agents.length) {
      const decision: RouteDecision = {
        agentId: cfg.router.default_agent,
        confidence: 0,
        stage: "fallback",
        reasoning: "no routable agents are loaded",
      };
      span?.set({ stage: decision.stage, agent: decision.agentId, reason: decision.reasoning });
      return decision;
    }

    // Stage 1: explicit addressing. Always wins, and never costs a model call.
    const explicitId = input.explicitAgentId ?? input.mentionedAgentId ?? null;
    if (explicitId) {
      const agent = agents.find((a) => a.manifest.id === explicitId);
      if (agent) {
        const decision: RouteDecision = {
          agentId: agent.manifest.id,
          confidence: 1,
          stage: "explicit",
          reasoning: input.explicitAgentId
            ? "addressed by the model field"
            : "addressed by @mention",
          candidates: [{ agentId: agent.manifest.id, score: 1 }],
        };
        this.record(span, decision, null, []);
        return decision;
      }
      // An explicit address to an unknown or unavailable agent is worth saying
      // out loud rather than silently routing somewhere else.
      this.opts.logger.warn({ agentId: explicitId }, "explicitly addressed agent is not routable");
    }

    const deterministicHits = scoreDeterministic(input.message, agents);
    const sticky = this.stickyCandidate(input.threadId, agents);

    // Stage 2: stickiness. Confirmed with the classifier's topic-shift check,
    // which is the same single call stage 4 would make, so this costs nothing
    // extra on a thread that is about to be reclassified anyway.
    let classification: Classification | null = null;
    if (sticky) {
      if (!cfg.router.enabled) {
        return this.stickyDecision(span, sticky, deterministicHits, "router disabled");
      }
      classification = await this.classify(input, agents, sticky.manifest.id);
      if (classification.method === "failed") {
        return this.stickyDecision(
          span,
          sticky,
          deterministicHits,
          `classifier unavailable (${classification.error ?? "unknown"})`,
          classification,
        );
      }
      if (!classification.topicShift) {
        return this.stickyDecision(span, sticky, deterministicHits, "no topic shift", classification);
      }
    }

    // Stage 3: deterministic rules.
    const best = deterministicHits[0];
    if (best) {
      const decision: RouteDecision = {
        agentId: best.agentId,
        confidence: 1,
        stage: "deterministic",
        reasoning: `matched ${best.matched.map((m) => JSON.stringify(m)).join(", ")}`,
        candidates: deterministicHits.map((h) => ({ agentId: h.agentId, score: h.matches })),
      };
      this.record(span, decision, classification, deterministicHits);
      return decision;
    }

    // Stage 4: classifier.
    if (cfg.router.enabled) {
      classification ??= await this.classify(input, agents, sticky?.manifest.id ?? null);
      if (classification.agentId && classification.confidence >= cfg.router.min_confidence) {
        const decision: RouteDecision = {
          agentId: classification.agentId,
          confidence: classification.confidence,
          stage: "classifier",
          reasoning: `classified via ${classification.method} in ${classification.latencyMs}ms`,
          candidates: [{ agentId: classification.agentId, score: classification.confidence }],
        };
        this.record(span, decision, classification, deterministicHits);
        return decision;
      }
    }

    // Stage 5: fallback. A classifier that failed, timed out, or answered below
    // the confidence floor lands here, and the trace says which.
    const fallback = this.fallbackAgent(agents);
    const reason = !cfg.router.enabled
      ? "router disabled in config"
      : classification?.method === "failed"
        ? `classifier failed: ${classification.error ?? "unknown"}`
        : classification?.agentId
          ? `confidence ${classification.confidence.toFixed(2)} below ${cfg.router.min_confidence}`
          : "classifier did not name a known agent";
    const decision: RouteDecision = {
      agentId: fallback?.manifest.id ?? cfg.router.default_agent,
      confidence: classification?.confidence ?? 0,
      stage: "fallback",
      reasoning: reason,
      candidates: classification?.agentId
        ? [{ agentId: classification.agentId, score: classification.confidence }]
        : [],
    };
    this.record(span, decision, classification, deterministicHits);
    return decision;
  }

  private stickyDecision(
    span: Span | undefined,
    sticky: LoadedAgent,
    hits: ReturnType<typeof scoreDeterministic>,
    reason: string,
    classification?: Classification | null,
  ): RouteDecision {
    const decision: RouteDecision = {
      agentId: sticky.manifest.id,
      confidence: 1,
      stage: "sticky",
      reasoning: `staying with ${sticky.manifest.id}: ${reason}`,
      candidates: hits.map((h) => ({ agentId: h.agentId, score: h.matches })),
    };
    this.record(span, decision, classification ?? null, hits);
    return decision;
  }

  private async classify(
    input: RouteInput,
    agents: LoadedAgent[],
    stickyAgentId: string | null,
  ): Promise<Classification> {
    return this.classifier.classify({
      message: input.message,
      recentTurns: input.recentTurns,
      agents,
      stickyAgentId,
      ...(input.signal ? { signal: input.signal } : {}),
    });
  }

  private record(
    span: Span | undefined,
    decision: RouteDecision,
    classification: Classification | null,
    hits: ReturnType<typeof scoreDeterministic>,
  ): void {
    span?.set({
      stage: decision.stage,
      agent: decision.agentId,
      confidence: decision.confidence,
      reasoning: decision.reasoning ?? null,
      candidates: decision.candidates ?? [],
      deterministic_hits: hits.map((h) => ({ agent: h.agentId, matched: h.matched })),
      classifier: classification
        ? {
            method: classification.method,
            agent: classification.agentId,
            confidence: classification.confidence,
            topic_shift: classification.topicShift,
            latency_ms: classification.latencyMs,
            error: classification.error ?? null,
          }
        : null,
    });
    this.opts.logger.debug(
      {
        stage: decision.stage,
        agent: decision.agentId,
        confidence: decision.confidence,
        candidates: decision.candidates,
      },
      "routing decision",
    );
  }
}

export { parseExplicitMention, scoreDeterministic };
