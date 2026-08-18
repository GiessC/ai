import type { Logger } from "../observability/log.js";
import type { ProviderPool } from "../providers/pool.js";
import type { ChatMessage } from "../providers/types.js";
import type { LoadedAgent } from "../registry/schema.js";

/**
 * Stage 4: one `fast`-role call, constrained to a tiny JSON schema.
 *
 * This call is on the critical path for every message, so the prompt stays under
 * roughly 1200 tokens and there is no retry loop. A classifier failure - of any
 * kind - must never fail a request; the caller falls back and records why.
 */

export interface ClassificationInput {
  message: string;
  /** Last few turns, oldest first. */
  recentTurns: ChatMessage[];
  agents: LoadedAgent[];
  /** The agent this thread is currently stuck to, if any. */
  stickyAgentId: string | null;
  signal?: AbortSignal;
}

export interface Classification {
  agentId: string | null;
  confidence: number;
  topicShift: boolean;
  /** How the answer was obtained; recorded in the route span. */
  method: "constrained" | "prompted" | "repaired" | "failed";
  latencyMs: number;
  error?: string;
  raw?: string;
}

export const CLASSIFIER_SCHEMA = {
  type: "object",
  properties: {
    agent_id: { type: "string" },
    confidence: { type: "number" },
    topic_shift: { type: "boolean" },
  },
  required: ["agent_id", "confidence", "topic_shift"],
  additionalProperties: false,
} as const;

const MAX_EXAMPLES = 4;
const MAX_TURN_CHARS = 320;
const MAX_MESSAGE_CHARS = 1600;

