import { randomUUID } from "node:crypto";
import type { SpanType, TraceStore } from "../store/traces.js";

/**
 * Multi-agent systems are undebuggable without this. Every request gets a trace
 * id (returned in `X-Conduit-Trace`) and a tree of spans recorded to SQLite.
 * Spans are written synchronously - better-sqlite3 is synchronous anyway, and a
 * buffered writer would lose exactly the spans of a crashed request.
 */

export interface Span {
  readonly id: string;
  readonly traceId: string;
  /** Opens a child span. */
  child(type: SpanType, name: string, attrs?: Record<string, unknown>): Span;
  /** Merges attributes into the span without ending it. */
  set(attrs: Record<string, unknown>): void;
  end(attrs?: Record<string, unknown>): void;
  fail(error: unknown, attrs?: Record<string, unknown>): void;
}

export interface Trace {
  readonly id: string;
  readonly root: Span;
  end(opts: { status: string; finalAgent?: string | null; error?: string | null }): void;
}

const MAX_ATTR_BYTES = 2048;

/** Truncates any string attribute that would otherwise bloat the row. */
export function truncateAttrs(attrs: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(attrs)) {
    if (typeof v === "string" && v.length > MAX_ATTR_BYTES) {
      out[k] = `${v.slice(0, MAX_ATTR_BYTES)}... [truncated ${v.length - MAX_ATTR_BYTES} chars]`;
    } else if (v !== undefined && typeof v === "object" && v !== null) {
      let json: string;
      try {
        json = JSON.stringify(v);
      } catch {
        json = "[unserializable]";
      }
      out[k] = json.length > MAX_ATTR_BYTES ? `${json.slice(0, MAX_ATTR_BYTES)}... [truncated]` : v;
    } else if (v !== undefined) {
      out[k] = v;
    }
  }
  return out;
}

class SqliteSpan implements Span {
  readonly id = `sp_${randomUUID().replace(/-/g, "").slice(0, 20)}`;
  private attrs: Record<string, unknown>;
  private ended = false;

  constructor(
    private readonly store: TraceStore,
    readonly traceId: string,
    private readonly parentId: string | null,
    type: SpanType,
    name: string,
    attrs: Record<string, unknown>,
  ) {
    this.attrs = truncateAttrs(attrs);
    this.store.startSpan({
      id: this.id,
      traceId,
      parentId: this.parentId,
      type,
      name,
      attrs: this.attrs,
    });
  }

  child(type: SpanType, name: string, attrs: Record<string, unknown> = {}): Span {
    return new SqliteSpan(this.store, this.traceId, this.id, type, name, attrs);
  }

  set(attrs: Record<string, unknown>): void {
    this.attrs = { ...this.attrs, ...truncateAttrs(attrs) };
  }

  end(attrs: Record<string, unknown> = {}): void {
    if (this.ended) return;
    this.ended = true;
    this.set(attrs);
    this.store.endSpan(this.id, "ok", this.attrs);
  }

  fail(error: unknown, attrs: Record<string, unknown> = {}): void {
    if (this.ended) return;
    this.ended = true;
    this.set({ ...attrs, error: error instanceof Error ? error.message : String(error) });
    this.store.endSpan(this.id, "error", this.attrs);
  }
}

/** A span that records nothing. Used by unit tests and by dry-run CLI paths. */
export const noopSpan: Span = {
  id: "noop",
  traceId: "noop",
  child: () => noopSpan,
  set: () => {},
  end: () => {},
  fail: () => {},
};

export const noopTrace: Trace = {
  id: "noop",
  root: noopSpan,
  end: () => {},
};

export class Tracer {
  constructor(private readonly store: TraceStore) {}

  start(opts: {
    threadId?: string | null;
    modelField?: string | null;
    client?: string | null;
  }): Trace {
    const id = `tr_${randomUUID().replace(/-/g, "").slice(0, 24)}`;
    this.store.createTrace({
      id,
      threadId: opts.threadId ?? null,
      modelField: opts.modelField ?? null,
      client: opts.client ?? null,
    });
    const root = new SqliteSpan(this.store, id, null, "request", "request", {
      thread_id: opts.threadId ?? null,
      model_field: opts.modelField ?? null,
      client: opts.client ?? null,
    });
    const store = this.store;
    return {
      id,
      root,
      end(endOpts) {
        root.end({ status: endOpts.status, final_agent: endOpts.finalAgent ?? null });
        store.endTrace(id, endOpts);
      },
    };
  }
}
