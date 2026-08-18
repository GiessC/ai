import type {
  ChatMessage,
  CompletionChunk,
  CompletionRequest,
  CompletionResult,
  EndpointCapabilities,
  FinishReason,
  ModelProvider,
  RoleName,
  ToolCall,
  Usage,
} from "./types.js";
import { ProviderError, emptyUsage, unknownCapabilities } from "./types.js";

/**
 * The only provider implementation. Speaks the OpenAI HTTP protocol and nothing
 * else. Any server that speaks it — local, LAN, or hosted — is interchangeable
 * here, and no code below may test for which one it is.
 */

export interface EndpointSpec {
  url: string;
  model: string;
  apiKey?: string;
  headers?: Record<string, string>;
  timeoutMs?: number;
  label?: string;
}

/**
 * Treats the configured URL as an API base. A URL that already ends in `/v1`
 * is used as-is; anything else gets `/v1` appended, so both
 * `http://host:8080` and `http://host:8080/v1` work.
 */
export function apiBase(url: string): string {
  const trimmed = url.replace(/\/+$/, "");
  return /\/v\d+$/.test(trimmed) ? trimmed : `${trimmed}/v1`;
}

export function endpointId(ep: EndpointSpec): string {
  return ep.label ?? `${apiBase(ep.url)}#${ep.model}`;
}

function authHeaders(ep: EndpointSpec): Record<string, string> {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: "application/json",
    ...(ep.headers ?? {}),
  };
  if (ep.apiKey) headers.authorization = `Bearer ${ep.apiKey}`;
  return headers;
}

/** Combines the caller's abort signal with this call's own timeout. */
function callSignal(timeoutMs: number, external?: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs);
  return external ? AbortSignal.any([external, timeout]) : timeout;
}

function normalizeFinish(reason: unknown): FinishReason {
  switch (reason) {
    case "stop":
    case "length":
    case "tool_calls":
      return reason;
    case "function_call":
      return "tool_calls";
    case "content_filter":
      return "stop";
    default:
      return "stop";
  }
}

function readUsage(raw: unknown): Usage | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const u = raw as Record<string, unknown>;
  const prompt = typeof u.prompt_tokens === "number" ? u.prompt_tokens : 0;
  const completion = typeof u.completion_tokens === "number" ? u.completion_tokens : 0;
  if (!prompt && !completion) return undefined;
  return { promptTokens: prompt, completionTokens: completion };
}

/** Strips internal fields the wire protocol does not carry. */
function wireMessages(messages: ChatMessage[]): unknown[] {
  return messages.map((m) => {
    const out: Record<string, unknown> = { role: m.role, content: m.content };
    if (m.tool_calls?.length) {
      out.tool_calls = m.tool_calls.map((tc) => ({
        id: tc.id,
        type: tc.type,
        function: { name: tc.function.name, arguments: tc.function.arguments },
      }));
    }
    if (m.tool_call_id) out.tool_call_id = m.tool_call_id;
    if (m.name) out.name = m.name;
    return out;
  });
}

export function buildBody(
  ep: EndpointSpec,
  req: CompletionRequest,
  stream: boolean,
  caps?: EndpointCapabilities,
): Record<string, unknown> {
  const body: Record<string, unknown> = {
    model: ep.model,
    messages: wireMessages(req.messages),
    stream,
  };
  if (stream) body.stream_options = { include_usage: true };
  if (req.temperature !== undefined) body.temperature = req.temperature;
  if (req.maxTokens !== undefined) body.max_tokens = req.maxTokens;
  if (req.stop?.length) body.stop = req.stop;
  if (req.tools?.length && (caps?.toolCalls ?? true)) {
    body.tools = req.tools.map((t) => ({
      type: "function",
      function: { name: t.name, description: t.description, parameters: t.parameters },
    }));
    body.tool_choice = "auto";
  }
  if (req.jsonSchema && (caps?.jsonSchema ?? true)) {
    body.response_format = {
      type: "json_schema",
      json_schema: { name: "conduit_response", strict: true, schema: req.jsonSchema },
    };
  }
  return body;
}

