# Developer shortcuts. Run `make help` for the list.
BACKEND  := agentsphere/backend
FRONTEND := agentsphere/frontend
PYTHON   ?= python3
VENV     := $(BACKEND)/.venv
PY       := $(abspath $(VENV))/bin/python

.DEFAULT_GOAL := help
.PHONY: help setup setup-backend setup-frontend dev-backend dev-frontend \
        test test-backend test-backend-pg test-frontend lint lint-backend lint-frontend \
        format build up down

help: ## Show this help
	@grep -E '^[a-zA-Z_-]+:.*?## ' $(MAKEFILE_LIST) | awk 'BEGIN {FS = ":.*?## "}; {printf "  %-18s %s\n", $$1, $$2}'

setup: setup-backend setup-frontend ## Install backend (venv) and frontend dependencies

setup-backend: ## Create the backend venv and install runtime + dev requirements
	$(PYTHON) -m venv $(VENV)
	$(PY) -m pip install --upgrade pip
	$(PY) -m pip install -r $(BACKEND)/requirements.txt -r $(BACKEND)/requirements-dev.txt

setup-frontend: ## Install frontend dependencies from the lockfile
	cd $(FRONTEND) && npm ci

dev-backend: ## Run the API with reload on http://localhost:8000 (needs backend/.env)
	cd $(BACKEND) && $(PY) -m uvicorn main:app --reload --port 8000

dev-frontend: ## Run the UI on http://localhost:3000
	cd $(FRONTEND) && npm run dev

test: test-backend test-frontend ## Run all unit tests

test-backend: ## Backend tests (no network, no database)
	cd $(BACKEND) && $(PY) -m pytest

test-backend-pg: ## Backend tests including Postgres ones (set TEST_DATABASE_URL)
	@test -n "$(TEST_DATABASE_URL)" || (echo "Set TEST_DATABASE_URL=postgresql://..." && exit 1)
	cd $(BACKEND) && TEST_DATABASE_URL=$(TEST_DATABASE_URL) $(PY) -m pytest

test-frontend: ## Frontend unit tests (Vitest)
	cd $(FRONTEND) && npm test

lint: lint-backend lint-frontend ## Lint and type-check everything

lint-backend: ## ruff lint + format check
	cd $(BACKEND) && $(PY) -m ruff check . && $(PY) -m ruff format --check .

lint-frontend: ## ESLint + TypeScript
	cd $(FRONTEND) && npm run lint && npm run typecheck

format: ## Auto-format the backend
	cd $(BACKEND) && $(PY) -m ruff check --fix . && $(PY) -m ruff format .

build: ## Production build of the frontend
	cd $(FRONTEND) && npm run build

up: ## Start Postgres + backend + frontend with Docker Compose
	docker compose up --build

down: ## Stop the Docker Compose stack (data volume is kept)
	docker compose down
