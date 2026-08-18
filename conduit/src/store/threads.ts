import { createHash, randomUUID } from "node:crypto";
import type { Db } from "./db.js";
import type { ChatMessage, ToolCall } from "../providers/types.js";

/**
 * Thread history.
 *
 * Clients send full history in the OpenAI protocol, so this is not required for
 * correctness. It is stored anyway: traces need it, cross-agent context needs
 * it, and future clients that do not track history themselves will need it.
 */

export interface ThreadRow {
  id: string;
  created_at: number;
  updated_at: number;
  title: string | null;
  client_user: string | null;
  last_agent_id: string | null;
  last_route_at: number | null;
  turn_count: number;
  /** Consecutive turns handled by `last_agent_id`; sticky routing expires on it. */
  agent_turns: number;
  meta: string;
}

export interface StoredMessage {
  id: string;
  thread_id: string;
  seq: number;
  role: ChatMessage["role"];
  content: string | null;
  tool_calls: ToolCall[] | null;
  tool_call_id: string | null;
  name: string | null;
  agent_id: string | null;
  created_at: number;
}

/**
 * Thread identity comes from the `X-Conduit-Thread` header when a client sends
 * one, and otherwise from a hash of the first user message plus the client's
 * `user` field - stable enough that a UI which resends full history lands on the
 * same thread every turn.
 */
export function deriveThreadId(opts: {
  header?: string | null;
  firstUserMessage?: string | null;
  user?: string | null;
}): string {
  if (opts.header && opts.header.trim()) return opts.header.trim().slice(0, 128);
  const hash = createHash("sha256");
  hash.update(opts.user ?? "");
  hash.update(" ");
  hash.update(opts.firstUserMessage ?? "");
  return `t_${hash.digest("hex").slice(0, 24)}`;
}

export class ThreadStore {
  constructor(private readonly db: Db) {}

  ensure(id: string, clientUser?: string | null): ThreadRow {
    const now = Date.now();
    this.db
      .prepare(
        `INSERT INTO threads (id, created_at, updated_at, client_user)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET updated_at = excluded.updated_at`,
      )
      .run(id, now, now, clientUser ?? null);
    return this.get(id)!;
  }

  get(id: string): ThreadRow | null {
    return (this.db.prepare(`SELECT * FROM threads WHERE id = ?`).get(id) as ThreadRow) ?? null;
  }

  /**
   * Records which agent handled a turn. `agent_turns` counts how many
   * consecutive turns the same agent has handled, which is what sticky routing
   * expires on.
   */
  recordRoute(threadId: string, agentId: string): void {
    const now = Date.now();
    this.db
      .prepare(
        `UPDATE threads
            SET agent_turns = CASE WHEN last_agent_id = @agent THEN agent_turns + 1 ELSE 1 END,
                last_agent_id = @agent,
                last_route_at = @now,
                turn_count = turn_count + 1,
                updated_at = @now
          WHERE id = @id`,
      )
      .run({ agent: agentId, now, id: threadId });
  }

  setTitle(threadId: string, title: string): void {
    this.db
      .prepare(`UPDATE threads SET title = ?, updated_at = ? WHERE id = ?`)
      .run(title, Date.now(), threadId);
  }

  nextSeq(threadId: string): number {
    const row = this.db
      .prepare(`SELECT COALESCE(MAX(seq), -1) AS s FROM messages WHERE thread_id = ?`)
      .get(threadId) as { s: number };
    return row.s + 1;
  }

  append(threadId: string, messages: ChatMessage[], agentId?: string | null): void {
    if (!messages.length) return;
    let seq = this.nextSeq(threadId);
    const stmt = this.db.prepare(
      `INSERT INTO messages (id, thread_id, seq, role, content, tool_calls, tool_call_id, name, agent_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const now = Date.now();
    const insertAll = this.db.transaction(() => {
      for (const m of messages) {
        stmt.run(
          randomUUID(),
          threadId,
          seq++,
          m.role,
          m.content,
          m.tool_calls ? JSON.stringify(m.tool_calls) : null,
          m.tool_call_id ?? null,
          m.name ?? null,
          agentId ?? null,
          now,
        );
      }
      this.db.prepare(`UPDATE threads SET updated_at = ? WHERE id = ?`).run(now, threadId);
    });
    insertAll();
  }

  history(threadId: string, limit = 200): StoredMessage[] {
    const rows = this.db
      .prepare(`SELECT * FROM messages WHERE thread_id = ? ORDER BY seq DESC LIMIT ?`)
      .all(threadId, limit) as Array<Record<string, any>>;
    return rows.reverse().map((r) => ({
      id: r.id,
      thread_id: r.thread_id,
      seq: r.seq,
      role: r.role,
      content: r.content,
      tool_calls: r.tool_calls ? (JSON.parse(r.tool_calls) as ToolCall[]) : null,
      tool_call_id: r.tool_call_id,
      name: r.name,
      agent_id: r.agent_id,
      created_at: r.created_at,
    }));
  }

  messageCount(threadId: string): number {
    const row = this.db
      .prepare(`SELECT COUNT(*) AS c FROM messages WHERE thread_id = ?`)
      .get(threadId) as { c: number };
    return row.c;
  }

  getSummary(threadId: string, upToSeq: number): string | null {
    const row = this.db
      .prepare(`SELECT summary FROM summaries WHERE thread_id = ? AND up_to_seq = ?`)
      .get(threadId, upToSeq) as { summary: string } | undefined;
    return row?.summary ?? null;
  }

  putSummary(threadId: string, upToSeq: number, summary: string): void {
    this.db
      .prepare(
        `INSERT INTO summaries (thread_id, up_to_seq, summary, created_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(thread_id, up_to_seq) DO UPDATE SET summary = excluded.summary`,
      )
      .run(threadId, upToSeq, summary, Date.now());
  }

  recentThreads(limit = 50): ThreadRow[] {
    return this.db
      .prepare(`SELECT * FROM threads ORDER BY updated_at DESC LIMIT ?`)
      .all(limit) as ThreadRow[];
  }
}
