# Conduit

A single always-on service that acts as one entry point for all AI interaction.
It receives a message, decides which specialized agent should handle it, runs
that agent with its own system prompt, model, and tool access, and returns the
result.

The design goal is **one address for everything**. Not one UI — one *protocol
endpoint*. Every client you already use (a web chat UI, a chat bot, an editor
plugin, a phone, `curl`) speaks to the same endpoint, because that endpoint
speaks the OpenAI chat API. Building a specialized agent is a matter of dropping
a YAML file in a folder, not writing a new integration.

```
clients ──OpenAI protocol──▶ Conduit ──OpenAI protocol──▶ any compatible endpoint
                               │
                               └──MCP──▶ tool servers
```

## Quick start

```bash
cp .env.example .env     # point DEFAULT_URL / FAST_URL at your endpoint(s)
npm ci
npm run build
npm run doctor           # do not skip this
npm start
./deploy/smoke.sh
```

Then point any OpenAI-compatible chat UI at `http://<host>:8080/v1`. Every agent
appears in its model dropdown.

## The API

`POST /v1/chat/completions` is OpenAI-compatible, streaming and buffered. The
`model` field selects routing behavior:

| `model` | Behavior |
|---|---|
| `conduit` | Full routing: classify the message, dispatch to the chosen agent |
| `conduit:<agent-id>` | Bypass the router, run that agent directly |
| `conduit:raw` | Bypass agents entirely — straight to the `default` role, no system prompt. The debug escape hatch |

A message may also begin with `@agent-id` to address an agent; the mention is
stripped before the agent sees it.

`GET /v1/models` lists `conduit`, `conduit:raw`, and every routable agent, using
each agent's description as its display description.

Conduit-native endpoints, outside the OpenAI protocol:

| Endpoint | Purpose |
|---|---|
| `GET /healthz` | Liveness, per-role reachability, cached capabilities |
| `GET /v1/agents` | Full manifests as loaded, with tool resolution and errors |
| `POST /v1/agents/reload` | Force a registry reload |
| `POST /v1/config/reload` | Re-read config; repoints roles without a restart |
| `GET /v1/traces?limit=N` | Recent traces, newest first |
| `GET /v1/traces/:traceId` | Full span tree for one request (`last` works too) |

Errors are OpenAI-shaped so clients render them. When a role has no reachable
endpoint the response is a 503 naming the role and every URL attempted.

## Roles, not tiers

`conduit.config.yaml` declares **roles** and maps each to one or more endpoints.
Two roles must exist: `default` and `fast`. Any number of others may be added,
and agents reference them by name.

```yaml
roles:
  default:
    endpoints:
      - { url: "${DEFAULT_URL}", model: "${DEFAULT_MODEL}" }
  fast:
    endpoints:
      - { url: "${FAST_URL}", model: "${FAST_MODEL}" }
```

Roles express *intent* ("this needs to be cheap and quick"), which is portable.
Classification, titling, and summarization run on `fast` because paying flagship
latency to answer "which agent is this for?" is the easiest way to make the
system feel sluggish. Nothing in the code cares what is behind either name.

Both roles may point at the **same** endpoint — that is the simplest valid
deployment and it is tested. Multiple endpoints under one role are tried in
declaration order on connection failure or 5xx; that is failover, not load
balancing.

Roles resolve at request time, so `POST /v1/config/reload` can repoint one
without a restart.

### No engine is privileged

Conduit knows three things about inference: a URL, an optional API key, and a
model name. It does not launch, supervise, load, unload, or inspect an inference
engine, and contains no code path conditional on which engine is answering.
Engine choice is a *deployment* decision recorded in config, never an
architectural one.

`test/unit/portability.test.ts` enforces this: no file under `src/` may name an
engine, GPU, vendor, host, or model checkpoint, or any role name other than
`default` and `fast`.

### Capabilities are probed, never assumed

Backends differ. At boot and on reload, each endpoint is probed once and cached:

| Capability absent | Fallback |
|---|---|
| `jsonSchema` | The router switches to prompted JSON with one repair retry, then `default_agent`. A request never fails on this. |
| `toolCalls` | Agents declaring tools are marked unavailable and excluded from `/v1/models` and routing, with a reason in `doctor`. No prompt-scaffolding emulation. |
| `streaming` | The completion is buffered and emitted as a single delta. |
| `contextLength` unknown | `providers.assumed_context` (8192) is used for budget math. |

`conduit doctor` prints the capability matrix per role and endpoint. It is the
first thing to run when something breaks, and the first thing to read when
swapping backends.

## Routing

Five stages, first hit wins:

1. **Explicit** — `model: conduit:coder`, or a leading `@coder`. Confidence 1.0.
2. **Sticky** — stay with the thread's current agent unless the classifier's
   topic-shift check fires. Stops an agent losing context mid-task because one
   follow-up sounded generic ("ok do that").
3. **Deterministic** — keyword and regex rules from manifests. Ties broken by
   priority, then longest match.
