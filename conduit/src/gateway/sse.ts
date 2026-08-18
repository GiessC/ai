import { randomUUID } from "node:crypto";
import type { DispatchEvent } from "../dispatch/index.js";
import type { Usage } from "../providers/types.js";

/**
 * Translates the internal `DispatchEvent` stream into OpenAI chat-completion
 * wire shapes. This is the only place that knows about SSE.
 */

export type StatusEventMode = "off" | "inline" | "reasoning";

export function completionId(): string {
  return `chatcmpl-${randomUUID().replace(/-/g, "").slice(0, 24)}`;
}

function created(): number {
  return Math.floor(Date.now() / 1000);
}

export interface ChunkOptions {
  id: string;
  model: string;
}

export function sseFrame(payload: unknown): string {
  return `data: ${JSON.stringify(payload)}\n\n`;
}

export const SSE_DONE = "data: [DONE]\n\n";

export function roleChunk(opts: ChunkOptions): string {
  return sseFrame({
    id: opts.id,
    object: "chat.completion.chunk",
    created: created(),
    model: opts.model,
    choices: [{ index: 0, delta: { role: "assistant", content: "" }, finish_reason: null }],
  });
}

export function contentChunk(opts: ChunkOptions, delta: string): string {
  return sseFrame({
    id: opts.id,
    object: "chat.completion.chunk",
    created: created(),
    model: opts.model,
    choices: [{ index: 0, delta: { content: delta }, finish_reason: null }],
  });
}

/**
 * Status text in `delta.reasoning_content`. Clients that understand the field
 * collapse it; clients that do not simply ignore it, which is the intended
 * graceful fallback.
 */
export function reasoningChunk(opts: ChunkOptions, delta: string): string {
  return sseFrame({
    id: opts.id,
    object: "chat.completion.chunk",
    created: created(),
    model: opts.model,
    choices: [{ index: 0, delta: { reasoning_content: delta }, finish_reason: null }],
  });
}

export function finalChunk(opts: ChunkOptions, finishReason: string, usage?: Usage): string {
  return sseFrame({
    id: opts.id,
    object: "chat.completion.chunk",
    created: created(),
    model: opts.model,
    choices: [{ index: 0, delta: {}, finish_reason: finishReason }],
    ...(usage
      ? {
          usage: {
            prompt_tokens: usage.promptTokens,
            completion_tokens: usage.completionTokens,
            total_tokens: usage.promptTokens + usage.completionTokens,
          },
        }
      : {}),
  });
}

export function completionResponse(opts: {
  id: string;
  model: string;
  content: string;
  finishReason: string;
  usage: Usage;
}): Record<string, unknown> {
  return {
    id: opts.id,
    object: "chat.completion",
    created: created(),
    model: opts.model,
    choices: [
      {
        index: 0,
        message: { role: "assistant", content: opts.content },
        finish_reason: opts.finishReason,
      },
    ],
    usage: {
      prompt_tokens: opts.usage.promptTokens,
      completion_tokens: opts.usage.completionTokens,
      total_tokens: opts.usage.promptTokens + opts.usage.completionTokens,
    },
  };
}

/** OpenAI-shaped error body, so clients render it instead of showing a blank bubble. */
export function errorBody(message: string, type: string, code: string | null = null): {
  error: { message: string; type: string; code: string | null };
} {
  return { error: { message, type, code } };
}

/**
 * Renders one status line. Routing and tool calls take time, and silence during
 * that time reads as broken, so progress is emitted as blockquote lines that any
 * markdown-capable client renders sensibly.
 */
export function statusLine(event: DispatchEvent): string | null {
  switch (event.type) {
    case "route": {
      const d = event.decision;
      return `> ⟢ routed to **${d.agentId}** (${d.confidence.toFixed(2)}, ${d.stage})`;
    }
    case "tool_call":
      return `> ⟢ tool: ${event.name}`;
    case "handoff":
      return `> ⟢ handoff: ${event.from} → ${event.to}`;
    case "error":
      return `> ⟢ error: ${event.message}`;
    default:
      return null;
  }
}

/**
 * Buffers the status preamble and the agent's own content.
 *
 * Status lines are emitted before the agent's content, each on its own line,
 * followed by a blank line. Tool and handoff notices that arrive mid-answer are
 * emitted where they happen.
 */
export class StatusRenderer {
  private wroteStatus = false;
  private contentStarted = false;

  constructor(private readonly mode: StatusEventMode) {}

  /** Returns the text to emit for a status event, or null to emit nothing. */
  render(event: DispatchEvent): { text: string; channel: "content" | "reasoning" } | null {
    if (this.mode === "off") return null;
    const line = statusLine(event);
    if (!line) return null;
    // Once prose has started, a status line needs its own line break to avoid
    // splicing itself into the middle of a sentence.
    const prefix = this.contentStarted ? "\n\n" : "";
    this.wroteStatus = true;
    return {
      text: `${prefix}${line}\n`,
      channel: this.mode === "reasoning" ? "reasoning" : "content",
    };
  }

  /** Separator emitted once, between the status preamble and the first content. */
  contentSeparator(): string | null {
    if (this.contentStarted) return null;
    this.contentStarted = true;
    if (this.mode !== "inline" || !this.wroteStatus) return null;
    return "\n";
  }
}