function truncate(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}...` : text;
}

export function buildClassifierPrompt(input: ClassificationInput): ChatMessage[] {
  const roster = input.agents
    .map((a) => {
      const examples = a.manifest.routing.examples.slice(0, MAX_EXAMPLES);
      const exampleText = examples.length
        ? `\n  examples: ${examples.map((e) => JSON.stringify(truncate(e, 120))).join(", ")}`
        : "";
      return `- ${a.manifest.id}: ${a.manifest.description}${exampleText}`;
    })
    .join("\n");

  const history = input.recentTurns
    .filter((m) => m.role === "user" || m.role === "assistant")
    .slice(-3)
    .map((m) => `${m.role}: ${truncate(m.content ?? "", MAX_TURN_CHARS)}`)
    .join("\n");

  const stickyNote = input.stickyAgentId
    ? `\nThe conversation is currently being handled by "${input.stickyAgentId}". ` +
      `Set topic_shift to true only if the new message starts a genuinely different task.`
    : `\nThere is no agent currently handling this conversation. Set topic_shift to false.`;

  const system =
    `You route messages to the single best-suited agent. Answer with JSON only.\n\n` +
    `Agents:\n${roster}\n\n` +
    `Rules:\n` +
    `- agent_id must be exactly one id from the list above.\n` +
    `- confidence is 0.0 to 1.0: how certain you are this is the right agent.\n` +
    `- topic_shift is true when the new message changes subject from the recent turns.` +
    stickyNote;

  const user =
    (history ? `Recent turns:\n${history}\n\n` : "") +
    `New message:\n${truncate(input.message, MAX_MESSAGE_CHARS)}\n\n` +
    `Respond with JSON: {"agent_id": "...", "confidence": 0.0, "topic_shift": false}`;

  return [
    { role: "system", content: system },
    { role: "user", content: user },
  ];
}

/** Pulls the first JSON object out of a response that may be wrapped in prose or fences. */
export function extractJsonObject(text: string): Record<string, unknown> | null {
  const trimmed = text.trim();
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed);
  const candidates = [fenced?.[1], trimmed].filter(Boolean) as string[];
  for (const candidate of candidates) {
    const start = candidate.indexOf("{");
    const end = candidate.lastIndexOf("}");
    if (start === -1 || end <= start) continue;
    try {
      const parsed = JSON.parse(candidate.slice(start, end + 1));
      if (parsed && typeof parsed === "object") return parsed as Record<string, unknown>;
    } catch {
      // try the next candidate
    }
  }
  return null;
}

function coerce(
  parsed: Record<string, unknown> | null,
  validIds: Set<string>,
): { agentId: string | null; confidence: number; topicShift: boolean } {
  if (!parsed) return { agentId: null, confidence: 0, topicShift: false };
  const rawId = typeof parsed.agent_id === "string" ? parsed.agent_id.trim() : "";
  const agentId = validIds.has(rawId) ? rawId : null;
  const rawConfidence = Number(parsed.confidence);
  const confidence = Number.isFinite(rawConfidence)
    ? Math.max(0, Math.min(1, rawConfidence))
    : 0;
  return {
    agentId,
    // A model that names an agent that does not exist has told us nothing.
    confidence: agentId ? confidence : 0,
    topicShift: parsed.topic_shift === true,
  };
}

export class Classifier {
  constructor(
    private readonly opts: {
      pool: ProviderPool;
      logger: Logger;
      timeoutMs: number;
    },
  ) {}

  async classify(input: ClassificationInput): Promise<Classification> {
    const started = Date.now();
    const validIds = new Set(input.agents.map((a) => a.manifest.id));
    if (!validIds.size) {
      return { agentId: null, confidence: 0, topicShift: false, method: "failed", latencyMs: 0, error: "no routable agents" };
    }

    const caps = await this.opts.pool.capabilitiesFor("fast");
    if (!caps.reachable) {
      return {
        agentId: null,
        confidence: 0,
        topicShift: false,
        method: "failed",
        latencyMs: Date.now() - started,
        error: 'role "fast" is unreachable',
      };
    }

    const messages = buildClassifierPrompt(input);
    const timeout = AbortSignal.timeout(this.opts.timeoutMs);
    const signal = input.signal ? AbortSignal.any([input.signal, timeout]) : timeout;

    try {
      const result = await this.opts.pool.complete("fast", {
        messages,
        temperature: 0,
        maxTokens: 120,
        signal,
        ...(caps.jsonSchema ? { jsonSchema: CLASSIFIER_SCHEMA as unknown as object } : {}),
      });
      const text = result.content ?? "";
      const first = coerce(extractJsonObject(text), validIds);
      if (first.agentId) {
        return {
          ...first,
          method: caps.jsonSchema ? "constrained" : "prompted",
          latencyMs: Date.now() - started,
          raw: text.slice(0, 400),
        };
      }

      // Prompted JSON gets exactly one repair attempt, and only when constrained
      // decoding was unavailable. Constrained output that still fails to parse
      // will not be fixed by asking again.
      if (!caps.jsonSchema) {
        const repair = await this.opts.pool.complete("fast", {
          messages: [
            ...messages,
            { role: "assistant", content: text },
            {
              role: "user",
              content:
                `That was not valid JSON matching the required shape, or named an agent that ` +
                `does not exist. Reply with only the JSON object, choosing one of: ` +
                `${[...validIds].join(", ")}.`,
            },
          ],
          temperature: 0,
          maxTokens: 120,
          signal,
        });
        const repairedText = repair.content ?? "";
        const second = coerce(extractJsonObject(repairedText), validIds);
        if (second.agentId) {
          return {
            ...second,
            method: "repaired",
            latencyMs: Date.now() - started,
            raw: repairedText.slice(0, 400),
          };
        }
      }

      return {
        agentId: null,
        confidence: 0,
        topicShift: false,
        method: "failed",
        latencyMs: Date.now() - started,
        error: "classifier output did not name a known agent",
        raw: text.slice(0, 400),
      };
    } catch (err) {
      const message = (err as Error).message;
      this.opts.logger.warn({ err: message }, "classifier call failed; routing will fall back");
      return {
        agentId: null,
        confidence: 0,
        topicShift: false,
        method: "failed",
        latencyMs: Date.now() - started,
        error: message,
      };
    }
  }
}
