import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { App } from "../app.js";
import type { DispatchContext, DispatchEvent } from "../dispatch/index.js";
import { RoleUnavailableError, addUsage, emptyUsage, type ChatMessage, type Usage } from "../providers/types.js";
import { parseExplicitMention } from "../router/deterministic.js";
import { deriveThreadId } from "../store/threads.js";
import {
  SSE_DONE,
  StatusRenderer,
  completionId,
  completionResponse,
  contentChunk,
  errorBody,
  finalChunk,
  reasoningChunk,
  roleChunk,
  sseFrame,
  type StatusEventMode,
} from "./sse.js";

/**
 * `POST /v1/chat/completions`.
 *
 * The `model` field is overloaded to select routing behavior:
 *   `<prefix>`            full routing
 *   `<prefix>:<agent-id>` bypass the router and run that agent
 *   `<prefix>:raw`        bypass agents entirely, straight to the default role
 */

export const RAW_SUFFIX = "raw";

export interface ParsedModelField {
  kind: "route" | "agent" | "raw" | "unknown";
  agentId: string | null;
  raw: string;
}

export function parseModelField(model: unknown, prefix: string): ParsedModelField {
  const raw = typeof model === "string" && model.trim() ? model.trim() : prefix;
  if (raw === prefix) return { kind: "route", agentId: null, raw };
  if (!raw.startsWith(`${prefix}:`)) return { kind: "unknown", agentId: null, raw };
  const suffix = raw.slice(prefix.length + 1);
  if (suffix === RAW_SUFFIX) return { kind: "raw", agentId: null, raw };
  if (!suffix) return { kind: "route", agentId: null, raw };
  return { kind: "agent", agentId: suffix, raw };
}

interface ChatBody {
  model?: unknown;
  messages?: unknown;
  temperature?: unknown;
  max_tokens?: unknown;
  stop?: unknown;
  stream?: unknown;
  user?: unknown;
}

function normalizeMessages(raw: unknown): ChatMessage[] | { error: string } {
  if (!Array.isArray(raw) || !raw.length) {
    return { error: "`messages` must be a non-empty array" };
  }
  const out: ChatMessage[] = [];
  for (const [i, item] of raw.entries()) {
    if (!item || typeof item !== "object") return { error: `messages[${i}] is not an object` };
    const m = item as Record<string, unknown>;
    const role = m.role;
    if (role !== "system" && role !== "user" && role !== "assistant" && role !== "tool") {
      return { error: `messages[${i}].role must be system, user, assistant, or tool` };
    }
    // Multimodal content arrays are accepted by flattening their text parts;
    // v1 has no image or audio handling and must not pretend otherwise.
    let content: string | null;
    if (typeof m.content === "string") content = m.content;
    else if (m.content === null || m.content === undefined) content = null;
    else if (Array.isArray(m.content)) {
      content = m.content
        .map((part) =>
          part && typeof part === "object" && typeof (part as any).text === "string"
            ? (part as any).text
            : "",
        )
        .filter(Boolean)
        .join("\n");
    } else return { error: `messages[${i}].content must be a string, null, or a content array` };

    out.push({
      role,
      content,
      ...(Array.isArray(m.tool_calls) ? { tool_calls: m.tool_calls as ChatMessage["tool_calls"] } : {}),
      ...(typeof m.tool_call_id === "string" ? { tool_call_id: m.tool_call_id } : {}),
      ...(typeof m.name === "string" ? { name: m.name } : {}),
    });
  }
  return out;
}

function firstUserText(messages: ChatMessage[]): string {
  return messages.find((m) => m.role === "user")?.content ?? "";
}

function lastUserIndex(messages: ChatMessage[]): number {
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]!.role === "user") return i;
  }
  return -1;
}

