# Deployment example: always-on Conduit, separate inference host

> **Non-normative.** This is one worked example, not the supported
> configuration. Nothing in `src/` references it, and no part of the system
> behaves differently because of anything written here. See
> [`single-host.md`](./single-host.md) for a deliberately different shape.

Conduit runs on a small always-on machine. Inference runs somewhere else, on a
box that may be asleep, rebooting, or replaced entirely. Two roles point at two
different models. This is the shape that makes the HTTP boundary between the
orchestrator and inference earn its keep: a sleeping, moved, replaced, or
upgraded inference host becomes a config edit and a degraded-mode response
rather than a rewrite.

## Shape

```
┌── always-on box ─────────┐        ┌── inference box ──────────┐
│                          │        │                           │
│  Conduit :8080           │        │  engine A :8081  (larger) │
│      │                   │──LAN──▶│  engine B :8082  (smaller)│
│      └─▶ SQLite (WAL)    │        │                           │
│                          │        │  may be asleep            │
└──────────────────────────┘        └───────────────────────────┘
        ▲
        │  chat UI, chat bot, editor, curl
```

## What was measured

| | Larger model (`default`) | Smaller model (`fast`) |
|---|---|---|
| **Measured** | 2026-08-18 | 2026-08-18 |
| **Model class** | ~30B parameters, instruction-tuned | ~4B parameters, instruction-tuned |
| **Quantization** | 4-bit weights, 8-bit KV cache | 8-bit weights |
| **Context configured** | 32768 tokens | 8192 tokens |
| **Throughput** | ~28 tok/s generation | ~140 tok/s generation |
| **Router classification** | — | ~190 ms end to end |
| **LAN round-trip added** | ~2 ms (wired gigabit) | ~2 ms |

**These figures go stale fast.** They are here so you can tell how old they are.
Measure your own.

Routing dropped from ~600 ms on the single-host shape to ~190 ms here. That
difference is the entire argument for the `fast` role: paying flagship latency
to answer "which agent is this for?" is the easiest way to make the whole system
feel sluggish.

## Config

```yaml
roles:
  default:
    endpoints:
      - url: "${DEFAULT_URL}"
        model: "${DEFAULT_MODEL}"
  fast:
    endpoints:
      - url: "${FAST_URL}"
        model: "${FAST_MODEL}"
```

```bash
# .env  — addresses are yours to fill in; nothing in the code knows them
DEFAULT_URL=http://<inference-host>:8081
DEFAULT_MODEL=your-larger-model
FAST_URL=http://<inference-host>:8082
FAST_MODEL=your-smaller-model
```

### Optional: a fallback endpoint under `default`

Endpoints under one role are tried in declaration order on connection failure or
5xx. That is failover, not load balancing — there is no scheduler. A small
always-on endpoint declared second keeps answers flowing while the main
inference host is down:

```yaml
roles:
  default:
    endpoints:
      - url: "${DEFAULT_URL}"          # the good one
        model: "${DEFAULT_MODEL}"
      - url: "${FALLBACK_URL}"         # smaller, always up, answers badly
        model: "${FALLBACK_MODEL}"
```

Failover on a streaming request only applies before the first byte reaches the
client. Once tokens are out, a retry would duplicate them, so the request fails
instead.

## When the inference host is unreachable

This is the behavior that matters most on this shape, and it differs by role:

| Situation | What happens |
|---|---|
| `default` is unreachable | Requests return **HTTP 503** with an OpenAI-shaped error naming the role and **every URL attempted**. `/healthz` returns 503 with `status: degraded`. |
| `fast` is unreachable | Requests **degrade silently**. Routing skips the classifier and falls back to deterministic rules, then to `router.default_agent`. Summarization is skipped and context is truncated oldest-first instead. The trace records the classifier failure. |
| Both unreachable | 503, as for `default`. |
| The host comes back | Recovery needs **no restart**. Unreachable endpoints are re-probed on a short interval, and the next request succeeds. |

One caveat worth knowing: capability probes are cached for
`providers.capability_ttl_ms` (10 minutes by default), so the *first* request
after the host disappears mid-window streams an actionable error frame rather
than a 503 — the response has already begun by the time the failure is known.
That failure invalidates the cache, so every subsequent request gets a clean
503. Shorten `capability_ttl_ms` if you would rather trade probe traffic for
catching this a request sooner.

Conduit never retries indefinitely. The total request budget is
`gateway.request_timeout_ms` (180 s by default), enforced with an `AbortSignal`
threaded through every provider call.

## Waking a sleeping host

Not built in, and deliberately so — Conduit does not launch, supervise, load,
unload, or inspect an inference engine. If you want wake-on-LAN, run it beside
Conduit and let the 503 be the trigger. The failover list above is the
in-config alternative and needs no code change.

## Firewall and binding

- The inference engine must bind to an address the Conduit host can reach, not
  just loopback.
- Conduit binds `0.0.0.0:8080` by default and has **no auth**. That is the
  stance for a home LAN. If the box is reachable from anywhere else, set
  `CONDUIT_AUTH_TOKEN` — that alone enables bearer auth — or put it behind a
  reverse proxy that authenticates.
- MCP servers using the stdio transport run as child processes of Conduit, so
  they live on the always-on box, not the inference box. An MCP server that
  needs to reach a service on a third machine uses the `http` transport.

## Giving one agent its own model

Roles are free-form, so a dedicated model for one agent is one config block and
one line in a manifest — no code change:

```yaml
# conduit.config.yaml
roles:
  default: { endpoints: [...] }
  fast:    { endpoints: [...] }
  scribe:
    endpoints:
      - url: "${SCRIBE_URL}"
        model: "${SCRIBE_MODEL}"
```

```yaml
# agents/vault.yaml
role: scribe
```

Nothing in `src/` knows the name `scribe` exists; it reaches the code only as a
string from the manifest, and `test/unit/portability.test.ts` enforces that.

## Common problems on this shape

| Symptom | Cause |
|---|---|
| `doctor` shows `fast` down but `default` up | Expected while the smaller model is not loaded. Routing degrades; answers still work. |
| Routing suddenly got worse | Check the trace: `classifier.method` will read `failed`, and the route stage will be `fallback`. The `fast` endpoint is down. |
| Long conversations start losing context | `fast` is down, so summarization was skipped and history was truncated instead. |
| 503 with two URLs listed | Both endpoints under `default` failed. The message names each one and why. |
| Answers come from the wrong model | Check `model=` in `conduit doctor` output; the id must match what the engine reports from `GET /v1/models`. |