async function readErrorBody(res: Response): Promise<string> {
  try {
    const text = await res.text();
    return text.slice(0, 600);
  } catch {
    return "<no body>";
  }
}

function wrapFetchError(err: unknown, ep: EndpointSpec, what: string): ProviderError {
  const e = err as Error & { code?: string };
  const aborted = e?.name === "AbortError" || e?.name === "TimeoutError";
  return new ProviderError({
    message: aborted
      ? `${what} to ${apiBase(ep.url)} aborted or timed out`
      : `${what} to ${apiBase(ep.url)} failed: ${e?.message ?? String(err)}`,
    url: apiBase(ep.url),
    model: ep.model,
    status: null,
    // An abort from the caller's own budget should not cascade into failover.
    retryable: !aborted,
    cause: err,
  });
}

/** Splits an SSE byte stream into `data:` payloads. */
export async function* sseLines(body: ReadableStream<Uint8Array>): AsyncGenerator<string> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let idx: number;
      // Events are separated by a blank line; tolerate both \n\n and \r\n\r\n.
      while ((idx = buffer.search(/\r?\n\r?\n/)) !== -1) {
        const rawEvent = buffer.slice(0, idx);
        buffer = buffer.slice(idx + buffer.slice(idx).match(/^\r?\n\r?\n/)![0].length);
        for (const line of rawEvent.split(/\r?\n/)) {
          if (line.startsWith("data:")) yield line.slice(5).trim();
        }
      }
    }
    for (const line of buffer.split(/\r?\n/)) {
      if (line.startsWith("data:")) yield line.slice(5).trim();
    }
  } finally {
    reader.releaseLock();
  }
}

export class OpenAICompatibleProvider implements ModelProvider {
  readonly id: string;
  readonly role: RoleName;
  readonly endpoint: EndpointSpec;
  private caps: EndpointCapabilities;
  private readonly defaultTimeoutMs: number;

  constructor(opts: {
    role: RoleName;
    endpoint: EndpointSpec;
    capabilities?: EndpointCapabilities;
    defaultTimeoutMs: number;
  }) {
    this.role = opts.role;
    this.endpoint = opts.endpoint;
    this.id = endpointId(opts.endpoint);
    this.caps = opts.capabilities ?? unknownCapabilities("not probed");
    this.defaultTimeoutMs = opts.defaultTimeoutMs;
  }

  get capabilities(): EndpointCapabilities {
    return this.caps;
  }

  setCapabilities(caps: EndpointCapabilities): void {
    this.caps = caps;
  }

  private get timeoutMs(): number {
    return this.endpoint.timeoutMs ?? this.defaultTimeoutMs;
  }

  async complete(req: CompletionRequest): Promise<CompletionResult> {
    const body = buildBody(this.endpoint, req, false, this.caps);
    let res: Response;
    try {
      res = await fetch(`${apiBase(this.endpoint.url)}/chat/completions`, {
        method: "POST",
        headers: authHeaders(this.endpoint),
        body: JSON.stringify(body),
        signal: callSignal(this.timeoutMs, req.signal),
      });
    } catch (err) {
      throw wrapFetchError(err, this.endpoint, "completion request");
    }
    if (!res.ok) {
      throw new ProviderError({
        message: `completion request to ${apiBase(this.endpoint.url)} returned ${res.status}: ${await readErrorBody(res)}`,
        url: apiBase(this.endpoint.url),
        model: this.endpoint.model,
        status: res.status,
      });
    }
    const json = (await res.json()) as Record<string, any>;
    const choice = json?.choices?.[0];
    const message = choice?.message ?? {};
    const toolCalls: ToolCall[] = Array.isArray(message.tool_calls)
      ? message.tool_calls.map((tc: any, i: number) => ({
          id: String(tc.id ?? `call_${i}`),
          type: "function" as const,
          function: {
            name: String(tc.function?.name ?? ""),
            arguments: String(tc.function?.arguments ?? "{}"),
          },
          index: i,
        }))
      : [];
    return {
      content: typeof message.content === "string" ? message.content : null,
      toolCalls,
      finishReason: toolCalls.length ? "tool_calls" : normalizeFinish(choice?.finish_reason),
      usage: readUsage(json?.usage) ?? emptyUsage(),
    };
  }

