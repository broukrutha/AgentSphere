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
  written. The run plays out on a stage of particles: the prompt breaks into a
  sphere, the sphere splits into the agents the plan picked, and the points land
  as your result. Drag the timeline to go back through all of it.
- **Grounded research with citations.** The web researcher plans focused
  queries, runs them in parallel with Google Search grounding (Gemini, with
  Groq Compound as a second backend), searches again to fill gaps, then writes
  a brief whose `[n]` markers link to a numbered source list.
- **Two providers, no single point of failure.** Every call retries with
  backoff, watches for stalls (first token, idle, total), and falls back to the
  same tier on the other provider. One key is enough; two give failover.
- **Explainable.** **Details** has the live text, the graph, every agent's output
  and the event log: who did what, with which model, for how long.
- **Human in the loop.** `coder` and `data_analyst` pause for approval before
  they run, and any MCP tool that is not marked read-only asks before it acts.
  You hold the button to allow a step, so a stray tap cannot.
- **Durable.** Runs are LangGraph checkpoints in Postgres, and a run keeps going
  if its tab closes. Reload or open a second tab and the run so far is replayed,
  then streams on. Come back tomorrow and the workspace rehydrates exactly where
  it was. **Stop** cancels a run and keeps the steps that finished. If a step
  fails, **Try again** picks the run up at that step instead of starting over.
- **Refine instead of restart.** Re-run one agent with a change request and keep
  every other generated file (**Next prompt** → *Only <agent>*).
- **Real files out.** The merger emits `### path` + fenced blocks. The UI renders
  code, previews HTML/SVG/Markdown/CSV, and exports a ZIP or uploads to S3.
- **At home on any screen.** Light and dark themes, a command palette
  (<kbd>Ctrl</kbd>/<kbd>⌘</kbd> <kbd>K</kbd>) that reaches every page, workspace and
  agent, and layouts for phones, phones held sideways, tablets and desktops.
  Reduced motion and browsers without WebGL get the same app, only calmer.

## Architecture

```mermaid
flowchart LR
    UI["Next.js 15 UI<br/>GSAP · WebGL · React Flow"] <-->|"WebSocket /ws/{id}<br/>REST"| API[FastAPI]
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
no OpenAI dependency, and the API rejects any other model with HTTP 400. Rows
left on retired models (such as Groq's `openai/gpt-oss-*`) move to each agent's
default on startup.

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
| `RESEARCH_BREADTH` / `RESEARCH_DEPTH` | `3` / `2` | Parallel searches per round, and rounds |
| `LLM_FIRST_TOKEN_TIMEOUT` / `LLM_IDLE_TIMEOUT` | `45` / `60` s | Stall detection before retry or fallback |
| `MODEL_OVERRIDE` | — | Force one model for every call |
| `ALLOWED_ORIGINS` | `http://localhost:3000,...` | Frontend origins allowed by CORS and on the WebSocket |
| `AWS_S3_BUCKET` | — | Upload exports to S3 instead of downloading a ZIP |

Frontend: `NEXT_PUBLIC_API_URL` (default `http://localhost:8000`) and
`NEXT_PUBLIC_WS_URL` (default `ws://localhost:8000`, with no `/ws` suffix).

### MCP tools

