# AgentSphere

**An explainable multi-agent AI workspace.** Describe an objective. An
orchestrator plans which specialist agents to run, and in what order. They
run (in parallel where possible) on **Groq** and **Google Gemini** models, each
able to fall back to the other. You watch every step live (what it is
searching, which model answers, the words as they are written), approve
sensitive steps before they run, stop a run at any point, and get the result
back as real, previewable, downloadable files.

[![CI](https://github.com/broukrutha/AgentSphere/actions/workflows/ci.yml/badge.svg)](https://github.com/broukrutha/AgentSphere/actions/workflows/ci.yml)

- **Planned, not hard-coded.** The orchestrator turns a prompt into an execution
  plan such as `[["web_researcher", "coder"], "qa_reviewer"]`: inner lists run
  in parallel, outer steps in sequence.
- **Live, token by token.** Answers stream over the WebSocket as they are
  written. Each graph node shows what it is doing, a running timer, the model
  answering (Groq or Gemini, with a fallback badge) and its latest line; the
  **Live** tab follows the step writing right now.
- **Grounded research with citations.** The web researcher plans focused
  queries, runs them in parallel with Google Search grounding (Gemini, with
  Groq Compound as a second backend), searches again to fill gaps, then writes
  a brief whose `[n]` markers link to a numbered source list.
- **Two providers, no single point of failure.** Every standard model call retries
  with backoff, watches for stalls (first token, idle, total), and falls back to
  the same tier on the other provider. Grounded searches try Gemini Search and
  Groq Compound sequentially so one outage does not block research. One key is
  enough; two give failover.
- **Explainable.** The graph, terminal and per-agent tabs show exactly who did
  what, with which model, for how long.
- **Human in the loop.** `coder` and `data_analyst` pause for approval before
  they run, and any MCP tool that is not marked read-only asks before it acts
  (bound to a SHA-256 fingerprint of the tool, arguments, and server version).
- **Durable.** Runs are LangGraph checkpoints in Postgres, and a run keeps going
  if its tab closes. Reload or open a second tab and the run so far is replayed
  atomically with monotonic sequence numbers, then streams on. Come back
  tomorrow and the workspace rehydrates exactly where it was. **Stop** cancels
  a running or paused run and keeps the steps that finished.
- **Refine instead of restart.** Re-run one agent with a change request and keep
  every other generated file (the Auto-Route menu → *Refine <agent>*).
- **Real files out.** The merger emits `### path` + CommonMark-length fenced
  blocks. The UI renders code, previews HTML/SVG/Markdown/CSV, and exports a ZIP
  or uploads to S3.

## Architecture

```mermaid
flowchart LR
    UI["Next.js 15 UI<br/>React Flow · GSAP"] <-->|"WebSocket /ws/{id}<br/>REST"| API[FastAPI]
    API --> G
    subgraph G[LangGraph StateGraph]
        O[orchestrator] --> R{router}
        R -->|parallel batch| S1[specialist]
        R -->|parallel batch| S2[specialist]
        S1 --> R
        S2 --> R
        R -->|queue empty| M[merger]
    end
    G <--> PG[("Postgres<br/>checkpoints · registry<br/>telemetry · memory")]
    S1 -.->|tools| MCP[MCP servers]
    O & S1 & S2 -.-> LLM["Groq · Gemini<br/>retries · fallback · streaming"]
    S1 -.->|grounded search| WEB[Google Search · Groq Compound]
```

| Agent | Model (default) | Role |
|---|---|---|
| `orchestrator` | Groq `llama-3.3-70b-versatile` | Plans the execution queue and a task for each agent (JSON mode) |
| `coder` | Gemini `gemini-flash-latest` | Complete, runnable code (pauses for approval) |
| `designer_architect` | Gemini `gemini-flash-latest` | UI files and system design |
| `web_researcher` | Gemini `gemini-flash-latest` | Deep research: query plan, parallel grounded searches, gap round, cited brief |
| `data_analyst` | Gemini `gemini-flash-latest` | Figures, trends and takeaways from data (pauses for approval) |
| `strategist` | Groq `llama-3.3-70b-versatile` | Roadmaps, priorities, risks and trade-offs |
| `communications` | Groq `llama-3.3-70b-versatile` | Emails, announcements and docs |
| `qa_reviewer` | Groq `llama-3.3-70b-versatile` | Bugs, edge cases and security issues, with fixes |
| `file_manager` | Groq `llama-3.1-8b-instant` | File structure and organization |
| `memory_archivist` | *(no LLM)* | Workspace history via Postgres full-text search |
| `merger` | *(no LLM)* | Deterministically merges outputs into files |

Each provider has a **fast** tier (`llama-3.1-8b-instant`,
`gemini-flash-lite-latest`) and a **strong** tier (`llama-3.3-70b-versatile`,
`gemini-flash-latest`). When a model fails or has no key, the same tier on the
other provider answers. Gemini 2.5 Pro, Llama 4, Kimi K2 and Qwen 3 can be
picked per agent.

Prompts, models, temperature and tools for every agent are editable at runtime
on the **Agent Registry** page (`agent_registry` table). Changes apply to the
next run without a restart. Groq and Gemini are the only providers: there is
no OpenAI dependency, and the API rejects any other model with HTTP 400. On
startup, legacy `groq:openai/*` rows or empty model IDs (e.g. `groq:`) move to
each agent's default, and `google:gemini-*` prefixes normalize to `gemini:*`.

## Quick start

**Requirements:** Python 3.11+, Node 22+, a Postgres database
([Neon](https://neon.tech) free tier works), and at least one model key:
[Groq](https://console.groq.com/keys) or
[Google Gemini](https://aistudio.google.com/apikey). Both give failover, and
Gemini adds Google Search grounding for research.

### Backend

```bash
cd agentsphere/backend
python3 -m venv .venv && source .venv/bin/activate
pip install -r requirements.txt
cp .env.example .env        # set DATABASE_URL and GROQ_API_KEY and/or GEMINI_API_KEY
python check_llm.py         # optional: checks each key, its models and a grounded search
uvicorn main:app --reload --port 8000
```

Tables are created on first start. `GET http://localhost:8000/health` reports
the database, the graph, each MCP server and which model providers have keys
(the top bar shows the same as Groq / Gemini chips).

### Frontend

```bash
cd agentsphere/frontend
npm install
cp .env.example .env.local  # defaults point at localhost:8000
npm run dev
```

Open <http://localhost:3000>, create a workspace, and run an objective.

## Configuration

Every backend setting is documented in
[`agentsphere/backend/.env.example`](agentsphere/backend/.env.example). The most useful:

| Variable | Default | Purpose |
|---|---|---|
| `DATABASE_URL` | *(required)* | Postgres for checkpoints, registry, telemetry and memory |
| `GROQ_API_KEY` / `GEMINI_API_KEY` | *(one required)* | Model keys; with both, each falls back to the other |
| `DEFAULT_FAST_MODEL` / `DEFAULT_STRONG_MODEL` | `groq:llama-3.1-8b-instant` / `groq:llama-3.3-70b-versatile` | Seed models for the registry |
| `ORCHESTRATOR_MODEL` / `SEARCH_MODEL` | `groq:llama-3.3-70b-versatile` / `gemini:gemini-flash-latest` | Planner and grounded-search models |
| `GEMINI_THINKING` | `low` | Gemini thinking budget: `off`, `low`, `high` or `auto` |
| `RESEARCH_BREADTH` / `RESEARCH_DEPTH` | `3` / `2` | Parallel searches per round (`1–6`), and rounds (`1–3`) |
| `LLM_FIRST_TOKEN_TIMEOUT` / `LLM_IDLE_TIMEOUT` / `LLM_REQUEST_TIMEOUT` | `45` / `60` / `180` s | Stall and total request timeouts before retry or fallback |
| `GRAPH_RECURSION_LIMIT` | `40` | Max LangGraph supersteps per run |
| `MIGRATE_LEGACY_MODELS` | `true` | Move legacy `groq:openai/*` and empty model rows to defaults on startup |
| `MODEL_OVERRIDE` | — | Force one model for every call (disables Google Search grounding unless set to Gemini) |
| `GROQ_BASE_URL` | — | Optional custom OpenAI-compatible base URL for Groq |
| `MCP_ALLOW_PRIVATE_HTTP` / `MCP_ALLOW_INSECURE_HTTP` / `MCP_ALLOWED_ENV_VARS` | `false` / `false` / — | Opt-in overrides for private/plaintext HTTP MCP servers and env var allowlist |
| `ALLOWED_ORIGINS` | `http://localhost:3000,...` | Frontend origins allowed by CORS, mutating REST CSRF checks, and the WebSocket (`*` disables credentials) |
| `AWS_S3_BUCKET` | — | Upload exports to S3 instead of downloading a ZIP |

Frontend: `NEXT_PUBLIC_API_URL` (default `http://localhost:8000`) and
`NEXT_PUBLIC_WS_URL` (default `ws://localhost:8000`, with no `/ws` or trailing `/`).

### MCP tools

Add [Model Context Protocol](https://modelcontextprotocol.io) servers on the
**MCP Servers** page (stdio command or streamable HTTP URL), then assign their
tools to agents in the registry. Secrets stay in the backend `.env` and are
referenced **by name**: core backend secrets and runtime-hijack env vars
(`DATABASE_URL`, `GROQ_API_KEY`, `GEMINI_API_KEY`, `AWS_*`, `LD_*`, `PATH`,
`PYTHONPATH`, `NODE_OPTIONS`, etc.) are blocked by default, and stdio servers
start in a dedicated temporary working directory instead of `agentsphere/backend/`.
Tools annotated `readOnlyHint` (without `destructiveHint`) run freely; anything
else pauses the run for your approval.

## API

| Method | Path | Description |
|---|---|---|
| `GET` | `/health` | Liveness and readiness (database, graph, agents, MCP, model providers, search) |
| `WS` | `/ws/{workspace_id}` | Run, stream, approve, deny or stop (see below) |
| `GET` | `/workspace/{id}/state` | Latest checkpoint: timeline, artifact, pending approvals (including tool details) |
| `GET` / `PUT` | `/workspace/{id}/name` | Workspace display name |
| `POST` | `/workspace/{id}/duplicate` | Copy a workspace transactionally, including run history and memory notes |
| `DELETE` | `/workspace/{id}` | Delete checkpoints, telemetry, name, memory notes and replay buffer |
| `GET` | `/workspaces` | All workspaces, with status and token totals |
| `GET` | `/logs?page=&page_size=&search=` | Agent telemetry, paginated and searchable |
| `GET` / `PUT` | `/agents`, `/agents/{id}` | Agent registry |
| `GET` / `POST` / `DELETE` | `/mcp/servers[/{name}]` | MCP server config (`POST .../reconnect` too) |
| `GET` | `/mcp/tools` | Tools from all connected MCP servers |
| `POST` | `/deploy/export` | Validate IDs, paths and sizes, then return a ZIP or upload to S3 |

### WebSocket protocol

On connect the server sends `{"type": "REHYDRATE_STATE", "ts": ..., ...}` with
the saved timeline, artifact, and any pending approvals (including tool names
and arguments). The client then sends:

```jsonc
{"prompt": "Build a landing page", "file_context": "...", "mode": "creator"}
{"prompt": "Make the hero copy shorter", "mode": "modifier", "rerun_target": "communications"}
{"action": "approve"}   // or {"action": "deny"} while a node or tool is pending
{"action": "cancel"}    // or {"action": "stop"}; cancels running or paused runs
```

The server streams (messages carry `ts`; run events also carry a monotonic `seq`,
and ones replayed to a late tab carry `replay: true`):

| Type | Fields | Meaning |
|---|---|---|
| `RUN_STATUS` | `status`: `idle` \| `running` \| `paused` \| `completed` \| `cancelled` \| `error`, `tokens`, `elapsed_ms`, `message` | The run as a whole |
| `NODE_UPDATE` | `node`, `status`: `running` \| `pending` \| `completed` \| `error` \| `cancelled`, `log`, `depth`, `model`, `latency_ms`, `compute_ms`, `tokens`, `sources`, `owner`, `tool` | A step started or finished. `pending` carries `gated`: only gated steps ask for approval |
| `NODE_STREAM` | `node`, `delta` (or `reset: true`, `reason`) | Text the step is writing, batched every 50 ms |
| `NODE_ACTIVITY` | `node`, `phase`: `model` \| `fallback` \| `retry` \| `plan` \| `search` \| `sources` \| `tool` …, `label` | Progress notes: model answering, fallback, queries, sources, tool calls |

Per-node extras: `execution_plan`, `execution_queue`, and `reasoning`
(orchestrator), `artifact`, `tokens`, and `tool_calls` (specialists), and
`artifact`, `tokens`, `latency_ms`, and `compute_ms` (merger).

## Security

AgentSphere is built to run on your own machine or behind your own access
control. **It has no login.** Anyone who can reach the backend can run prompts
on your model keys and register MCP servers, and a stdio MCP server is a command
the backend runs. Keep it on `localhost` (uvicorn's default), or put it behind
an authenticating proxy or VPN.

Within that model:

- Both WebSocket handshakes and mutating REST endpoints (`POST`, `PUT`, `DELETE`,
  `PATCH`) reject browser requests whose `Origin` header is not in
  `ALLOWED_ORIGINS` (case-normalized). CORS disables `allow_credentials` when
  `ALLOWED_ORIGINS` contains `*`.
- The frontend sets `X-Frame-Options: DENY`, `Content-Security-Policy: frame-ancestors 'none'`,
  `X-Content-Type-Options: nosniff`, and `Referrer-Policy: strict-origin-when-cross-origin`.
- Generated HTML previews run in a sandboxed iframe (`sandbox="allow-scripts"`,
  no `allow-same-origin`, `allow-forms`, or `allow-popups`) with a strict
  injected CSP and escaped `</style` / `</script` closing tags. SVG renders
  through `<img>` (scripts never run), Markdown never renders raw HTML and
  restricts links to `http(s)` / `#` anchors (opening external links in a new
  tab with `noopener noreferrer`), and remote Markdown images are not
  auto-loaded.
- Exports validate `workspace_id` (`^[A-Za-z0-9_-]{1,128}$`) and reject absolute,
  drive-letter, control-character, traversal, and case-insensitive duplicate
  paths, and cap file/package sizes (5 MB/file, 20 MB total).
- MCP configs block secret/hijack env vars (`DATABASE_URL`, `GROQ_API_KEY`,
  `GEMINI_API_KEY`, `AWS_*`, `LD_*`, `PATH`, etc.), validate HTTP URLs against
  cloud-metadata/private IPs and plaintext HTTP by default, run stdio servers
  in a temporary directory instead of `backend/`, and bind non-read-only tool
  approvals to a SHA-256 fingerprint of the tool, arguments, and server version.

## Development

```bash
# backend: lint, then unit + WebSocket + MCP tests (no database or model keys needed)
cd agentsphere/backend && pip install -r requirements-dev.txt && ruff check . && pytest

# backend: also run the Postgres integration suite against a throwaway database
TEST_DATABASE_URL=postgresql://postgres:postgres@localhost:5432/agentsphere_test pytest --cov=core --cov=main --cov-fail-under=90

# frontend
cd agentsphere/frontend && npm run typecheck && npm run lint && npm test && npm run build
```

| Metric | Value |
|---|---|
| Backend tests | 383 (374 without Postgres), ~36 s with Postgres |
| Backend coverage (`core` + `main`) | 90.2% with the Postgres suite (CI fails under 90%) |
| Frontend tests (vitest) | 116, ~1 s |
| Lint | ruff and ESLint (Next.js + React Hooks rules): clean |
| `npm audit` | 0 vulnerabilities |
| Workspace route first-load JS | 298 kB (language grammars load on demand) |
| Accessibility & Lighthouse | Axe/Lighthouse audits were run manually prior to the latest refactor; not yet enforced in CI |

Groq and Gemini are scripted in tests (streaming, retries, fallback, grounded
search, stalls), so nothing is ever sent to either. CI runs both suites on
every push to `main`, `feature/**`, and `fix/**` and on pull requests, with a
real Postgres service.

## Project layout

```
agentsphere/
├── backend/
│   ├── main.py               FastAPI app: REST, WebSocket streaming, HITL, export
│   ├── check_llm.py          Checks each model key, its models and grounded search
│   ├── core/
│   │   ├── llm/              Groq + Gemini SDK providers, router (retries, stall watchdog, fallback), model tiers
│   │   ├── research.py       Deep research: query plan, parallel grounded search, sources, citations
│   │   ├── events.py         Live stream / activity events bound to the running node
│   │   ├── runs.py           One background run per workspace: fan-out, replay, cancel
│   │   ├── graph.py          LangGraph StateGraph (orchestrator → router → specialists → merger)
│   │   ├── orchestrator.py   Planning, validation and dependency ordering
│   │   ├── merger.py         Deterministic ### file merger
│   │   ├── common.py         Agent runner, model resolution, MCP tool loop
│   │   ├── mcp_client.py     MCP connections (stdio and streamable HTTP)
│   │   ├── registry.py       Runtime agent configuration
│   │   └── agents/           One module per specialist
│   └── tests/                pytest suites (+ a tiny MCP echo server fixture)
└── frontend/
    ├── app/                  Routes: /, /workspace/[id], /workspaces, /agents, /mcp, /logs
    ├── components/           Canvas, live view, run bar, output viewer, preview, registry, MCP and logs pages
    ├── hooks/                useAgentSocket (WS + reconnect), useTicker (one shared clock), useMotion
    ├── lib/                  Live run reducer, artifact parsing, preview helpers, providers, motion tokens
    └── tests/                vitest suites
```

## Troubleshooting

- **`DATABASE_URL is not set`**: copy `.env.example` to `.env` in `agentsphere/backend`.
- **Stuck on "Connecting" or "Disconnected"**: the backend is down or `NEXT_PUBLIC_WS_URL`
  is wrong. Use `ws://localhost:8000`, without `/ws` or a trailing slash. After 5
  failed retries (or immediately on origin rejection, close code `1008`), auto-retry
  stops. If you serve the frontend from another address, add it to `ALLOWED_ORIGINS`:
  the backend logs `Rejected WebSocket from origin ...` when it is missing.
- **"Add a model key to start"** in the Live tab, or grey Groq / Gemini chips in
  the top bar: set `GROQ_API_KEY` and/or `GEMINI_API_KEY` in
  `agentsphere/backend/.env` and restart the backend.
- **`Warning: <ref> is not available to this key; using <sub>.`**: run
  `python check_llm.py` to see which models each key can use. The router
  substitutes an available model on the same provider, then falls back to the
  other provider.
- **A step shows a "fallback" badge**: its first model failed (rate limit,
  outage, stall) and the other provider answered. The terminal says why.
- **Memory search setup**: `memory_archivist` uses Postgres full-text search, so
  `pgvector` is not required.
- **A run waits forever**: a node or tool call is pending approval. Approve, deny,
  or stop it in the output panel, the run progress bar, or on the graph node.
