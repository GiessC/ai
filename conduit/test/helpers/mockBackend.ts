import { createServer, type Server } from "node:http";
import { once } from "node:events";
import { AddressInfo } from "node:net";

/**
 * A minimal OpenAI-compatible server with configurable capabilities.
 *
 * Conduit's whole design bet is that any OpenAI-compatible endpoint is
 * interchangeable, so the tests exercise it against backends that differ in
 * exactly the ways real ones do: whether they accept `tools`, whether they
 * honour `response_format`, whether they stream, and whether they report a
 * context length.
 */

export interface MockToolCall {
  name: string;
  arguments: Record<string, unknown>;
}

export interface MockReply {
  /** Text the model "produces". */
  content?: string;
  /** Tool calls the model asks for instead of finishing. */
  toolCalls?: MockToolCall[];
  finishReason?: string;
}

export interface MockBackendOptions {
  /** Name reported by /v1/models and expected in requests. */
  model?: string;
  supportsTools?: boolean;
  supportsJsonSchema?: boolean;
  supportsStreaming?: boolean;
  /** null omits any context field from /v1/models, forcing the assumed default. */
  contextLength?: number | null;
  /** Omit the /v1/models route entirely, as some servers do. */
  omitModelsRoute?: boolean;
  /** Fail every chat request with this status. */
  failWith?: number;
}

export interface RecordedRequest {
  path: string;
  body: Record<string, any>;
}

export class MockBackend {
  private server: Server | null = null;
  private port = 0;
  /** Replies are consumed in order; the last one repeats once the queue drains. */
  private queue: MockReply[] = [];
  private fallback: MockReply = { content: "ok" };
  readonly requests: RecordedRequest[] = [];

  constructor(private readonly opts: MockBackendOptions = {}) {}

  get model(): string {
    return this.opts.model ?? "mock-model";
  }

  get url(): string {
    return `http://127.0.0.1:${this.port}`;
  }

  /** Chat requests only; probe traffic is excluded so assertions stay stable. */
  get chatRequests(): RecordedRequest[] {
    return this.requests.filter(
      (r) => r.path.endsWith("/chat/completions") && !isProbe(r.body),
    );
  }

  enqueue(...replies: MockReply[]): this {
    this.queue.push(...replies);
    return this;
  }

  setFallback(reply: MockReply): this {
    this.fallback = reply;
    return this;
  }

  reset(): void {
    this.queue = [];
    this.requests.length = 0;
  }

  private nextReply(body: Record<string, any>): MockReply {
    // Probe requests must never consume a scripted reply, or every test would
    // have to account for capability probing.
    if (isProbe(body)) return { content: '{"ok": true}' };
    return this.queue.shift() ?? this.fallback;
  }

