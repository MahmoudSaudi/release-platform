# POSIX sh on purpose: the Makefile must run on minimal images, not only where bash exists.
SHELL := /bin/sh
COMPOSE ?= docker compose

APP_VERSION ?= 0.1.0
GIT_SHA ?= $(shell git rev-parse --short HEAD 2>/dev/null || echo dev)
export APP_VERSION
export GIT_SHA

.DEFAULT_GOAL := help

.PHONY: help up down ps logs build rebuild reset smoke version psql

help: ## list available targets
	@grep -E '^[a-zA-Z0-9_-]+:.*?## ' $(MAKEFILE_LIST) | awk 'BEGIN {FS = ":.*?## "}; {printf "  \033[36m%-10s\033[0m %s\n", $$1, $$2}'

up: ## build and start the whole stack
	$(COMPOSE) up -d --build
	@printf '\nweb -> http://localhost:%s\n' "$${WEB_PORT:-8080}"
	@printf 'api -> http://localhost:%s/api/version\n' "$${API_PORT:-3000}"

down: ## stop the stack (keeps volumes)
	$(COMPOSE) down --remove-orphans

ps: ## show container status
	$(COMPOSE) ps

logs: ## follow logs
	$(COMPOSE) logs -f --tail=100

build: ## build images
	$(COMPOSE) build

rebuild: ## build images without cache
	$(COMPOSE) build --no-cache

reset: ## destroy volumes (database) and start clean
	$(COMPOSE) down -v --remove-orphans
	$(COMPOSE) up -d --build

smoke: ## end-to-end check of the running stack
	@bash scripts/smoke.sh

version: ## print the build identity served by the api
	@curl -fsS "http://localhost:$${API_PORT:-3000}/api/version"

psql: ## open a psql shell on the database
	$(COMPOSE) exec postgres psql -U "$${POSTGRES_USER:-app}" -d "$${POSTGRES_DB:-app}"