export function registerChatRoutes(server: FastifyInstance, app: App): void {
  server.post("/v1/chat/completions", async (request: FastifyRequest, reply: FastifyReply) => {
    const cfg = app.config();
    const prefix = app.modelPrefix();
    const body = (request.body ?? {}) as ChatBody;

    const parsedMessages = normalizeMessages(body.messages);
    if ("error" in parsedMessages) {
      return reply.code(400).send(errorBody(parsedMessages.error, "invalid_request_error"));
    }
    let messages = parsedMessages;

    const parsedModel = parseModelField(body.model, prefix);
    if (parsedModel.kind === "unknown") {
      return reply
        .code(404)
        .send(
          errorBody(
            `Unknown model "${parsedModel.raw}". Use "${prefix}", "${prefix}:<agent-id>", or "${prefix}:${RAW_SUFFIX}". ` +
              `GET /v1/models lists what is available.`,
            "invalid_request_error",
            "model_not_found",
          ),
        );
    }

    // A leading @mention addresses an agent and must not reach it in the text.
    let mentionedAgentId: string | null = null;
    const userIdx = lastUserIndex(messages);
    if (parsedModel.kind !== "raw" && userIdx >= 0) {
      const message = messages[userIdx]!;
      const mention = message.content ? parseExplicitMention(message.content) : null;
      if (mention && app.registry.get(mention.agentId)) {
        mentionedAgentId = mention.agentId;
        messages = messages.map((m, i) => (i === userIdx ? { ...m, content: mention.rest } : m));
      }
    }

    let requiredRole = "default";
    if (parsedModel.kind === "agent") {
      const agent = app.registry.get(parsedModel.agentId!);
      if (!agent) {
        return reply
          .code(404)
          .send(
            errorBody(
              `No agent with id "${parsedModel.agentId}" is loaded. GET /v1/agents lists what is registered.`,
              "invalid_request_error",
              "model_not_found",
            ),
          );
      }
      if (!agent.available) {
        return reply
          .code(503)
          .send(
            errorBody(
              `Agent "${parsedModel.agentId}" cannot run: ${agent.unavailableReason ?? "unavailable"}.`,
              "server_error",
              "agent_unavailable",
            ),
          );
      }
      requiredRole = agent.manifest.role;
    }

    // A streaming response cannot change its status code once headers are out,
    // so an unreachable role is checked before anything is written. Routing may
    // still pick an agent on a different role; that case degrades to an SSE
    // error frame instead.
    if (!(await app.pool.capabilitiesFor(requiredRole)).reachable) {
      const err = await app.pool.describeUnavailable(requiredRole);
      return reply.code(503).send(errorBody(err.message, "server_error", "role_unavailable"));
    }

    const threadId = deriveThreadId({
      header: (request.headers["x-conduit-thread"] as string) ?? null,
      firstUserMessage: firstUserText(messages),
      user: typeof body.user === "string" ? body.user : null,
    });
    app.threads.ensure(threadId, typeof body.user === "string" ? body.user : null);

    const trace = app.tracer.start({
      threadId,
      modelField: parsedModel.raw,
      client: (request.headers["user-agent"] as string) ?? null,
    });
    const logger = app.logger.child({ trace_id: trace.id, req_id: request.id });
    reply.header("x-conduit-trace", trace.id);
    reply.header("x-conduit-thread", threadId);

    // One budget for the whole request, threaded into every provider call.
    const controller = new AbortController();
    const budget = setTimeout(() => controller.abort(), cfg.gateway.request_timeout_ms);
    request.raw.on("close", () => {
      if (!reply.raw.writableEnded) controller.abort();
    });

    const ctx: DispatchContext = {
      messages,
      explicitAgentId: parsedModel.kind === "agent" ? parsedModel.agentId : mentionedAgentId,
      threadId,
      clientUser: typeof body.user === "string" ? body.user : null,
      modelField: parsedModel.raw,
      ...(typeof body.temperature === "number" ? { temperature: body.temperature } : {}),
      ...(typeof body.max_tokens === "number" ? { maxTokens: body.max_tokens } : {}),
      ...(Array.isArray(body.stop) ? { stop: body.stop.map(String) } : {}),
      ...(typeof body.stop === "string" ? { stop: [body.stop] } : {}),
      trace,
      signal: controller.signal,
      logger,
    };

    const dispatcher = app.dispatchers.get(parsedModel.kind === "raw" ? "raw" : "single");
    if (!dispatcher) {
      clearTimeout(budget);
      return reply.code(500).send(errorBody("no dispatcher is registered", "server_error"));
    }

    const wantsStream = body.stream === true;
    const statusMode: StatusEventMode = cfg.gateway.status_events;

    try {
      if (wantsStream) {
        await streamResponse({ reply, events: dispatcher.run(ctx), model: parsedModel.raw, statusMode });
      } else {
        await bufferedResponse({ reply, events: dispatcher.run(ctx), model: parsedModel.raw, statusMode });
      }
    } catch (err) {
      logger.error({ err }, "chat request failed");
      if (!reply.raw.headersSent) {
        const status = err instanceof RoleUnavailableError ? 503 : 500;
        reply
          .code(status)
          .send(errorBody((err as Error).message, status === 503 ? "server_error" : "internal_error"));
      }
    } finally {
      clearTimeout(budget);
    }
    return reply;
  });
}

