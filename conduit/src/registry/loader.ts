import { EventEmitter } from "node:events";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { parse as parseYaml } from "yaml";
import chokidar, { type FSWatcher } from "chokidar";
import type { Logger } from "../observability/log.js";
import {
  AgentManifestSchema,
  formatManifestError,
  type LoadedAgent,
  type RegistryError,
} from "./schema.js";

/**
 * Reads agents/*.yaml, validates them, and hot-reloads on change.
 *
 * An invalid manifest is rejected with a precise error and must not take down
 * the registry or any other agent: the bad file is skipped, its error is kept
 * for `doctor` and `/v1/agents`, and everything else keeps working.
 */

export interface RegistryOptions {
  dir: string;
  promptsDir: string;
  /** Base directory that `file:` prompt references resolve against. */
  baseDir: string;
  watch: boolean;
  debounceMs: number;
  logger: Logger;
}

export interface RegistrySnapshot {
  agents: LoadedAgent[];
  errors: RegistryError[];
  loadedAt: number;
}

const PROMPT_PREFIX = "file:";

function resolvePrompt(
  raw: string,
  opts: { baseDir: string; promptsDir: string },
): string {
  if (!raw.startsWith(PROMPT_PREFIX)) return raw;
  const ref = raw.slice(PROMPT_PREFIX.length).trim();
  const candidates = isAbsolute(ref)
    ? [ref]
    : [resolve(opts.baseDir, ref), resolve(opts.promptsDir, ref)];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return readFileSync(candidate, "utf8").trim();
  }
  throw new Error(
    `system prompt file not found. Tried: ${candidates.join(", ")}`,
  );
}

function compilePatterns(patterns: string[], onBad: (p: string, err: string) => void): RegExp[] {
  const out: RegExp[] = [];
  for (const p of patterns) {
    try {
      out.push(new RegExp(p, "i"));
    } catch (err) {
      onBad(p, (err as Error).message);
    }
  }
  return out;
}

export class AgentRegistry extends EventEmitter {
  private snapshot: RegistrySnapshot = { agents: [], errors: [], loadedAt: 0 };
  private watcher: FSWatcher | null = null;
  private debounceTimer: NodeJS.Timeout | null = null;
  private ready: Promise<void> = Promise.resolve();

  constructor(private readonly opts: RegistryOptions) {
    super();
  }

  /** Reads and validates every manifest in the agents directory. */
  load(): RegistrySnapshot {
    const agents: LoadedAgent[] = [];
    const errors: RegistryError[] = [];
    const dir = this.opts.dir;

    let files: string[] = [];
    if (!existsSync(dir)) {
      errors.push({ file: dir, message: `agents directory ${dir} does not exist` });
    } else {
      files = readdirSync(dir)
        .filter((f) => /\.ya?ml$/i.test(f))
        .sort();
    }

    const seen = new Map<string, string>();
    for (const file of files) {
      const path = join(dir, file);
      try {
        const raw = parseYaml(readFileSync(path, "utf8"));
        if (raw === null || typeof raw !== "object") {
          errors.push({ file: path, message: `${path} did not contain a YAML mapping` });
          continue;
        }
        const parsed = AgentManifestSchema.safeParse(raw);
        if (!parsed.success) {
          errors.push({ file: path, message: formatManifestError(path, parsed.error) });
          continue;
        }
        const manifest = parsed.data;
        const previous = seen.get(manifest.id);
        if (previous) {
          errors.push({
            file: path,
            message: `duplicate agent id "${manifest.id}" (already defined in ${previous})`,
          });
          continue;
        }

        const systemPrompt = resolvePrompt(manifest.systemPrompt, {
          baseDir: this.opts.baseDir,
          promptsDir: this.opts.promptsDir,
        });

        const patterns = compilePatterns(manifest.routing.patterns, (p, err) => {
          errors.push({
            file: path,
            message: `agent "${manifest.id}" has an invalid routing pattern ${JSON.stringify(p)}: ${err}`,
          });
        });

        seen.set(manifest.id, path);
        agents.push({
          manifest,
          systemPrompt,
          file: path,
          patterns,
          available: manifest.enabled,
          unavailableReason: manifest.enabled ? null : "disabled in manifest",
        });
      } catch (err) {
        errors.push({ file: path, message: `${path}: ${(err as Error).message}` });
      }
    }

    this.snapshot = { agents, errors, loadedAt: Date.now() };
    this.opts.logger.info(
      { agents: agents.length, errors: errors.length },
      "agent registry loaded",
    );
    for (const e of errors) this.opts.logger.error({ file: e.file }, e.message);
    this.emit("reload", this.snapshot);
    return this.snapshot;
  }

  current(): RegistrySnapshot {
    return this.snapshot;
  }

  all(): LoadedAgent[] {
    return this.snapshot.agents;
  }

  /** Agents that are enabled and have no unmet dependency. */
  routable(): LoadedAgent[] {
    return this.snapshot.agents.filter((a) => a.manifest.enabled && a.available);
  }

  get(id: string): LoadedAgent | null {
    return this.snapshot.agents.find((a) => a.manifest.id === id) ?? null;
  }

  errors(): RegistryError[] {
    return this.snapshot.errors;
  }

  /**
   * Marks agents unavailable when the capability or tooling they need is
   * missing. Recomputed after every reload and after every capability probe.
   */
  applyAvailability(evaluate: (agent: LoadedAgent) => string | null): void {
    let changed = false;
    for (const agent of this.snapshot.agents) {
      const reason = !agent.manifest.enabled ? "disabled in manifest" : evaluate(agent);
      const available = reason === null;
      if (agent.available !== available || agent.unavailableReason !== reason) changed = true;
      agent.available = available;
      agent.unavailableReason = reason;
    }
    if (changed) this.emit("availability", this.snapshot);
  }

  /**
   * Resolves once the watcher's initial scan is done. Until then, files created
   * in the watched directory are indistinguishable from pre-existing ones and
   * are ignored, so anything that needs a change to be observed must wait.
   */
  whenWatching(): Promise<void> {
    return this.ready;
  }

  startWatching(): void {
    if (!this.opts.watch || this.watcher) return;
    this.watcher = chokidar.watch(this.opts.dir, {
      ignoreInitial: true,
      awaitWriteFinish: { stabilityThreshold: 150, pollInterval: 40 },
    });
    const schedule = (path: string) => {
      this.opts.logger.debug({ path }, "agent manifest changed");
      if (this.debounceTimer) clearTimeout(this.debounceTimer);
      this.debounceTimer = setTimeout(() => {
        this.debounceTimer = null;
        try {
          this.load();
        } catch (err) {
          this.opts.logger.error({ err }, "agent registry reload failed");
        }
      }, this.opts.debounceMs);
    };
    this.watcher.on("add", schedule).on("change", schedule).on("unlink", schedule);
    this.ready = new Promise<void>((resolve) => {
      this.watcher!.once("ready", () => resolve());
    });
    // Prompt files are part of an agent's definition; editing one should reload too.
    if (existsSync(this.opts.promptsDir)) {
      this.watcher.add(this.opts.promptsDir);
    }
    this.opts.logger.info({ dir: this.opts.dir }, "watching agents directory");
  }

  async stop(): Promise<void> {
    if (this.debounceTimer) clearTimeout(this.debounceTimer);
    this.debounceTimer = null;
    await this.watcher?.close();
    this.watcher = null;
  }
}