4. **Classifier** — one `fast` call, constrained to a small JSON schema.
5. **Fallback** — below `router.min_confidence`, route to `router.default_agent`.

A classifier failure of any kind — timeout, malformed output, model down — never
fails the request. It falls back and records why in the trace.

Every decision logs its full candidate list. `conduit route "<message>"` dry-runs
the router and prints each stage.

## Agents

Declarative YAML in `agents/`, hot-reloaded, schema-validated. Adding one needs
no code change and no restart; an invalid manifest is rejected precisely and
takes nothing else down with it. See [`docs/adding-an-agent.md`](docs/adding-an-agent.md).

Four ship by default:

| id | Handles |
|---|---|
| `general` | Conversation, explanation, drafting, reasoning. The fallback. Can delegate. |
| `coder` | Code writing, review, debugging, architecture |
| `vault` | Obsidian PKM, following the vault's frontmatter-first, atomic-note, wikilink conventions |
| `homelab` | Self-hosting, Docker, networking, server administration |

An agent's `description` is a routing input, not documentation — it is fed to the
classifier verbatim. Write it as one.

## Tools

Tools come from **MCP servers only**; Conduit is an MCP host, over both stdio and
HTTP. Tools are namespaced `<server-id>__<tool-name>` and filtered per agent by
glob allowlists and denylists. A tool outside an agent's allowlist is never
offered to the model.

Three builtins are the exception: `handoff`, `memory__write`, and
`memory__search`.

An MCP server that is down degrades the agents that depend on it rather than
failing their requests.

## Handoff

The `handoff` tool is what makes this an orchestrator rather than a router.
Available only to agents with `handoff.canInitiate: true`.

```
handoff(agent_id, task, context?) -> the sub-agent's answer
```

The caller's turn continues: the target runs as a sub-run, its final text comes
back as the tool result, and the caller synthesizes. Constraints are enforced in
code, not in prompts — max depth 2, the target must accept handoffs, no cycles,
and the sub-run gets its own nested trace span with usage rolled up.

## Memory

Three layers, deliberately not merged:

1. **Thread history** — `threads` and `messages`. Not required for correctness
   (clients send full history) but stored for tracing and future clients.
2. **Context management** — over budget, the oldest half is summarized by `fast`
   and cached per thread. If `fast` is down, truncate oldest-first instead.
3. **Long-term facts** — a `facts` table with an FTS5 index, exposed as
   `memory__write` and `memory__search`, scoped per agent.

No embeddings and no vector database in v1. FTS5 is free, synchronous, needs no
extra service, and is sufficient at personal scale.

## Observability

Every request gets a trace id, also returned in `X-Conduit-Trace`. Spans record
routing (stage, agent, confidence, all candidate scores, classifier latency),
model calls (role, endpoint, tokens, latency, failover attempts), tool calls,
handoffs, and memory operations. Logging is structured JSON with `trace_id` on
every line.

```bash
conduit trace --last     # pretty-printed span tree
conduit traces           # recent traces
conduit doctor           # config, roles, capabilities, MCP, agents, routing health
conduit route "<msg>"    # dry-run the router
conduit agents           # loaded agents, validation, tool resolution
```

## Testing

```bash
npm test                          # unit + integration, no network
RUN_MODEL_TESTS=1 npx vitest run test/router-eval   # needs a live `fast` endpoint
./deploy/smoke.sh                 # manual, against a running instance
```

The integration suite runs full requests through gateway → router → agent →
mocked MCP server, asserting on the internal `DispatchEvent` stream rather than
rendered SSE — so a second frontend (a chat bot, a CLI) is a new consumer of that
stream, not a fork of the request path.

Backend conformance runs the same suite against endpoints with different
capability profiles and against one endpoint serving both roles.

## Deployment

Conduit runs anywhere Docker runs. Engine flags, quantization, VRAM budgeting,
and process supervision are deployment concerns, not architecture. Two worked,
non-normative examples:

- [`docs/deployment/single-host.md`](docs/deployment/single-host.md) — one
  machine, one model, both roles. The minimal viable setup.
- [`docs/deployment/split-host.md`](docs/deployment/split-host.md) — always-on
  Conduit, separate inference host, two models across two roles, and what
  happens when the inference host is unreachable.

## Security stance

v1 has **no auth** and binds to the LAN. That is deliberate for a single-user
home service. Setting `CONDUIT_AUTH_TOKEN` enables bearer auth on every route
except `/healthz`. If the host is reachable from outside your network, set it,
or put Conduit behind a reverse proxy that authenticates.

## What this is not

Explicit non-goals: multi-user auth or RBAC, a custom web UI, fine-tuning, a
RAG/embedding pipeline, a distributed job queue, Kubernetes, Postgres, voice or
image generation, free-form agent-to-agent debate, and cloud model providers
wired in by default. The provider seam treats a hosted API and a local server
identically — nothing hosted is configured.