/** Streams the event stream out as OpenAI SSE chunks. */
async function streamResponse(opts: {
  reply: FastifyReply;
  events: AsyncIterable<DispatchEvent>;
  model: string;
  statusMode: StatusEventMode;
}): Promise<void> {
  const { reply } = opts;
  const id = completionId();
  const chunkOpts = { id, model: opts.model };
  const renderer = new StatusRenderer(opts.statusMode);
  let usage: Usage = emptyUsage();
  let finishReason = "stop";
  let failed: string | null = null;

  reply.raw.writeHead(200, {
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-cache, no-transform",
    connection: "keep-alive",
    "x-accel-buffering": "no",
    ...(reply.getHeader("x-conduit-trace")
      ? { "x-conduit-trace": String(reply.getHeader("x-conduit-trace")) }
      : {}),
    ...(reply.getHeader("x-conduit-thread")
      ? { "x-conduit-thread": String(reply.getHeader("x-conduit-thread")) }
      : {}),
  });
  reply.hijack();
  reply.raw.write(roleChunk(chunkOpts));

  for await (const event of opts.events) {
    const status = renderer.render(event);
    if (status) {
      reply.raw.write(
        status.channel === "reasoning"
          ? reasoningChunk(chunkOpts, status.text)
          : contentChunk(chunkOpts, status.text),
      );
    }
    switch (event.type) {
      case "content": {
        const separator = renderer.contentSeparator();
        if (separator) reply.raw.write(contentChunk(chunkOpts, separator));
        reply.raw.write(contentChunk(chunkOpts, event.delta));
        break;
      }
      case "agent_end":
        usage = addUsage(usage, event.usage);
        break;
      case "error":
        failed = event.message;
        finishReason = "error";
        break;
      case "done":
        finishReason = event.finishReason;
        break;
      default:
        break;
    }
  }

  // An error mid-stream cannot change the status code, so it is delivered as an
  // SSE error frame - which OpenAI clients surface - followed by a normal close.
  if (failed) {
    reply.raw.write(sseFrame(errorBody(failed, "server_error")));
  }
  reply.raw.write(finalChunk(chunkOpts, failed ? "stop" : finishReason, usage));
  reply.raw.write(SSE_DONE);
  reply.raw.end();
}

/** Buffers the event stream into a single non-streaming completion response. */
async function bufferedResponse(opts: {
  reply: FastifyReply;
  events: AsyncIterable<DispatchEvent>;
  model: string;
  statusMode: StatusEventMode;
}): Promise<void> {
  const renderer = new StatusRenderer(opts.statusMode);
  let statusText = "";
  let content = "";
  let usage: Usage = emptyUsage();
  let finishReason = "stop";
  let failed: string | null = null;
  let unavailable = false;

  for await (const event of opts.events) {
    const status = renderer.render(event);
    // In a buffered response there is no separate reasoning channel, so status
    // lines only appear when they would render as content.
    if (status && status.channel === "content") statusText += status.text;
    switch (event.type) {
      case "content": {
        const separator = renderer.contentSeparator();
        if (separator) content += separator;
        content += event.delta;
        break;
      }
      case "agent_end":
        usage = addUsage(usage, event.usage);
        break;
      case "error":
        failed = event.message;
        unavailable = /No reachable endpoint for role/.test(event.message);
        break;
      case "done":
        finishReason = event.finishReason;
        break;
      default:
        break;
    }
  }

  if (failed && !content.trim()) {
    opts.reply
      .code(unavailable ? 503 : 500)
      .send(errorBody(failed, "server_error", unavailable ? "role_unavailable" : null));
    return;
  }

  opts.reply.code(200).send(
    completionResponse({
      id: completionId(),
      model: opts.model,
      content: statusText + content + (failed ? `\n\n_${failed}_` : ""),
      finishReason: failed ? "stop" : finishReason,
      usage,
    }),
  );
}