  async start(): Promise<this> {
    this.server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(c as Buffer));
      req.on("end", () => {
        const path = (req.url ?? "").split("?")[0] ?? "";
        let body: Record<string, any> = {};
        if (chunks.length) {
          try {
            body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
          } catch {
            body = {};
          }
        }
        this.requests.push({ path, body });

        if (path.endsWith("/models")) {
          if (this.opts.omitModelsRoute) {
            res.writeHead(404).end("not found");
            return;
          }
          const entry: Record<string, unknown> = { id: this.model, object: "model" };
          if (this.opts.contextLength !== null && this.opts.contextLength !== undefined) {
            entry.context_length = this.opts.contextLength;
          }
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ object: "list", data: [entry] }));
          return;
        }

        if (!path.endsWith("/chat/completions")) {
          res.writeHead(404).end("not found");
          return;
        }

        if (this.opts.failWith) {
          res.writeHead(this.opts.failWith, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: { message: "mock failure" } }));
          return;
        }

        // Reject exactly what a server lacking the capability would reject.
        if (body.tools && this.opts.supportsTools === false) {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: { message: "this server does not support tools" } }));
          return;
        }
        if (body.response_format && this.opts.supportsJsonSchema === false) {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(
            JSON.stringify({ error: { message: "this server does not support response_format" } }),
          );
          return;
        }
        if (body.stream && this.opts.supportsStreaming === false) {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: { message: "this server does not support streaming" } }));
          return;
        }

        const reply = this.nextReply(body);
        if (body.stream) this.writeStream(res, reply);
        else this.writeJson(res, reply);
      });
    });

    // Reuse the same port across restarts so a stopped-and-restarted backend
    // keeps the URL the config already points at.
    this.server.listen(this.port, "127.0.0.1");
    await once(this.server, "listening");
    this.port = (this.server.address() as AddressInfo).port;
    return this;
  }

  private writeJson(res: import("node:http").ServerResponse, reply: MockReply): void {
    const toolCalls = (reply.toolCalls ?? []).map((tc, i) => ({
      id: `call_${i}`,
      type: "function",
      function: { name: tc.name, arguments: JSON.stringify(tc.arguments) },
    }));
    res.writeHead(200, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        id: "chatcmpl-mock",
        object: "chat.completion",
        created: 0,
        model: this.model,
        choices: [
          {
            index: 0,
            message: {
              role: "assistant",
              content: reply.content ?? null,
              ...(toolCalls.length ? { tool_calls: toolCalls } : {}),
            },
            finish_reason: reply.finishReason ?? (toolCalls.length ? "tool_calls" : "stop"),
          },
        ],
        usage: { prompt_tokens: 11, completion_tokens: 7, total_tokens: 18 },
      }),
    );
  }

  private writeStream(res: import("node:http").ServerResponse, reply: MockReply): void {
    res.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-cache",
      connection: "keep-alive",
    });
    const frame = (payload: unknown) => res.write(`data: ${JSON.stringify(payload)}\n\n`);
    const base = { id: "chatcmpl-mock", object: "chat.completion.chunk", created: 0, model: this.model };

    frame({ ...base, choices: [{ index: 0, delta: { role: "assistant" }, finish_reason: null }] });

    // Content arrives in several deltas so the consumer's reassembly is exercised.
    for (const piece of splitForStreaming(reply.content ?? "")) {
      frame({ ...base, choices: [{ index: 0, delta: { content: piece }, finish_reason: null }] });
    }
    (reply.toolCalls ?? []).forEach((tc, i) => {
      frame({
        ...base,
        choices: [
          {
            index: 0,
            delta: {
              tool_calls: [{ index: i, id: `call_${i}`, type: "function", function: { name: tc.name, arguments: "" } }],
            },
            finish_reason: null,
          },
        ],
      });
      // Arguments stream in two fragments so the accumulator has to join them.
      const args = JSON.stringify(tc.arguments);
      const mid = Math.ceil(args.length / 2);
      for (const fragment of [args.slice(0, mid), args.slice(mid)]) {
        frame({
          ...base,
          choices: [
            {
              index: 0,
              delta: { tool_calls: [{ index: i, function: { arguments: fragment } }] },
              finish_reason: null,
            },
          ],
        });
      }
    });

    frame({
      ...base,
      choices: [
        {
          index: 0,
          delta: {},
          finish_reason: reply.finishReason ?? (reply.toolCalls?.length ? "tool_calls" : "stop"),
        },
      ],
    });
    frame({ ...base, choices: [], usage: { prompt_tokens: 11, completion_tokens: 7 } });
    res.write("data: [DONE]\n\n");
    res.end();
  }

  async stop(): Promise<void> {
    if (!this.server) return;
    await new Promise<void>((resolve) => this.server!.close(() => resolve()));
    this.server = null;
  }
}

function splitForStreaming(text: string): string[] {
  if (!text) return [];
  const pieces: string[] = [];
  for (let i = 0; i < text.length; i += 7) pieces.push(text.slice(i, i + 7));
  return pieces;
}

/** Capability probes are recognisable by their fixed shape. */
function isProbe(body: Record<string, any>): boolean {
  const first = body?.messages?.[0]?.content;
  return body?.max_tokens === 24 && (first === "hi" || String(first ?? "").startsWith("Reply with"));
}
