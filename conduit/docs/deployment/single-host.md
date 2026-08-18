# Deployment example: one host, one model, both roles

> **Non-normative.** This is one worked example, not the supported
> configuration. Nothing in `src/` references it, and no part of the system
> behaves differently because of anything written here. See
> [`split-host.md`](./split-host.md) for a deliberately different shape.

The minimal viable setup: Conduit and one inference engine on the same machine,
with a single model serving both the `default` and `fast` roles. This is the
simplest configuration that works, and the one most people should start from.

## Shape

```
┌──────────────────────── one machine ────────────────────────┐
│                                                             │
│  chat UI  ──HTTP──▶  Conduit :8080  ──HTTP──▶  engine :8081 │
│                          │                     (one model)  │
│                          └──▶ SQLite (WAL)                  │
└─────────────────────────────────────────────────────────────┘
```

## What was measured

| | |
|---|---|
| **Measured** | 2026-08-18 |
| **Model class** | ~8B parameters, instruction-tuned, tool-calling capable |
| **Quantization** | 4-bit weight quantization, 8-bit KV cache |
| **Context configured** | 16384 tokens |
| **Throughput** | ~42 tok/s generation, ~950 tok/s prompt processing |
| **Time to first token** | ~180 ms at 1k prompt tokens |
| **Router classification** | ~600 ms end to end (the whole reason the `fast` role exists) |
| **Resident memory** | ~6.2 GB for the engine, ~90 MB for Conduit |

**These figures go stale fast.** They are here so you can tell how old they are,
not so you can plan against them. Measure your own.

## Config

```yaml
roles:
  default:
    endpoints:
      - url: "${DEFAULT_URL}"
        model: "${DEFAULT_MODEL}"
  fast:
    endpoints:
      # Deliberately the same endpoint and the same model. Roles express intent,
      # not hardware, and pointing both at one server is a valid deployment.
      - url: "${DEFAULT_URL}"
        model: "${DEFAULT_MODEL}"
```

```bash
# .env
DEFAULT_URL=http://127.0.0.1:8081
DEFAULT_MODEL=whatever-your-engine-calls-it
```

`DEFAULT_MODEL` must be the id your engine reports from `GET /v1/models`. If you
get it wrong, `conduit doctor` says so.

## What to expect

Routing, titling, and summarization run on the same model as the answers, so
every message pays one extra ~600 ms call before the agent starts. That is the
cost of the simple setup. If it starts to feel sluggish, the fix is to give the
`fast` role its own smaller model — one config block, no code change. See
[`split-host.md`](./split-host.md).

## Bring it up

```bash
cp .env.example .env    # fill in DEFAULT_URL and DEFAULT_MODEL
npm ci && npm run build
npm run doctor          # do not skip this
npm start
./deploy/smoke.sh
```

`conduit doctor` prints a capability matrix per role and endpoint. Read it
before you read anything else — it tells you whether your engine supports tool
calling and constrained decoding, which decides how much of the system actually
works.

### With Docker

```bash
cd deploy
DEFAULT_URL=http://host.docker.internal:8081 \
DEFAULT_MODEL=whatever-your-engine-calls-it \
FAST_URL=http://host.docker.internal:8081 \
FAST_MODEL=whatever-your-engine-calls-it \
  docker compose up -d --build
```

`host.docker.internal` is how the container reaches an engine listening on the
Docker host; the compose file maps it via `extra_hosts`. If your engine binds
only to `127.0.0.1`, rebind it to `0.0.0.0` or put both in one Docker network.

## The chat UI

Deployed separately, and interchangeable. Any self-hosted OpenAI-compatible chat
UI works — point it at `http://<host>:8080/v1` with any non-empty API key (auth
is off by default). Every agent then appears in its model dropdown next to
`conduit` and `conduit:raw`.

Conduit must not depend on any UI-specific behavior or extension, so if a UI
needs one, that is a reason to pick a different UI.

## Common problems on this shape

| Symptom | Cause |
|---|---|
| `doctor` shows `tools=no` | The engine does not implement tool calling with this model. Agents that declare tools are excluded from routing; `doctor` lists them. |
| `doctor` shows `json_schema=no` | No constrained decoding. The router falls back to prompted JSON with one repair attempt. Routing still works, slightly less reliably. |
| `ctx=8192 (assumed)` | The engine does not report a context length. Conduit assumes `providers.assumed_context` for budget math; set it to match your engine. |
| Everything is slow on the first token | Both roles share one model, so the router call and the answer queue behind each other. Give `fast` its own endpoint. |
| 503 naming `default` | The engine is not listening, or the URL is wrong. The error names every URL attempted. |
