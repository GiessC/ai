import { randomUUID } from "node:crypto";
import type { Db } from "./db.js";

/**
 * Long-term facts, FTS5-backed.
 *
 * No embeddings and no vector database in v1. FTS5 is free, synchronous, needs
 * no extra service, and is sufficient at personal scale. If retrieval quality
 * becomes a real observed problem, sqlite-vec is the upgrade path and the tool
 * signatures below do not change.
 */

export type MemoryScope = "shared" | "agent" | "none";

export interface Fact {
  id: string;
  fact: string;
  tags: string[];
  scope: string;
  agent_id: string | null;
  created_at: number;
}

/**
 * FTS5 MATCH treats a lot of punctuation as query syntax, and the text here
 * arrives from a model. Split into word characters, quote each term, and OR
 * them together rather than passing raw input to the matcher.
 */
export function toMatchQuery(raw: string): string | null {
  const terms = raw
    .toLowerCase()
    .split(/[^0-9a-z_À-ɏ]+/i)
    .filter((t) => t.length >= 2)
    .slice(0, 24);
  if (!terms.length) return null;
  return terms.map((t) => `"${t.replace(/"/g, "")}"`).join(" OR ");
}

export class MemoryStore {
  constructor(private readonly db: Db) {}

  write(opts: {
    fact: string;
    tags?: string[];
    scope: MemoryScope;
    agentId: string;
    threadId?: string | null;
    maxChars: number;
  }): Fact {
    const id = randomUUID();
    const text = opts.fact.trim().slice(0, opts.maxChars);
    const tags = Array.from(new Set((opts.tags ?? []).map((t) => t.trim()).filter(Boolean)));
    const scope = opts.scope === "agent" ? "agent" : "shared";
    const now = Date.now();
    this.db
      .prepare(
        `INSERT INTO facts (id, fact, tags, scope, agent_id, thread_id, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        text,
        JSON.stringify(tags),
        scope,
        scope === "agent" ? opts.agentId : null,
        opts.threadId ?? null,
        now,
      );
    return {
      id,
      fact: text,
      tags,
      scope,
      agent_id: scope === "agent" ? opts.agentId : null,
      created_at: now,
    };
  }

  search(opts: { query: string; scope: MemoryScope; agentId: string; limit?: number }): Fact[] {
    if (opts.scope === "none") return [];
    const limit = Math.max(1, Math.min(opts.limit ?? 5, 50));
    const match = toMatchQuery(opts.query);
    const scopeClause =
      opts.scope === "agent" ? `f.scope = 'agent' AND f.agent_id = @agent` : `f.scope = 'shared'`;

    if (!match) {
      const rows = this.db
        .prepare(`SELECT f.* FROM facts f WHERE ${scopeClause} ORDER BY f.created_at DESC LIMIT @limit`)
        .all({ agent: opts.agentId, limit }) as Array<Record<string, any>>;
      return rows.map(rowToFact);
    }

    const rows = this.db
      .prepare(
        `SELECT f.*, bm25(facts_fts) AS score
           FROM facts_fts
           JOIN facts f ON f.rowid = facts_fts.rowid
          WHERE facts_fts MATCH @match AND ${scopeClause}
          ORDER BY score
          LIMIT @limit`,
      )
      .all({ match, agent: opts.agentId, limit }) as Array<Record<string, any>>;
    return rows.map(rowToFact);
  }

  count(): number {
    return (this.db.prepare(`SELECT COUNT(*) AS c FROM facts`).get() as { c: number }).c;
  }
}

function rowToFact(r: Record<string, any>): Fact {
  return {
    id: r.id,
    fact: r.fact,
    tags: safeTags(r.tags),
    scope: r.scope,
    agent_id: r.agent_id,
    created_at: r.created_at,
  };
}

function safeTags(raw: unknown): string[] {
  if (typeof raw !== "string") return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.map(String) : [];
  } catch {
    return [];
  }
}
