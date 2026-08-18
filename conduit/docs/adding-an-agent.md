# Adding an agent

Drop a YAML file in `agents/`. That is the whole procedure: no code change, no
restart. The file is validated and picked up within about two seconds.

If the manifest is invalid it is rejected with a precise error and **nothing
else breaks** — the other agents keep working, and the error shows up in
`conduit doctor` and `GET /v1/agents`.

## The shortest useful manifest

```yaml
id: recipes
name: Recipes
description: >-
  Cooking: recipes, substitutions, technique, scaling quantities, and what to do
  with what is already in the fridge. Does NOT handle nutrition tracking, meal
  planning across a week, or grocery budgeting.
systemPrompt: "file:prompts/recipes.md"
```

Everything else has a default: `enabled: true`, `role: default`,
`maxToolTurns: 8`, `timeoutMs: 120000`, no tools, `memory.scope: shared`,
`handoff.canReceive: true`, `handoff.canInitiate: false`.

Then:

```bash
conduit agents          # confirm it loaded and see what tools resolved
conduit route "how do I substitute buttermilk?"
```

It is now addressable as `conduit:recipes` and appears in any chat UI's model
dropdown.

## Writing the description

**The `description` is a routing input, not documentation.** It is fed verbatim
to the classifier, and it is most of what decides whether messages reach this
agent. Write it as a classifier prompt.

Two rules carry almost all the weight:

1. **Say what it handles, concretely.** Name the actual kinds of request, not a
   category. "Recipes, substitutions, technique, scaling quantities" beats
   "cooking-related questions".
2. **Say what it does NOT handle**, especially where it borders another agent.
   Overlap is what makes routing fail, and the classifier cannot see your
   intent — only these sentences.

Bad:

```yaml
description: Helps with code.
```

Good:

```yaml
description: >-
  Writing, reviewing, refactoring, and debugging code; reading stack traces;
  explaining APIs and language semantics; software design questions. Does NOT
  administer servers, containers, or networks, and does NOT read or write
  Obsidian notes.
```

`conduit doctor` warns when two enabled agents' descriptions look too similar,
and warns above eight enabled agents. Both warnings are about the same thing:
router accuracy degrades sharply as agents multiply and overlap. Resist adding
agents until routing accuracy is measured with the ones you have.

## Routing rules

Deterministic rules run before the classifier and cost nothing.

```yaml
routing:
  keywords:
    - buttermilk
    - "sous vide"        # multi-word keywords work
  patterns:
    - "\\bsubstitute .* for\\b"
  examples:
    - "What can I use instead of buttermilk?"
    - "How do I scale this recipe for 12?"
  priority: 5
```

- **`keywords`** match on word boundaries, case-insensitively. `refactor` does
  not match `refactoringlike`.
- **`patterns`** are regular expressions, matched case-insensitively. An invalid
  pattern is dropped with an error in `doctor`; the agent still loads.
- **`examples`** are few-shot cases given to the classifier. Four are used.
- **`priority`** breaks ties between agents with the same number of matches.
  Higher wins. Give the fallback agent a negative priority.

A deterministic hit is confidence 1.0 and **skips the classifier entirely**, so
a keyword that fires for the wrong agent is strictly worse than no keyword at
all. Add a case to `test/router-eval/cases.yaml` for anything you are unsure
about; the suite fails if a deterministic rule fires for the wrong agent.

## Tools

```yaml
tools:
  allow:
    - "obsidian__*"       # every tool from the MCP server with id `obsidian`
    - "memory__search"    # one builtin, exactly
  deny:
    - "obsidian__delete_*"
```

- Tool names are namespaced `<mcp-server-id>__<tool-name>`. The builtins are
  `handoff`, `memory__write`, and `memory__search`.
- Globs are shell-style. `deny` is evaluated after `allow`, so a deny entry
  always wins.
- **An empty `allow` means no tools.** There is no implicit access.
- A tool outside the allowlist is never offered to the model, and is refused
  again at call time if the model names it anyway.

`conduit doctor` lists any `allow` pattern that matches nothing, which is
usually a disabled or disconnected MCP server rather than a typo.

One consequence worth knowing: if an agent declares **any** tools and the
resolved role's endpoint does not support tool calling, the agent is marked
unavailable and excluded from `/v1/models` and from routing. Conduit does not
emulate tool calling through prompt scaffolding. `doctor` says which agents this
hit and why.

## The system prompt

Keep it **under about 400 words**. Long system prompts measurably degrade
instruction-following in smaller models, and this system is built to run on
them.

```yaml
systemPrompt: "file:prompts/recipes.md"   # resolved against the config directory
```

Inline text works too, but a file keeps manifests readable and lets you edit the
prompt without touching the manifest. Editing a prompt file also triggers a
reload.

Write prompts as behavior, not personality: how to handle the work, what to
refuse, what conventions to follow. The seed prompts in `prompts/` are worth
reading as examples.

## Memory

```yaml
memory:
  scope: shared     # shared | agent | none
```

- **`shared`** — reads and writes the common pool. The default.
- **`agent`** — reads and writes only this agent's own rows. Use it when an
  agent's notes would be noise to everything else.
- **`none`** — neither `memory__write` nor `memory__search` is offered, and
  nothing is auto-injected.

With any scope other than `none`, the top few full-text matches for the incoming
message are injected as a system message before each run. This is deliberately
crude keyword retrieval, not a retrieval pipeline.

## Handoff

```yaml
handoff:
  canReceive: true      # other agents may delegate to this one
  canInitiate: false    # this agent may delegate to others
```

`canInitiate: true` also requires `handoff` in `tools.allow`. An agent that
initiates handoffs should say in its prompt which specialists exist and when to
use them — the tool description alone will not produce good delegation.

Constraints are enforced in code, not in prompts: max depth 2 (so a sub-agent
cannot hand off again), the target must have `canReceive: true`, and an agent
already on the call stack cannot be a target.

## Model parameters

```yaml
role: default          # any role name declared in conduit.config.yaml
temperature: 0.2
maxTokens: 4096
maxToolTurns: 8
timeoutMs: 180000
```

`role` is free-form. To give this agent its own model, declare a new role in
`conduit.config.yaml` and name it here — no code change. Nothing in `src/` knows
any role name except `default` and `fast`, and a test enforces that.

Hitting `maxToolTurns` is not an error: the agent returns what it has with a
note appended, and the trace records that the limit was reached.

## Before you commit it

```bash
conduit doctor                        # validation, tools, description overlap
conduit route "<a message it should get>"
conduit route "<a message it should NOT get>"
npx vitest run test/router-eval       # no deterministic rule fires wrongly
```

Add at least one case per agent to `test/router-eval/cases.yaml`, and add cases
for the borders — the messages that could plausibly go to two agents. Those are
the ones that break.
