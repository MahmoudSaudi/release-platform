#!/usr/bin/env bash
# Phase 0 smoke test: proves the stack is actually usable, not merely "up".
set -euo pipefail

WEB_URL="${WEB_URL:-http://localhost:${WEB_PORT:-8080}}"
API_URL="${API_URL:-http://localhost:${API_PORT:-3000}}"

pass() { printf '  \033[32mok\033[0m   %s\n' "$1"; }
fail() { printf '  \033[31mFAIL\033[0m %s\n' "$1" >&2; exit 1; }

need() { command -v "$1" >/dev/null 2>&1 || fail "missing dependency: $1"; }
need curl

printf 'smoke: web=%s api=%s\n' "$WEB_URL" "$API_URL"

# 1. web container liveness
[ "$(curl -fsS "$WEB_URL/healthz")" = "ok" ] || fail "web /healthz"
pass "web /healthz"

# 2. api liveness + readiness
curl -fsS "$API_URL/healthz" >/dev/null || fail "api /healthz"
pass "api /healthz"

ready="$(curl -fsS "$API_URL/readyz")"
echo "$ready" | grep -q '"status":"ready"' || fail "api /readyz -> $ready"
pass "api /readyz"

# 3. build identity
version="$(curl -fsS "$API_URL/api/version")"
echo "$version" | grep -q '"version"' || fail "api /api/version"
pass "api /api/version -> $version"

# 4. write + read through nginx -> api -> postgres
name="smoke-$(date +%s)"
curl -fsS -X POST "$WEB_URL/api/items" \
  -H 'Content-Type: application/json' \
  -d "{\"name\":\"$name\"}" >/dev/null || fail "POST /api/items"
curl -fsS "$WEB_URL/api/items" | grep -q "$name" || fail "GET /api/items missing $name"
pass "items round-trip via nginx"

# 5. worker claims and completes a job
curl -fsS -X POST "$WEB_URL/api/jobs" \
  -H 'Content-Type: application/json' \
  -d '{"kind":"smoke"}' >/dev/null || fail "POST /api/jobs"

status="queued"
for _ in $(seq 1 30); do
  jobs="$(curl -fsS "$WEB_URL/api/jobs")"
  status="$(printf '%s' "$jobs" | sed -n 's/.*"status":"\([a-z]*\)".*/\1/p' | head -n1)"
  [ "$status" = "done" ] && break
  [ "$status" = "failed" ] && fail "worker reported job failure"
  sleep 1
done
[ "$status" = "done" ] || fail "job did not complete within 30s (last status: $status)"
pass "worker completed a job"

# 6. the page itself is served
curl -fsS "$WEB_URL/" | grep -q "release-platform" || fail "web index"
pass "web index served"

printf '\n\033[32msmoke passed\033[0m\n'
