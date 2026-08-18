import type { Db } from "./db.js";

/** Persistence for traces and spans. The tracer owns the shape; this owns the rows. */

export type SpanType =
  | "request"
  | "route"
  | "model_call"
  | "tool_call"
  | "handoff"
  | "memory"
  | "agent";

export interface TraceRow {
  id: string;
  thread_id: string | null;
  started_at: number;
  ended_at: number | null;
  model_field: string | null;
  client: string | null;
  final_agent: string | null;
  status: string;
  error: string | null;
}

export interface SpanRow {
  id: string;
  trace_id: string;
  parent_id: string | null;
  type: SpanType;
  name: string;
  started_at: number;
  ended_at: number | null;
  status: string;
  attrs: Record<string, unknown>;
}

export class TraceStore {
  constructor(private readonly db: Db) {}

  createTrace(row: {
    id: string;
    threadId?: string | null;
    modelField?: string | null;
    client?: string | null;
  }): void {
    this.db
      .prepare(
        `INSERT OR REPLACE INTO traces (id, thread_id, started_at, model_field, client, status)
         VALUES (?, ?, ?, ?, ?, 'running')`,
      )
      .run(row.id, row.threadId ?? null, Date.now(), row.modelField ?? null, row.client ?? null);
  }

  endTrace(id: string, opts: { status: string; finalAgent?: string | null; error?: string | null }): void {
    this.db
      .prepare(
        `UPDATE traces SET ended_at = ?, status = ?, final_agent = ?, error = ? WHERE id = ?`,
      )
      .run(Date.now(), opts.status, opts.finalAgent ?? null, opts.error ?? null, id);
  }

  startSpan(row: {
    id: string;
    traceId: string;
    parentId: string | null;
    type: SpanType;
    name: string;
    attrs: Record<string, unknown>;
  }): void {
    this.db
      .prepare(
        `INSERT INTO spans (id, trace_id, parent_id, type, name, started_at, status, attrs)
         VALUES (?, ?, ?, ?, ?, ?, 'running', ?)`,
      )
      .run(row.id, row.traceId, row.parentId, row.type, row.name, Date.now(), JSON.stringify(row.attrs));
  }

  endSpan(id: string, status: string, attrs: Record<string, unknown>): void {
    this.db
      .prepare(`UPDATE spans SET ended_at = ?, status = ?, attrs = ? WHERE id = ?`)
      .run(Date.now(), status, JSON.stringify(attrs), id);
  }

  getTrace(id: string): TraceRow | null {
    return (this.db.prepare(`SELECT * FROM traces WHERE id = ?`).get(id) as TraceRow) ?? null;
  }

  listTraces(limit = 25): TraceRow[] {
    return this.db
      .prepare(`SELECT * FROM traces ORDER BY started_at DESC LIMIT ?`)
      .all(Math.max(1, Math.min(limit, 500))) as TraceRow[];
  }

  latestTrace(): TraceRow | null {
    return (
      (this.db.prepare(`SELECT * FROM traces ORDER BY started_at DESC LIMIT 1`).get() as TraceRow) ??
      null
    );
  }

  spans(traceId: string): SpanRow[] {
    const rows = this.db
      .prepare(`SELECT * FROM spans WHERE trace_id = ? ORDER BY started_at ASC, rowid ASC`)
      .all(traceId) as Array<Record<string, any>>;
    return rows.map((r) => ({
      id: r.id,
      trace_id: r.trace_id,
      parent_id: r.parent_id,
      type: r.type,
      name: r.name,
      started_at: r.started_at,
      ended_at: r.ended_at,
      status: r.status,
      attrs: safeJson(r.attrs),
    }));
  }

  /** Drops traces older than the retention window. Returns how many were removed. */
  prune(olderThanMs: number): number {
    if (olderThanMs <= 0) return 0;
    const cutoff = Date.now() - olderThanMs;
    const info = this.db.prepare(`DELETE FROM traces WHERE started_at < ?`).run(cutoff);
    return info.changes;
  }
}

function safeJson(raw: unknown): Record<string, unknown> {
  if (typeof raw !== "string") return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}
