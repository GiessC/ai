import Database from "better-sqlite3";
import { readdirSync, readFileSync, mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { Logger } from "../observability/log.js";

export type Db = Database.Database;

const HERE = dirname(fileURLToPath(import.meta.url));

/** Migrations live beside this file both in src/ (tsx) and dist/ (compiled). */
function migrationsDir(): string {
  return resolve(HERE, "migrations");
}

export interface OpenDbOptions {
  path: string;
  logger?: Logger;
}

export function openDb(opts: OpenDbOptions): Db {
  if (opts.path !== ":memory:") mkdirSync(dirname(resolve(opts.path)), { recursive: true });
  const db = new Database(opts.path);
  db.pragma("journal_mode = WAL");
  db.pragma("synchronous = NORMAL");
  db.pragma("foreign_keys = ON");
  db.pragma("busy_timeout = 5000");
  runMigrations(db, opts.logger);
  return db;
}

/**
 * Applies every un-applied .sql file in name order inside one transaction each.
 * Re-running on an up-to-date database is a no-op.
 */
export function runMigrations(db: Db, logger?: Logger): string[] {
  db.exec(
    `CREATE TABLE IF NOT EXISTS _migrations (
       name       TEXT PRIMARY KEY,
       applied_at INTEGER NOT NULL
     )`,
  );
  const applied = new Set(
    db.prepare(`SELECT name FROM _migrations`).all().map((r) => (r as { name: string }).name),
  );
  const dir = migrationsDir();
  let files: string[];
  try {
    files = readdirSync(dir).filter((f) => f.endsWith(".sql")).sort();
  } catch {
    throw new Error(`Migrations directory not found at ${dir}`);
  }
  const ran: string[] = [];
  const record = db.prepare(`INSERT INTO _migrations (name, applied_at) VALUES (?, ?)`);
  for (const file of files) {
    if (applied.has(file)) continue;
    const sql = readFileSync(join(dir, file), "utf8");
    const apply = db.transaction(() => {
      db.exec(sql);
      record.run(file, Date.now());
    });
    apply();
    ran.push(file);
    logger?.info({ migration: file }, "applied migration");
  }
  return ran;
}
