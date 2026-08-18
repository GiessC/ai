#!/usr/bin/env bash
# Manual smoke test: one request per addressing mode, plus one tool-using
# request. Run it after any change to the gateway, the router, or the config.
#
#   ./deploy/smoke.sh [base-url]
#
# Exits non-zero on the first failure.

set -euo pipefail

BASE="${1:-http://127.0.0.1:8080}"
AUTH_HEADER=()
if [[ -n "${CONDUIT_AUTH_TOKEN:-}" ]]; then
  AUTH_HEADER=(-H "authorization: Bearer ${CONDUIT_AUTH_TOKEN}")
fi

pass() { printf '  \033[32mok\033[0m   %s\n' "$1"; }
fail() { printf '  \033[31mFAIL\033[0m %s\n' "$1"; exit 1; }
head2() { printf '\n\033[1m%s\033[0m\n' "$1"; }

post() {
  curl -sS --max-time 180 "${AUTH_HEADER[@]}" \
    -H 'content-type: application/json' \
    -X POST "$BASE/v1/chat/completions" -d "$1"
}

head2 "health"
health="$(curl -sS --max-time 10 "$BASE/healthz")"
echo "$health" | grep -q '"ok":true' || fail "healthz reports degraded: $health"
pass "healthz is 200 and default is reachable"

head2 "models"
models="$(curl -sS --max-time 10 "${AUTH_HEADER[@]}" "$BASE/v1/models")"
echo "$models" | grep -q '"conduit"' || fail "/v1/models does not list the router"
echo "$models" | grep -q '"conduit:raw"' || fail "/v1/models does not list raw"
agent_count="$(echo "$models" | grep -o '"conduit:[a-z0-9-]*"' | grep -cv '"conduit:raw"')"
[[ "$agent_count" -ge 1 ]] || fail "/v1/models lists no agents"
pass "/v1/models lists the router, raw, and $agent_count agent(s)"

head2 "raw passthrough (streaming)"
raw="$(curl -sSN --max-time 180 "${AUTH_HEADER[@]}" -H 'content-type: application/json' \
  -X POST "$BASE/v1/chat/completions" \
  -d '{"model":"conduit:raw","stream":true,"messages":[{"role":"user","content":"Reply with exactly: PONG"}]}')"
echo "$raw" | grep -q 'chat.completion.chunk' || fail "no SSE chunks came back"
echo "$raw" | grep -q '\[DONE\]' || fail "stream did not terminate with [DONE]"
pass "streamed tokens and closed cleanly"

head2 "full routing"
routed="$(post '{"model":"conduit","messages":[{"role":"user","content":"Why does my TypeScript build fail with cannot find module?"}]}')"
echo "$routed" | grep -q '"chat.completion"' || fail "unexpected response: $routed"
pass "routed request returned a completion"

head2 "explicit agent addressing"
first_agent="$(echo "$models" | grep -o '"conduit:[a-z0-9-]*"' | grep -v '"conduit:raw"' | head -1 | tr -d '"')"
addressed="$(post "{\"model\":\"$first_agent\",\"messages\":[{\"role\":\"user\",\"content\":\"Say hello.\"}]}")"
echo "$addressed" | grep -q '"chat.completion"' || fail "addressing $first_agent failed: $addressed"
pass "addressed $first_agent directly"

head2 "tool use"
# Asks for a memory write, which is a builtin and needs no MCP server running.
tooled="$(post '{"model":"conduit","messages":[{"role":"user","content":"Remember this for later: my smoke test ran today. Use your memory tool."}]}')"
echo "$tooled" | grep -q '"chat.completion"' || fail "tool request failed: $tooled"
if echo "$tooled" | grep -q 'tool: memory__write'; then
  pass "the agent called memory__write"
else
  printf '  \033[33mwarn\033[0m the model did not call a tool; check trace output\n'
  printf '       (this is a model behaviour question, not a Conduit failure)\n'
fi

head2 "traces"
traces="$(curl -sS --max-time 10 "${AUTH_HEADER[@]}" "$BASE/v1/traces?limit=1")"
echo "$traces" | grep -q '"id":"tr_' || fail "no traces were recorded"
pass "traces are being recorded"

printf '\n\033[32mall smoke checks passed\033[0m\n'
