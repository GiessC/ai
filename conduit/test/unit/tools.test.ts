import { describe, expect, it } from "vitest";
import { resolveAllowed } from "../../src/tools/registry.js";
import { namespaced, splitNamespaced } from "../../src/tools/mcp.js";

const AVAILABLE = [
  "handoff",
  "memory__write",
  "memory__search",
  "obsidian__search_notes",
  "obsidian__create_note",
  "obsidian__delete_note",
  "fs__read_file",
  "fs__write_file",
];

describe("tool namespacing", () => {
  it("round-trips a namespaced name", () => {
    expect(namespaced("obsidian", "search_notes")).toBe("obsidian__search_notes");
    expect(splitNamespaced("obsidian__search_notes")).toEqual({
      server: "obsidian",
      tool: "search_notes",
    });
  });

  it("keeps separators inside the tool name", () => {
    expect(splitNamespaced("fs__read__file")).toEqual({ server: "fs", tool: "read__file" });
  });

  it("returns null for an unnamespaced name", () => {
    expect(splitNamespaced("handoff")).toBeNull();
    expect(splitNamespaced("__leading")).toBeNull();
  });
});

describe("allowlist resolution", () => {
  it("offers nothing when the allowlist is empty", () => {
    expect(resolveAllowed(AVAILABLE, [], [])).toEqual([]);
  });

  it("expands a server wildcard", () => {
    expect(resolveAllowed(AVAILABLE, ["obsidian__*"], [])).toEqual([
      "obsidian__search_notes",
      "obsidian__create_note",
      "obsidian__delete_note",
    ]);
  });

  it("matches exact names alongside globs", () => {
    expect(resolveAllowed(AVAILABLE, ["memory__search", "handoff"], [])).toEqual([
      "handoff",
      "memory__search",
    ]);
  });

  it("evaluates deny after allow", () => {
    const resolved = resolveAllowed(AVAILABLE, ["obsidian__*"], ["obsidian__delete_note"]);
    expect(resolved).toEqual(["obsidian__search_notes", "obsidian__create_note"]);
  });

  it("lets a deny glob remove a whole family", () => {
    expect(resolveAllowed(AVAILABLE, ["fs__*"], ["fs__write*"])).toEqual(["fs__read_file"]);
  });

  it("ignores allow patterns that match nothing", () => {
    expect(resolveAllowed(AVAILABLE, ["nosuch__*"], [])).toEqual([]);
  });

  it("does not let a deny of one server affect another", () => {
    const resolved = resolveAllowed(AVAILABLE, ["obsidian__*", "fs__*"], ["fs__*"]);
    expect(resolved.every((n) => n.startsWith("obsidian__"))).toBe(true);
  });
});
