# POSIX sh on purpose: the Makefile must run on minimal images, not only where bash exists.
SHELL := /bin/sh
COMPOSE ?= docker compose

APP_VERSION ?= 0.3.3
GIT_SHA ?= $(shell git rev-parse --short HEAD 2>/dev/null || echo dev)
DATABASE_URL ?= postgres://app:devpass@localhost:5433/app
MIGRATIONS_DIR ?= $(CURDIR)/db/migrations

K3D ?= k3d
HELM ?= helm
CLUSTER ?= release-platform
NAMESPACE ?= release-platform
RELEASE ?= platform
K8S_PORT ?= 8090

export APP_VERSION
export GIT_SHA

.DEFAULT_GOAL := help

.PHONY: help up down ps logs build rebuild reset smoke lint test verify scan ci \
        migrate seed sync-chart chart-lint k8s-up k8s-deploy k8s-status k8s-smoke k8s-logs k8s-down \
        k8s-seed k8s-migrate-status load drill version psql

help: ## list available targets
	@grep -E '^[a-zA-Z0-9_-]+:.*?## ' $(MAKEFILE_LIST) | awk 'BEGIN {FS = ":.*?## "}; {printf "  \033[36m%-12s\033[0m %s\n", $$1, $$2}'

up: ## build and start the docker compose stack (waits for health)
	$(COMPOSE) up -d --build --wait --wait-timeout 180
	@printf '\nweb -> http://localhost:%s\n' "$${WEB_PORT:-8080}"
	@printf 'api -> http://localhost:%s/api/version\n' "$${API_PORT:-3000}"

down: ## stop the compose stack (keeps volumes)
	$(COMPOSE) down --remove-orphans

ps: ## show container status
	$(COMPOSE) ps

logs: ## follow compose logs
	$(COMPOSE) logs -f --tail=100

build: ## build images
	$(COMPOSE) build

rebuild: ## build images without cache
	$(COMPOSE) build --no-cache

reset: ## destroy volumes (database) and start clean
	$(COMPOSE) down -v --remove-orphans
	$(COMPOSE) up -d --build --wait --wait-timeout 180

smoke: ## end-to-end check of the compose stack
	@bash scripts/smoke.sh

lint: ## static analysis (same command as CI)
	npm --prefix apps/api run lint
	npm --prefix apps/worker run lint

test: migrate ## unit/integration tests (requires the database to be up)
	DATABASE_URL="$(DATABASE_URL)" npm --prefix apps/api test
	DATABASE_URL="$(DATABASE_URL)" npm --prefix apps/worker test

verify: lint test ## what CI must pass before an image is built

scan: ## vulnerability scan of the locally built images
	docker run --rm -v /var/run/docker.sock:/var/run/docker.sock \
		aquasec/trivy:latest image --severity CRITICAL --ignore-unfixed \
		--exit-code 1 release-platform-api:latest
	docker run --rm -v /var/run/docker.sock:/var/run/docker.sock \
		aquasec/trivy:latest image --severity CRITICAL --ignore-unfixed \
		--exit-code 1 release-platform-web:latest

ci: verify build scan ## the full local equivalent of the pipeline

migrate: ## apply pending migrations to the compose database
	DATABASE_URL="$(DATABASE_URL)" MIGRATIONS_DIR="$(MIGRATIONS_DIR)" npm --prefix apps/api run migrate

seed: ## dev-only demo rows (not a migration)
	$(COMPOSE) exec -T postgres psql -U "$${POSTGRES_USER:-app}" -d "$${POSTGRES_DB:-app}" < db/seed.sql

load: ## generate traffic against the compose stack and report status codes
	node scripts/load.mjs --url "http://localhost:$${WEB_PORT:-8080}" --duration "$${DURATION:-30}" --concurrency "$${CONCURRENCY:-8}"

drill: ## zero-downtime drill on k3d (rolling restart under load)
	node scripts/zero-downtime-drill.mjs --url "http://localhost:$(K8S_PORT)" --duration 90 --concurrency 8 \
		--action restart --release $(RELEASE) --namespace $(NAMESPACE)

sync-chart: ## copy db/migrations into the chart (single source of truth)
	node scripts/sync-chart-files.mjs

chart-lint: sync-chart ## render the chart without a cluster
	$(HELM) lint deploy/helm/platform -f deploy/helm/platform/values-local.yaml
	$(HELM) template $(RELEASE) deploy/helm/platform -n $(NAMESPACE) \
		-f deploy/helm/platform/values-local.yaml > /dev/null

k8s-up: sync-chart ## create the k3d cluster if missing, then install the chart
	@$(K3D) cluster list --no-headers 2>/dev/null | grep -q '^$(CLUSTER)' \
		|| $(K3D) cluster create $(CLUSTER) --servers 1 --agents 0 \
			--port "$(K8S_PORT):80@loadbalancer" --wait
	$(HELM) upgrade --install $(RELEASE) deploy/helm/platform \
		--namespace $(NAMESPACE) --create-namespace \
		-f deploy/helm/platform/values-local.yaml \
		--wait --timeout 5m
	@printf '\nweb -> http://localhost:%s\n' "$(K8S_PORT)"

k8s-deploy: sync-chart ## re-apply the chart on the existing cluster
	$(HELM) upgrade --install $(RELEASE) deploy/helm/platform \
		--namespace $(NAMESPACE) --create-namespace \
		-f deploy/helm/platform/values-local.yaml \
		--wait --timeout 5m

k8s-status: ## show cluster workloads
	kubectl -n $(NAMESPACE) get pods,svc,ingress -o wide

k8s-smoke: ## prove the cluster runs the immutable artifact end to end
	NAMESPACE=$(NAMESPACE) RELEASE=$(RELEASE) BASE_URL="http://localhost:$(K8S_PORT)" \
		EXPECTED_VERSION=$(APP_VERSION) bash scripts/k8s-smoke.sh

k8s-logs: ## follow api logs from the cluster
	kubectl -n $(NAMESPACE) logs -l app.kubernetes.io/component=api --tail=100 -f

k8s-seed: ## dev-only demo rows in the cluster database (not a migration)
	kubectl -n $(NAMESPACE) exec -i $(RELEASE)-postgres-0 -- psql -U $${POSTGRES_USER:-app} -d $${POSTGRES_DB:-app} < db/seed.sql

k8s-migrate-status: ## show applied/pending migrations in the cluster
	@MIGRATIONS_DIR=$(CURDIR)/db/migrations DATABASE_URL="$$(kubectl -n $(NAMESPACE) get secret $(RELEASE)-postgres -o jsonpath='{.data.url}' | base64 -d)" \
		npm --prefix apps/api run migrate -- --status

k8s-down: ## delete the k3d cluster
	$(K3D) cluster delete $(CLUSTER)

version: ## print the build identity served by the api
	@curl -fsS "http://localhost:$${API_PORT:-3000}/api/version"

psql: ## open a psql shell on the compose database
	$(COMPOSE) exec postgres psql -U "$${POSTGRES_USER:-app}" -d "$${POSTGRES_DB:-app}"
