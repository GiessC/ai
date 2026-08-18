import type { EndpointCapabilities } from "./types.js";
import { apiBase, endpointId, type EndpointSpec } from "./openaiCompatible.js";

/**
 * Capabilities are probed, never assumed. Any OpenAI-compatible server is
 * permitted as a backend, and they differ in tool-call support, constrained
 * decoding, context reporting, and streaming. Every consumer of a capability
 * has a fallback path (see the degradation table in the deployment docs).
 */

export interface ProbeOptions {
  timeoutMs: number;
  /** Cache lifetime for a successful probe. */
  ttlMs: number;
}

/** Field names different servers use to report a model's context window. */
const CONTEXT_FIELDS = [
  "context_length",
  "max_context_length",
  "max_model_len",
  "max_position_embeddings",
  "n_ctx",
  "context_window",
  "max_input_tokens",
];

function digForContext(value: unknown, depth = 0): number | null {
  if (depth > 4 || !value || typeof value !== "object") return null;
  const obj = value as Record<string, unknown>;
  for (const field of CONTEXT_FIELDS) {
    const found = obj[field];
    if (typeof found === "number" && Number.isFinite(found) && found > 0) return found;
    if (typeof found === "string" && /^\d+$/.test(found)) return Number(found);
  }
  for (const nested of Object.values(obj)) {
    if (nested && typeof nested === "object" && !Array.isArray(nested)) {
      const found = digForContext(nested, depth + 1);
      if (found) return found;
    }
  }
  return null;
}

function headers(ep: EndpointSpec, accept = "application/json"): Record<string, string> {
  const h: Record<string, string> = {
    "content-type": "application/json",
    accept,
    ...(ep.headers ?? {}),
  };
  if (ep.apiKey) h.authorization = `Bearer ${ep.apiKey}`;
  return h;
}

interface ModelsProbe {
  reachable: boolean;
  contextLength: number | null;
  detail?: string;
}

