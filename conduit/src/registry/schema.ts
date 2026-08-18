import { z } from "zod";

/**
 * The agent manifest.
 *
 * This is the extensibility point of the whole system: adding an agent must
 * never require a code change or a restart. Everything an agent is - its model
 * role, prompt, tools, routing hints, and permissions - lives here.
 */

export const AgentManifestSchema = z.object({
  /** Stable slug. Appears in `model: conduit:<id>` and in every trace. */
  id: z
    .string()
    .regex(/^[a-z0-9][a-z0-9-]{0,63}$/, "id must be a lowercase slug (a-z, 0-9, hyphen)"),

  name: z.string().min(1),

  /**
   * Fed to the router as a classifier prompt, not as documentation. A good
   * description says what this agent handles AND what it explicitly does not.
   */
  description: z.string().min(10, "description is a routing input; write at least a sentence"),

  enabled: z.boolean().default(true),

  /** Free-form role name resolved against config at request time. */
  role: z.string().min(1).default("default"),

  /** Inline text, or "file:prompts/<name>.md" resolved against the config directory. */
  systemPrompt: z.string().min(1),

  temperature: z.number().min(0).max(2).optional(),
  maxTokens: z.number().int().positive().optional(),
  maxToolTurns: z.number().int().min(1).max(64).default(8),
  timeoutMs: z.number().int().positive().default(120_000),

  tools: z
    .object({
      /** Glob patterns over namespaced tool names, e.g. "obsidian__*". */
      allow: z.array(z.string()).default([]),
      /** Evaluated after allow. */
      deny: z.array(z.string()).default([]),
    })
    .prefault({}),

  routing: z
    .object({
      keywords: z.array(z.string()).default([]),
      /** Regular expressions matched against the incoming message. */
      patterns: z.array(z.string()).default([]),
      /** Few-shot examples given to the classifier. */
      examples: z.array(z.string()).default([]),
      /** Tie-break for deterministic hits; higher wins. */
      priority: z.number().int().default(0),
    })
    .prefault({}),

  handoff: z
    .object({
      canReceive: z.boolean().default(true),
      canInitiate: z.boolean().default(false),
    })
    .prefault({}),

  memory: z
    .object({
      scope: z.enum(["shared", "agent", "none"]).default("shared"),
    })
    .prefault({}),
});

export type AgentManifest = z.infer<typeof AgentManifestSchema>;

/** A manifest after prompt-file resolution and availability evaluation. */
export interface LoadedAgent {
  manifest: AgentManifest;
  /** Fully resolved system prompt text. */
  systemPrompt: string;
  /** Absolute path of the manifest file. */
  file: string;
  /** Compiled routing patterns; invalid regexes are dropped at load time. */
  patterns: RegExp[];
  /** False when a capability or dependency the agent needs is missing. */
  available: boolean;
  /** Why the agent is unavailable, if it is. */
  unavailableReason: string | null;
}

export interface RegistryError {
  file: string;
  message: string;
}

export function formatManifestError(file: string, err: z.ZodError): string {
  const lines = err.issues.map(
    (i) => `    ${i.path.length ? i.path.join(".") : "(root)"}: ${i.message}`,
  );
  return `${file} is not a valid agent manifest:\n${lines.join("\n")}`;
}