  async *stream(req: CompletionRequest): AsyncIterable<CompletionChunk> {
    // A backend that cannot stream still has to look like one to every caller.
    if (!this.caps.streaming && this.caps.probedAt > 0) {
      const result = await this.complete(req);
      if (result.content) yield { content: result.content };
      for (const tc of result.toolCalls) {
        yield {
          toolCallDelta: {
            index: tc.index ?? 0,
            id: tc.id,
            type: "function",
            function: { name: tc.function.name, arguments: tc.function.arguments },
          },
        };
      }
      yield { finishReason: result.finishReason, usage: result.usage };
      return;
    }

    const body = buildBody(this.endpoint, req, true, this.caps);
    let res: Response;
    try {
      res = await fetch(`${apiBase(this.endpoint.url)}/chat/completions`, {
        method: "POST",
        headers: { ...authHeaders(this.endpoint), accept: "text/event-stream" },
        body: JSON.stringify(body),
        signal: callSignal(this.timeoutMs, req.signal),
      });
    } catch (err) {
      throw wrapFetchError(err, this.endpoint, "streaming request");
    }
    if (!res.ok) {
      throw new ProviderError({
        message: `streaming request to ${apiBase(this.endpoint.url)} returned ${res.status}: ${await readErrorBody(res)}`,
        url: apiBase(this.endpoint.url),
        model: this.endpoint.model,
        status: res.status,
      });
    }
    if (!res.body) {
      throw new ProviderError({
        message: `streaming request to ${apiBase(this.endpoint.url)} returned no body`,
        url: apiBase(this.endpoint.url),
        model: this.endpoint.model,
        status: res.status,
      });
    }

    let usage: Usage | undefined;
    try {
      for await (const data of sseLines(res.body)) {
        if (!data || data === "[DONE]") continue;
        let parsed: Record<string, any>;
        try {
          parsed = JSON.parse(data);
        } catch {
          continue; // keep-alive or comment frame
        }
        const u = readUsage(parsed?.usage);
        if (u) usage = u;
        const choice = parsed?.choices?.[0];
        if (!choice) continue;
        const delta = choice.delta ?? {};
        if (typeof delta.content === "string" && delta.content.length) {
          yield { content: delta.content };
        }
        if (Array.isArray(delta.tool_calls)) {
          for (const tc of delta.tool_calls) {
            yield {
              toolCallDelta: {
                index: typeof tc.index === "number" ? tc.index : 0,
                ...(tc.id ? { id: String(tc.id) } : {}),
                type: "function",
                function: {
                  ...(tc.function?.name !== undefined ? { name: String(tc.function.name) } : {}),
                  ...(tc.function?.arguments !== undefined
                    ? { arguments: String(tc.function.arguments) }
                    : {}),
                },
              },
            };
          }
        }
        if (choice.finish_reason) {
          yield { finishReason: normalizeFinish(choice.finish_reason) };
        }
      }
    } catch (err) {
      throw wrapFetchError(err, this.endpoint, "streaming read");
    }
    if (usage) yield { usage };
  }

  async health(): Promise<{ ok: boolean; detail?: string }> {
    try {
      const res = await fetch(`${apiBase(this.endpoint.url)}/models`, {
        headers: authHeaders(this.endpoint),
        signal: AbortSignal.timeout(Math.min(this.timeoutMs, 10_000)),
      });
      if (res.ok) return { ok: true };
      // A 404 on /models still proves something is listening and speaking HTTP.
      if (res.status === 404 || res.status === 405) {
        return { ok: true, detail: `no /models endpoint (HTTP ${res.status})` };
      }
      return { ok: false, detail: `HTTP ${res.status}` };
    } catch (err) {
      return { ok: false, detail: (err as Error).message };
    }
  }
}
