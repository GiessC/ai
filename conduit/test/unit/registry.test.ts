import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { stringify as toYaml } from "yaml";
import { AgentRegistry } from "../../src/registry/loader.js";
import { AgentManifestSchema } from "../../src/registry/schema.js";
import { createLogger } from "../../src/observability/log.js";

const logger = createLogger({ level: "silent", pretty: false });

function valid(overrides: Record<string, unknown> = {}) {
  return {
    id: "general",
    name: "General",
    description: "The fallback agent for open-ended questions. Does not write code.",
    systemPrompt: "You are helpful.",
    ...overrides,
  };
}

describe("manifest schema", () => {
  it("fills in every default", () => {
    const parsed = AgentManifestSchema.parse(valid());
    expect(parsed.enabled).toBe(true);
    expect(parsed.role).toBe("default");
    expect(parsed.maxToolTurns).toBe(8);
    expect(parsed.timeoutMs).toBe(120_000);
    expect(parsed.tools.allow).toEqual([]);
    expect(parsed.handoff).toEqual({ canReceive: true, canInitiate: false });
    expect(parsed.memory.scope).toBe("shared");
    expect(parsed.routing.priority).toBe(0);
  });

  it("rejects an id that is not a slug", () => {
    expect(AgentManifestSchema.safeParse(valid({ id: "Not A Slug" })).success).toBe(false);
  });

  it("rejects a description too short to route on", () => {
    expect(AgentManifestSchema.safeParse(valid({ description: "short" })).success).toBe(false);
  });

  it("accepts a free-form role name", () => {
    expect(AgentManifestSchema.parse(valid({ role: "whatever-role" })).role).toBe("whatever-role");
  });
});

describe("registry loading", () => {
  let dir: string;
  let registry: AgentRegistry;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "conduit-registry-"));
    mkdirSync(join(dir, "agents"));
    mkdirSync(join(dir, "prompts"));
    registry = new AgentRegistry({
      dir: join(dir, "agents"),
      promptsDir: join(dir, "prompts"),
      baseDir: dir,
      watch: false,
      debounceMs: 0,
      logger,
    });
  });

  afterEach(async () => {
    await registry.stop();
    rmSync(dir, { recursive: true, force: true });
  });

  const write = (name: string, manifest: unknown) =>
    writeFileSync(join(dir, "agents", `${name}.yaml`), toYaml(manifest), "utf8");

  it("loads valid manifests", () => {
    write("general", valid());
    const snapshot = registry.load();
    expect(snapshot.agents).toHaveLength(1);
    expect(snapshot.errors).toHaveLength(0);
    expect(registry.get("general")?.systemPrompt).toBe("You are helpful.");
  });

  it("resolves a file: prompt reference", () => {
    writeFileSync(join(dir, "prompts", "general.md"), "  From the file.  ", "utf8");
    write("general", valid({ systemPrompt: "file:prompts/general.md" }));
    registry.load();
    expect(registry.get("general")?.systemPrompt).toBe("From the file.");
  });

  it("reports a missing prompt file by the paths it tried", () => {
    write("general", valid({ systemPrompt: "file:prompts/absent.md" }));
    const snapshot = registry.load();
    expect(snapshot.agents).toHaveLength(0);
    expect(snapshot.errors[0]!.message).toMatch(/system prompt file not found/);
  });

  it("rejects one invalid manifest without losing the others", () => {
    write("general", valid());
    write("broken", { id: "broken", name: "Broken" });
    const snapshot = registry.load();
    expect(snapshot.agents.map((a) => a.manifest.id)).toEqual(["general"]);
    expect(snapshot.errors).toHaveLength(1);
    expect(snapshot.errors[0]!.message).toMatch(/description/);
  });

  it("refuses a duplicate agent id and names the file that already claimed it", () => {
    write("a", valid());
    write("b", valid());
    const snapshot = registry.load();
    expect(snapshot.agents).toHaveLength(1);
    expect(snapshot.errors[0]!.message).toMatch(/duplicate agent id "general"/);
  });

  it("drops an invalid routing pattern but keeps the agent", () => {
    write("general", valid({ routing: { patterns: ["valid", "([unclosed"] } }));
    const snapshot = registry.load();
    expect(snapshot.agents).toHaveLength(1);
    expect(registry.get("general")!.patterns).toHaveLength(1);
    expect(snapshot.errors[0]!.message).toMatch(/invalid routing pattern/);
  });

  it("excludes a disabled agent from routing but still lists it", () => {
    write("general", valid());
    write("off", valid({ id: "off", enabled: false }));
    registry.load();
    expect(registry.all()).toHaveLength(2);
    expect(registry.routable().map((a) => a.manifest.id)).toEqual(["general"]);
    expect(registry.get("off")!.unavailableReason).toBe("disabled in manifest");
  });

  it("applies availability rules from outside the registry", () => {
    write("general", valid());
    write("other", valid({ id: "other" }));
    registry.load();
    registry.applyAvailability((agent) =>
      agent.manifest.id === "other" ? "no tool support on its role" : null,
    );
    expect(registry.routable().map((a) => a.manifest.id)).toEqual(["general"]);
    expect(registry.get("other")!.unavailableReason).toBe("no tool support on its role");
  });

  it("reports a missing agents directory rather than throwing", () => {
    const missing = new AgentRegistry({
      dir: join(dir, "nope"),
      promptsDir: join(dir, "prompts"),
      baseDir: dir,
      watch: false,
      debounceMs: 0,
      logger,
    });
    const snapshot = missing.load();
    expect(snapshot.agents).toHaveLength(0);
    expect(snapshot.errors[0]!.message).toMatch(/does not exist/);
  });
});

describe("hot reload", () => {
  it("picks up a new manifest within two seconds and needs no restart", async () => {
    const dir = mkdtempSync(join(tmpdir(), "conduit-watch-"));
    mkdirSync(join(dir, "agents"));
    mkdirSync(join(dir, "prompts"));
    const registry = new AgentRegistry({
      dir: join(dir, "agents"),
      promptsDir: join(dir, "prompts"),
      baseDir: dir,
      watch: true,
      debounceMs: 50,
      logger,
    });
    writeFileSync(join(dir, "agents", "general.yaml"), toYaml(valid()), "utf8");
    registry.load();
    registry.startWatching();
    await registry.whenWatching();
    expect(registry.all()).toHaveLength(1);

    const reloaded = new Promise<void>((resolve) => registry.once("reload", () => resolve()));
    writeFileSync(
      join(dir, "agents", "added.yaml"),
      toYaml(valid({ id: "added", name: "Added" })),
      "utf8",
    );
    await Promise.race([
      reloaded,
      new Promise((_, reject) => setTimeout(() => reject(new Error("no reload in 2s")), 2000)),
    ]);

    expect(registry.get("added")).not.toBeNull();
    await registry.stop();
    rmSync(dir, { recursive: true, force: true });
  });
});
