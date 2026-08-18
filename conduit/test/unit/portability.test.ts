import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * The mechanism that keeps decision 6 true over time.
 *
 * Conduit talks to any OpenAI-compatible endpoint and must contain no reference
 * to a specific inference engine, GPU, vendor, machine, or model checkpoint, and
 * no role name other than "default" and "fast". Without a test, those
 * assumptions leak back in one convenience at a time.
 *
 * Maintain the banned lists here, in the test itself.
 */

const SRC = resolve(import.meta.dirname, "../../src");

/** Inference engines, runtimes, and serving stacks. */
const BANNED_ENGINES = [
  "llama.cpp",
  "llamacpp",
  "ollama",
  "vllm",
  "sglang",
  "tabbyapi",
  "exllama",
  "koboldcpp",
  "text-generation-webui",
  "lmstudio",
  "lm studio",
  "localai",
  "mlx-lm",
  "triton-inference",
  "tensorrt",
  "ggml",
  "gguf",
];

/** Model families and checkpoint names. */
const BANNED_MODELS = [
  "gpt-3.5",
  "gpt-4",
  "gpt-5",
  "o1-preview",
  "claude-3",
  "claude-4",
  "claude-opus",
  "claude-sonnet",
  "llama-2",
  "llama-3",
  "llama3",
  "mistral-7b",
  "mixtral",
  "qwen",
  "deepseek",
  "gemma",
  "phi-3",
  "command-r",
  "grok-",
];

/** Hardware, vendors, and hosted-provider hostnames. */
const BANNED_HARDWARE = [
  "nvidia",
  "cuda",
  "rocm",
  "radeon",
  "geforce",
  "rtx ",
  "vram",
  "apple silicon",
  "metal shader",
  "tpu",
  "api.openai.com",
  "api.anthropic.com",
  "generativelanguage.googleapis",
  "openrouter.ai",
  "together.xyz",
  "groq.com",
];

/** Machine identity that would tie the code to one deployment. */
const BANNED_HOSTS = [
  "localhost:11434",
  ".local:",
  ".lan:",
  ".home:",
  "192.168.",
  "10.0.0.",
  "172.16.",
];

/**
 * Role names that appear in config comments and docs as examples of custom
 * roles. None of them may be hardcoded as a string literal in src/: custom
 * roles must reach the code only as opaque strings carried in from manifests.
 */
const BANNED_ROLE_LITERALS = ["cheap", "heavy", "vision", "embed", "longctx", "premium"];

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) out.push(...sourceFiles(path));
    else if (path.endsWith(".ts")) out.push(path);
  }
  return out;
}

interface Violation {
  file: string;
  line: number;
  term: string;
  text: string;
}

function scan(terms: string[], match: (line: string, term: string) => boolean): Violation[] {
  const violations: Violation[] = [];
  for (const file of sourceFiles(SRC)) {
    const lines = readFileSync(file, "utf8").split("\n");
    for (const [i, line] of lines.entries()) {
      for (const term of terms) {
        if (match(line, term)) {
          violations.push({ file: relative(SRC, file), line: i + 1, term, text: line.trim() });
        }
      }
    }
  }
  return violations;
}

/**
 * Word-boundary match, so a short banned term like "tpu" does not fire on
 * "output". Boundaries are only added where the term itself ends in a word
 * character, which keeps prefixes like "192.168." and suffixes like ".local:"
 * matching as written.
 */
function boundaryMatch(line: string, term: string): boolean {
  const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const left = /^[a-z0-9]/i.test(term) ? "\\b" : "";
  const right = /[a-z0-9]$/i.test(term) ? "\\b" : "";
  return new RegExp(`${left}${escaped}${right}`, "i").test(line);
}

function report(violations: Violation[]): string {
  return violations
    .map((v) => `  ${v.file}:${v.line} contains ${JSON.stringify(v.term)}\n      ${v.text}`)
    .join("\n");
}

describe("portability guard", () => {
  it("finds source files to scan", () => {
    expect(sourceFiles(SRC).length).toBeGreaterThan(15);
  });

  it("names no inference engine", () => {
    const violations = scan(BANNED_ENGINES, boundaryMatch);
    expect(report(violations)).toBe("");
  });

  it("names no model checkpoint or family", () => {
    const violations = scan(BANNED_MODELS, boundaryMatch);
    expect(report(violations)).toBe("");
  });

  it("names no GPU, vendor, or hosted provider", () => {
    const violations = scan(BANNED_HARDWARE, boundaryMatch);
    expect(report(violations)).toBe("");
  });

  it("names no host or private network address", () => {
    const violations = scan(BANNED_HOSTS, boundaryMatch);
    expect(report(violations)).toBe("");
  });

  it("hardcodes no role name other than default and fast", () => {
    // Only quoted string literals count: `code` and `premium` are ordinary
    // English words and appear in prose comments legitimately.
    const violations = scan(BANNED_ROLE_LITERALS, (line, term) =>
      new RegExp(`["'\`]${term}["'\`]`, "i").test(line),
    );
    expect(report(violations)).toBe("");
  });

  it("confirms the guard actually fires", () => {
    // A guard that cannot fail is not a guard. This asserts the matcher works
    // against a line that would be a real violation.
    const line = '  const url = "http://192.168.1.50:11434";';
    expect(BANNED_HOSTS.some((t) => boundaryMatch(line, t))).toBe(true);
    expect(BANNED_ROLE_LITERALS.some((t) => new RegExp(`["'\`]${t}["'\`]`, "i").test('role: "vision"'))).toBe(
      true,
    );
  });
});
