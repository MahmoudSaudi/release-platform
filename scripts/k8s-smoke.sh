#!/usr/bin/env bash
# Kubernetes smoke test: proves the cluster runs the immutable artifact,
# not just that pods are "Running".
set -euo pipefail

NAMESPACE="${NAMESPACE:-release-platform}"
RELEASE="${RELEASE:-platform}"
BASE_URL="${BASE_URL:-http://localhost:8090}"
EXPECTED_VERSION="${EXPECTED_VERSION:-}"

pass() { printf '  \033[32mok\033[0m   %s\n' "$1"; }
fail() { printf '  \033[31mFAIL\033[0m %s\n' "$1" >&2; exit 1; }

need() { command -v "$1" >/dev/null 2>&1 || fail "missing dependency: $1"; }
need kubectl
need curl

printf 'k8s smoke: namespace=%s url=%s\n' "$NAMESPACE" "$BASE_URL"

# 1. every workload reports Available (not merely "Running")
kubectl -n "$NAMESPACE" wait --for=condition=available deployment --all --timeout=180s >/dev/null
pass "deployments available"

# 2. the pods are running a digest, never a mutable tag
image="$(kubectl -n "$NAMESPACE" get pods -l app.kubernetes.io/component=api \
  -o jsonpath='{.items[0].spec.containers[0].image}')"
case "$image" in
  *@sha256:*) pass "api runs by digest: ${image##*/}" ;;
  *) fail "api is running a mutable reference: $image" ;;
esac

# 3. the application answers through the ingress
for _ in $(seq 1 30); do
  curl -fsS "$BASE_URL/healthz" >/dev/null 2>&1 && break
  sleep 2
done
[ "$(curl -fsS "$BASE_URL/healthz")" = "ok" ] || fail "ingress -> web /healthz"
pass "ingress -> web"

version="$(curl -fsS "$BASE_URL/api/version")"
digest="$(printf '%s' "$version" | sed -n 's/.*"imageDigest":"\(sha256:[0-9a-f]*\)".*/\1/p')"
if [ -n "$digest" ]; then
  case "$image" in
    *@$digest) pass "app reports its own digest: $digest" ;;
    *) fail "digest mismatch: app says $digest, pod runs $image" ;;
  esac
fi
if [ -n "$EXPECTED_VERSION" ]; then
  echo "$version" | grep -q "\"version\":\"$EXPECTED_VERSION\"" \
    || fail "expected version $EXPECTED_VERSION, got: $version"
fi
pass "api /api/version -> $version"

# 4. write path through ingress -> web -> api -> postgres
name="k8s-smoke-$(date +%s)"
curl -fsS -X POST "$BASE_URL/api/items" \
  -H 'Content-Type: application/json' \
  -d "{\"name\":\"$name\"}" >/dev/null || fail "POST /api/items"
curl -fsS "$BASE_URL/api/items" | grep -q "$name" || fail "GET /api/items missing $name"
pass "items round-trip"

# 5. the worker in the cluster completes a job
curl -fsS -X POST "$BASE_URL/api/jobs" \
  -H 'Content-Type: application/json' \
  -d '{"kind":"k8s-smoke"}' >/dev/null || fail "POST /api/jobs"

status="queued"
for _ in $(seq 1 40); do
  jobs="$(curl -fsS "$BASE_URL/api/jobs")"
  status="$(printf '%s' "$jobs" | sed -n 's/.*"status":"\([a-z]*\)".*/\1/p' | head -n1)"
  [ "$status" = "done" ] && break
  [ "$status" = "failed" ] && fail "worker reported job failure"
  sleep 1
done
[ "$status" = "done" ] || fail "job did not complete (last status: $status)"
pass "worker completed a job"

# 6. rollout state is fully settled
kubectl -n "$NAMESPACE" rollout status "deployment/${RELEASE}-api" --timeout=60s >/dev/null
pass "api rollout settled"

printf '\n\033[32mk8s smoke passed\033[0m\n'
