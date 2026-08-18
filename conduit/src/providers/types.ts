/**
 * The inference seam.
 *
 * Conduit knows exactly three things about an inference endpoint: a URL, an
 * optional API key, and a model name. Nothing in this file or its implementors
 * may branch on which engine, host, or vendor is answering.
 */

/**
 * Free-form role name from config. "default" and "fast" are the only two names
 * permitted to appear anywhere in src/; every other role reaches the code as an
 * opaque string carried in from a manifest.
 */
export type RoleName = string;

export interface ToolSpec {
  name: string;
  description: string;
  /** JSON Schema for the tool's arguments. */
  parameters: Record<string, unknown>;
}

export interface ToolCall {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
  /** Position in the assistant message's tool-call array; used to merge deltas. */
  index?: number;
}

/** A partial tool call arriving over a stream. `index` identifies which call it belongs to. */
export type ToolCallDelta = Partial<Omit<ToolCall, "function">> & {
  index: number;
  function?: { name?: string; arguments?: string };
};

export interface ChatMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string | null;
  tool_calls?: ToolCall[];
  tool_call_id?: string;
  name?: string;
}

export interface CompletionRequest {
  messages: ChatMessage[];
  tools?: ToolSpec[];
  temperature?: number;
  maxTokens?: number;
  stop?: string[];
  /** JSON Schema for constrained decoding. Providers that support it MUST use it. */
  jsonSchema?: object;
  signal?: AbortSignal;
}

export type FinishReason = "stop" | "length" | "tool_calls" | "error";

export interface Usage {
  promptTokens: number;
  completionTokens: number;
}

export function emptyUsage(): Usage {
  return { promptTokens: 0, completionTokens: 0 };
}

export function addUsage(a: Usage, b: Usage | undefined): Usage {
  if (!b) return a;
  return {
    promptTokens: a.promptTokens + b.promptTokens,
    completionTokens: a.completionTokens + b.completionTokens,
  };
}

export interface CompletionResult {
  content: string | null;
  toolCalls: ToolCall[];
  finishReason: FinishReason;
  usage: Usage;
}

export interface CompletionChunk {
  content?: string;
  toolCallDelta?: ToolCallDelta;
  finishReason?: FinishReason;
  usage?: Usage;
}

export interface EndpointCapabilities {
  /** Native tool/function calling accepted in the request. */
  toolCalls: boolean;
  /** Constrained decoding via response_format / json_schema. */
  jsonSchema: boolean;
  streaming: boolean;
  contextLength: number | null;
  reachable: boolean;
  probedAt: number;
  /** Human-readable note explaining an unreachable endpoint or a skipped probe. */
  detail?: string;
}

export function unknownCapabilities(detail?: string): EndpointCapabilities {
  return {
    toolCalls: false,
    jsonSchema: false,
    streaming: false,
    contextLength: null,
    reachable: false,
    probedAt: 0,
    detail,
  };
}

export interface ModelProvider {
  readonly id: string;
  readonly role: RoleName;
  readonly capabilities: EndpointCapabilities;
  complete(req: CompletionRequest): Promise<CompletionResult>;
  stream(req: CompletionRequest): AsyncIterable<CompletionChunk>;
  health(): Promise<{ ok: boolean; detail?: string }>;
}

/** Raised for any failure talking to an endpoint. `retryable` drives failover. */
export class ProviderError extends Error {
  readonly status: number | null;
  readonly url: string;
  readonly model: string;
  readonly retryable: boolean;

  constructor(opts: {
    message: string;
    url: string;
    model: string;
    status?: number | null;
    retryable?: boolean;
    cause?: unknown;
  }) {
    super(opts.message, opts.cause ? { cause: opts.cause } : undefined);
    this.name = "ProviderError";
    this.status = opts.status ?? null;
    this.url = opts.url;
    this.model = opts.model;
    // Connection-level failures and 5xx are worth trying the next endpoint for.
    // A 4xx means the request itself is wrong and will fail identically elsewhere.
    this.retryable = opts.retryable ?? (opts.status === undefined || opts.status === null || opts.status >= 500);
  }
}

/** Raised when a role has no reachable endpoint. Surfaces to clients as a 503. */
export class RoleUnavailableError extends Error {
  constructor(
    readonly role: RoleName,
    readonly attempts: Array<{ url: string; model: string; detail: string }>,
  ) {
    const lines = attempts.map((a) => `  - ${a.url} (model ${a.model}): ${a.detail}`).join("\n");
    super(
      `No reachable endpoint for role "${role}". Attempted:\n${lines || "  (no endpoints declared)"}`,
    );
    this.name = "RoleUnavailableError";
  }
}