Add [Model Context Protocol](https://modelcontextprotocol.io) servers on the
**MCP Servers** page (stdio command or streamable HTTP URL), then assign their
tools to agents in the registry. Secrets stay in the backend `.env` and are
referenced **by name**: a stdio server only receives the env vars you list.
Tools annotated `readOnlyHint` run freely; anything else pauses the run for
your approval.

## API

| Method | Path | Description |
|---|---|---|
| `GET` | `/health` | Liveness and readiness (database, graph, agents, MCP, model providers, search) |
| `WS` | `/ws/{workspace_id}` | Run, stream, approve or deny (see below) |
| `GET` | `/workspace/{id}/state` | Latest checkpoint: timeline, artifact, pending approvals |
| `GET` / `PUT` | `/workspace/{id}/name` | Workspace display name |
| `POST` | `/workspace/{id}/duplicate` | Copy a workspace, including its run history |
| `DELETE` | `/workspace/{id}` | Delete checkpoints, telemetry, name and memory notes |
| `GET` | `/workspaces` | All workspaces, last used first, with `updated_at`, token totals and `status`: `new` \| `running` \| `in_progress` \| `completed` |
| `GET` | `/logs?page=&page_size=&search=` | Agent telemetry with workspace names, paginated and searchable |
| `GET` / `PUT` | `/agents`, `/agents/{id}` | Agent registry |
| `GET` / `POST` / `DELETE` | `/mcp/servers[/{name}]` | MCP server config (`POST .../reconnect` too) |
| `GET` | `/mcp/tools` | Tools from all connected MCP servers |
| `POST` | `/deploy/export` | Validate files, then return a ZIP or upload to S3 |

### WebSocket protocol

On connect the server sends one `{"type": "REHYDRATE_STATE", ...}` that says how
things stand: `status` (`idle`, or one of the `RUN_STATUS` values below),
`prompt`, `timeline`, `pending_approval_nodes`, and in `values` the plan, each
agent's task and output, and the artifact. A failed run adds `failed_node` and a
plain `message`. A run in flight adds `elapsed_ms` and `events`, everything it has
reported so far. The client then sends:

```jsonc
{"prompt": "Build a landing page", "file_context": "...", "mode": "creator"}
{"prompt": "Make the hero copy shorter", "mode": "modifier", "rerun_target": "communications"}
{"action": "approve"}   // or {"action": "deny"} while a node is pending
{"action": "cancel"}    // stop the run; finished steps are kept
{"action": "retry"}     // run a failed step again; finished steps are kept
```

The server streams (every message carries `ts`; ones replayed to a late tab
also carry `replay: true`):

| Type | Fields | Meaning |
|---|---|---|
| `RUN_STATUS` | `status`: `running` \| `paused` \| `completed` \| `cancelled` \| `error`, `tokens`, `elapsed_ms`, `message` | The run as a whole. Two more go only to the sender of a request that cannot be done: `busy` (a run is already going) and `idle` (there is nothing to do it to) |
| `NODE_UPDATE` | `node`, `status`: `running` \| `pending` \| `completed` \| `error` \| `cancelled` \| `skipped`, `log`, `depth`, `model`, `latency_ms`, `sources` | A step started or finished. `pending` carries `gated`: only gated steps ask for approval. `skipped` means you denied it |
| `NODE_STREAM` | `node`, `delta` (or `reset: true`) | Text the step is writing, batched every 50 ms |
| `NODE_ACTIVITY` | `node`, `phase`: `model` \| `fallback` \| `retry` \| `plan` \| `search` \| `sources` \| `tool` …, `label` | Progress notes: model answering, fallback, queries, sources |

Per-node extras: `execution_plan` (orchestrator), `artifact` and `tool_calls`
(specialists), and `artifact`, `tokens`, `latency_ms` (merger).

## Security

AgentSphere is built to run on your own machine or behind your own access
control. **It has no login.** Anyone who can reach the backend can run prompts
on your model keys and register MCP servers, and a stdio MCP server is a command
the backend runs. Keep it on `localhost` (uvicorn's default), or put it behind
an authenticating proxy or VPN.

Within that model:

- The WebSocket only accepts browsers from `ALLOWED_ORIGINS`, so other websites
  you visit cannot drive your local instance. (CORS does not cover WebSockets.)
- Cross-site form posts are rejected: the API only parses JSON bodies, and CORS
  blocks JSON requests from other origins.
- Generated HTML previews run in a sandboxed iframe without same-origin access,
  SVG renders through `<img>` (scripts never run), and Markdown never renders
  raw HTML. Citation and source links only accept `http(s)` URLs and open in a
  new tab with `noopener`.
- Exports reject absolute paths, `..` and duplicates, and cap file and package
  sizes.
- MCP servers only receive the environment variables you name, and any tool not
  marked read-only waits for your approval.

## Development

```bash
# backend: lint, then unit + WebSocket + MCP tests (no database or model keys needed)
cd agentsphere/backend && pip install -r requirements-dev.txt && ruff check . && pytest

# backend: also run the Postgres integration suite against a throwaway database
TEST_DATABASE_URL=postgresql://postgres:postgres@localhost:5432/agentsphere_test pytest --cov=core --cov=main

# frontend
cd agentsphere/frontend && npm run typecheck && npm run lint && npm test && npm run build
```

| Metric | Value |
|---|---|
| Backend tests | 276 (267 without Postgres), ~7 s |
| Backend coverage (`core` + `main`) | 94% with the Postgres suite (CI fails under 90%) |
| Frontend tests (vitest) | 158, under 2 s |
| Lint | ruff and ESLint (Next.js + React Hooks rules): clean |
| `npm audit` | 0 vulnerabilities |
| Accessibility (axe, WCAG 2.2 A/AA) | 0 violations on every page in both themes, on desktop and phone, and during a live run (streaming, asking, finished, details, dialogs) |
| Lighthouse, desktop | 99 performance; 100 accessibility, best practices, SEO |
| Lighthouse, mobile | 82–86 performance on a machine without a GPU, where the CPU draws the particles; 97–99 with WebGL off. Largest paint 0.9 s; 100 accessibility, best practices, SEO |
| First-load JS | 146–169 kB per route (the stage, language grammars, previews and dialogs load on demand) |

Groq and Gemini are scripted in tests (streaming, retries, fallback, grounded
search, stalls), so nothing is ever sent to either. CI runs both suites on
every push and pull request, with a real Postgres service.

### Changing the UI

[`design-system/agentsphere/MASTER.md`](design-system/agentsphere/MASTER.md) has the
colors, type, the stage, component classes and motion rules. Claude Code also
picks up the [UI/UX Pro Max](https://github.com/nextlevelbuilder/ui-ux-pro-max-skill)
skill from `.claude/skills/ui-ux-pro-max` (MIT licensed; needs Python 3 for its search script).

## Project layout

```
.claude/skills/ui-ux-pro-max/ UI/UX guidance for Claude Code
design-system/agentsphere/    Design tokens, the stage, components and motion rules
agentsphere/
├── backend/
│   ├── main.py               FastAPI app: REST, WebSocket streaming, HITL, export
│   ├── check_llm.py          Checks each model key, its models and grounded search
│   ├── core/
│   │   ├── llm/              Groq + Gemini SDK providers, router (retries, stall watchdog, fallback), model tiers
│   │   ├── research.py       Deep research: query plan, parallel grounded search, sources, citations
│   │   ├── events.py         Live stream / activity events bound to the running node
│   │   ├── runs.py           One background run per workspace: fan-out, replay, cancel
│   │   ├── run_state.py      What a saved run looks like to the UI: outcome, timeline, approvals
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
    ├── components/           Pages, stage/ (behind every page), run/ (prompt, timeline, approval, result), agents/, details, dialogs
    ├── hooks/                useAgentSocket (WS + reconnect), useStory (a run as beats), useFollowed (which parallel agent to show), useTicker (one shared clock), useMotion
    ├── lib/                  stage/ (particles, giant words, the GSAP timeline), session reducer (what the socket reports), story, live run reducer, artifact parsing, theme, API client
    └── tests/                vitest suites
```

## Troubleshooting

- **`DATABASE_URL is not set`**: copy `.env.example` to `.env` in `agentsphere/backend`.
- **"The backend is not reachable"**: it is down or `NEXT_PUBLIC_WS_URL` is wrong.
  Use `ws://localhost:8000`, without `/ws`. If you serve the frontend from
  another address, add it to `ALLOWED_ORIGINS`: the backend logs
  `Rejected WebSocket from origin ...` when it is missing.
- **"No model key yet"** under the prompt box: set `GROQ_API_KEY` and/or `GEMINI_API_KEY` in
  `agentsphere/backend/.env` and restart the backend.
- **`model ... not available`**: run `python check_llm.py` to see which models
  each key can use. The router substitutes an available model on the same
  provider, then falls back to the other provider.
- **A step shows a "fallback" badge**: its first model failed (rate limit,
  outage, stall) and the other provider answered. **Details** → *System events* says why.
- **Warning about the `vector` extension**: harmless. Memory search uses
  Postgres full-text search, so pgvector is not needed.
- **A run waits forever**: a step needs your permission. Hold the round button to
  allow it, or choose *Deny and skip it*.