/** Step 1: read `GET /models`. Cheap, and often the only source of a context length. */
async function probeModels(ep: EndpointSpec, timeoutMs: number): Promise<ModelsProbe> {
  try {
    const res = await fetch(`${apiBase(ep.url)}/models`, {
      headers: headers(ep),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) {
      // Something is listening; it just does not implement this route.
      if (res.status === 404 || res.status === 405) {
        return { reachable: true, contextLength: null, detail: `no /models route (HTTP ${res.status})` };
      }
      return { reachable: false, contextLength: null, detail: `GET /models returned HTTP ${res.status}` };
    }
    const json = (await res.json()) as Record<string, any>;
    const list: unknown[] = Array.isArray(json?.data) ? json.data : Array.isArray(json) ? json : [];
    const match =
      list.find((m) => (m as any)?.id === ep.model) ??
      list.find((m) => typeof (m as any)?.id === "string" && (m as any).id.includes(ep.model));
    return { reachable: true, contextLength: digForContext(match) ?? digForContext(json) };
  } catch (err) {
    return { reachable: false, contextLength: null, detail: (err as Error).message };
  }
}

interface MiniResult {
  ok: boolean;
  status: number | null;
  text: string;
  detail?: string;
}

/** Sends one minimal completion and reports whether the server accepted it. */
async function miniCompletion(
  ep: EndpointSpec,
  timeoutMs: number,
  extra: Record<string, unknown>,
  stream = false,
): Promise<MiniResult> {
  const body = {
    model: ep.model,
    messages: [{ role: "user", content: "hi" }],
    max_tokens: 24,
    temperature: 0,
    stream,
    ...extra,
  };
  try {
    const res = await fetch(`${apiBase(ep.url)}/chat/completions`, {
      method: "POST",
      headers: headers(ep, stream ? "text/event-stream" : "application/json"),
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await res.text();
    return { ok: res.ok, status: res.status, text: text.slice(0, 4000) };
  } catch (err) {
    return { ok: false, status: null, text: "", detail: (err as Error).message };
  }
}

const TOOL_PROBE = {
  tools: [
    {
      type: "function",
      function: {
        name: "conduit_probe",
        description: "A probe tool. Do not call it.",
        parameters: {
          type: "object",
          properties: { ok: { type: "boolean" } },
          required: ["ok"],
          additionalProperties: false,
        },
      },
    },
  ],
  tool_choice: "auto",
};

const SCHEMA_PROBE = {
  response_format: {
    type: "json_schema",
    json_schema: {
      name: "conduit_probe",
      strict: true,
      schema: {
        type: "object",
        properties: { ok: { type: "boolean" } },
        required: ["ok"],
        additionalProperties: false,
      },
    },
  },
  messages: [{ role: "user", content: "Reply with {\"ok\": true}" }],
};

function extractContent(text: string): string {
  try {
    const json = JSON.parse(text);
    const content = json?.choices?.[0]?.message?.content;
    return typeof content === "string" ? content : "";
  } catch {
    return "";
  }
}

/** Probes one endpoint. Never throws; an unreachable endpoint is a result, not an error. */
export async function probeEndpoint(
  ep: EndpointSpec,
  opts: ProbeOptions,
): Promise<EndpointCapabilities> {
  const probedAt = Date.now();
  const models = await probeModels(ep, opts.timeoutMs);

  // A failed /models does not prove the endpoint is down — confirm with a real call.
  let reachable = models.reachable;
  let detail = models.detail;
  let baseline: MiniResult | null = null;
  if (!reachable) {
    baseline = await miniCompletion(ep, opts.timeoutMs, {});
    if (baseline.ok) {
      reachable = true;
      detail = undefined;
    } else {
      return {
        toolCalls: false,
        jsonSchema: false,
        streaming: false,
        contextLength: models.contextLength,
        reachable: false,
        probedAt,
        detail: baseline.detail ?? `${detail ?? ""} chat/completions returned HTTP ${baseline.status}`.trim(),
      };
    }
  }

  const [streamProbe, toolProbe, schemaProbe] = await Promise.all([
    miniCompletion(ep, opts.timeoutMs, {}, true),
    miniCompletion(ep, opts.timeoutMs, TOOL_PROBE),
    miniCompletion(ep, opts.timeoutMs, SCHEMA_PROBE),
  ]);

  // Streaming counts only if we actually got SSE frames back.
  const streaming = streamProbe.ok && /(^|\n)data:/.test(streamProbe.text);

  // Tool support counts if the server accepted a request carrying `tools`.
  // Rejecting it with a 4xx is the unambiguous "no"; a 5xx is ambiguous, so
  // take the conservative reading and treat it as unsupported.
  const toolCalls = toolProbe.ok;

  // Constrained decoding counts only if the server both accepted the schema and
  // returned content that parses as JSON. Servers that accept and ignore
  // response_format are common enough that acceptance alone proves nothing.
  let jsonSchema = false;
  if (schemaProbe.ok) {
    const content = extractContent(schemaProbe.text);
    try {
      const value = JSON.parse(content);
      jsonSchema = value !== null && typeof value === "object";
    } catch {
      jsonSchema = false;
    }
  }

  return {
    toolCalls,
    jsonSchema,
    streaming,
    contextLength: models.contextLength,
    reachable: true,
    probedAt,
    detail,
  };
}

interface CacheEntry {
  caps: EndpointCapabilities;
  expiresAt: number;
}

/** TTL cache of probe results, keyed by endpoint identity. */
export class CapabilityCache {
  private readonly entries = new Map<string, CacheEntry>();
  private readonly inflight = new Map<string, Promise<EndpointCapabilities>>();

  constructor(private readonly opts: ProbeOptions) {}

  peek(ep: EndpointSpec): EndpointCapabilities | null {
    const entry = this.entries.get(endpointId(ep));
    if (!entry) return null;
    return entry.caps;
  }

  /** Returns cached capabilities, probing if absent or expired. */
  async get(ep: EndpointSpec, force = false): Promise<EndpointCapabilities> {
    const key = endpointId(ep);
    const entry = this.entries.get(key);
    if (!force && entry && entry.expiresAt > Date.now()) return entry.caps;

    const existing = this.inflight.get(key);
    if (existing && !force) return existing;

    const promise = probeEndpoint(ep, this.opts)
      .then((caps) => {
        // An unreachable endpoint is re-probed sooner so recovery is quick and
        // does not need a restart.
        const ttl = caps.reachable ? this.opts.ttlMs : Math.min(this.opts.ttlMs, 15_000);
        this.entries.set(key, { caps, expiresAt: Date.now() + ttl });
        return caps;
      })
      .finally(() => {
        this.inflight.delete(key);
      });
    this.inflight.set(key, promise);
    return promise;
  }

  invalidate(ep?: EndpointSpec): void {
    if (ep) this.entries.delete(endpointId(ep));
    else this.entries.clear();
  }

  /** Marks an endpoint unreachable after a live failure so failover sticks. */
  markUnreachable(ep: EndpointSpec, detail: string): void {
    const key = endpointId(ep);
    const previous = this.entries.get(key)?.caps;
    this.entries.set(key, {
      caps: {
        toolCalls: previous?.toolCalls ?? false,
        jsonSchema: previous?.jsonSchema ?? false,
        streaming: previous?.streaming ?? false,
        contextLength: previous?.contextLength ?? null,
        reachable: false,
        probedAt: Date.now(),
        detail,
      },
      expiresAt: Date.now() + 15_000,
    });
  }
}
