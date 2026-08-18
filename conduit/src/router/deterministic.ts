import type { LoadedAgent } from "../registry/schema.js";

/**
 * Stages 1 and 3 of routing: explicit addressing, then keyword and regex rules
 * declared in manifests. Both are pure functions over the message and the
 * registry so they can be unit tested without a model.
 */

export interface DeterministicHit {
  agentId: string;
  /** Total rule matches. Used to rank before priority. */
  matches: number;
  /** Longest matched literal, used as the final tie-break. */
  longestMatch: number;
  priority: number;
  matched: string[];
}

const MENTION = /^\s*@([a-z0-9][a-z0-9-]{0,63})\b[:,]?\s*/i;

/**
 * Detects a leading `@agent` address and returns the message with it removed.
 * The agent must never see the mention it was addressed by.
 */
export function parseExplicitMention(
  message: string,
): { agentId: string; rest: string } | null {
  const match = MENTION.exec(message);
  if (!match) return null;
  return { agentId: match[1]!.toLowerCase(), rest: message.slice(match[0].length) };
}

/** Escapes a keyword for use inside a word-boundary regex. */
function keywordRegex(keyword: string): RegExp {
  const escaped = keyword.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  // Keywords containing non-word characters ("docker compose", "c++") cannot
  // rely on \b at both ends, so anchor only where the edge is a word character.
  const left = /^\w/.test(keyword) ? "\\b" : "";
  const right = /\w$/.test(keyword) ? "\\b" : "";
  return new RegExp(`${left}${escaped}${right}`, "i");
}

const keywordCache = new Map<string, RegExp>();

function cachedKeywordRegex(keyword: string): RegExp {
  let re = keywordCache.get(keyword);
  if (!re) {
    re = keywordRegex(keyword);
    keywordCache.set(keyword, re);
  }
  return re;
}

/**
 * Scores every routable agent's deterministic rules against one message.
 * Returns hits sorted best-first: more matches, then higher priority, then the
 * longest matched literal.
 */
export function scoreDeterministic(message: string, agents: LoadedAgent[]): DeterministicHit[] {
  const hits: DeterministicHit[] = [];
  for (const agent of agents) {
    const matched: string[] = [];
    let longest = 0;
    for (const keyword of agent.manifest.routing.keywords) {
      if (cachedKeywordRegex(keyword).test(message)) {
        matched.push(keyword);
        longest = Math.max(longest, keyword.length);
      }
    }
    for (const [i, pattern] of agent.patterns.entries()) {
      const found = pattern.exec(message);
      if (found) {
        matched.push(agent.manifest.routing.patterns[i] ?? pattern.source);
        longest = Math.max(longest, found[0].length);
      }
    }
    if (matched.length) {
      hits.push({
        agentId: agent.manifest.id,
        matches: matched.length,
        longestMatch: longest,
        priority: agent.manifest.routing.priority,
        matched,
      });
    }
  }
  hits.sort(
    (a, b) =>
      b.matches - a.matches || b.priority - a.priority || b.longestMatch - a.longestMatch,
  );
  return hits;
}
