# AgentSphere

**An explainable multi-agent AI workspace.** Describe an objective. An
orchestrator plans which specialist agents to run, and in what order. They
run (in parallel where possible) on Groq-hosted open models. You watch every
step live as a node graph, approve sensitive steps before they run, and get
the result back as real, previewable, downloadable files.

[![CI](https://github.com/broukrutha/AgentSphere/actions/workflows/ci.yml/badge.svg)](https://github.com/broukrutha/AgentSphere/actions/workflows/ci.yml)

- **Planned, not hard-coded.** The orchestrator turns a prompt into an execution
  plan such as `[["web_researcher", "coder"], "qa_reviewer"]`: inner lists run
  in parallel, outer steps in sequence.
- **Explainable.** Every agent streams its status, depth and output over a
  WebSocket. The graph, terminal and per-agent tabs show exactly who did what.
- **Human in the loop.** `coder` and `data_analyst` pause for approval before
  they run, and any MCP tool that is not marked read-only asks before it acts.
- **Durable.** Runs are LangGraph checkpoints in Postgres. Reload, reconnect or
  come back tomorrow and the workspace rehydrates exactly where it was.
- **Refine instead of restart.** Re-run one agent with a change request and keep
  every other generated file (the Auto-Route menu → *Refine <agent>*).
- **Real files out.** The merger emits `### path` + fenced blocks. The UI renders
  code, previews HTML/SVG/Markdown/CSV, and exports a ZIP or uploads to S3.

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
    O & S1 & S2 -.-> GROQ[Groq API]
```

| Agent | Model (default) | Role |
|---|---|---|
| `orchestrator` | gpt-oss-20b | Plans the execution queue and a task for each agent |
| `coder` | gpt-oss-120b | Complete, runnable code (pauses for approval) |
| `designer_architect` | gpt-oss-120b | UI files and system design |
| `strategist` | gpt-oss-120b | Roadmaps, priorities, risks and trade-offs |
| `web_researcher` | gpt-oss-20b | Research briefs; uses MCP tools such as web search when connected |
| `data_analyst` | gpt-oss-20b | Figures, trends and takeaways from data (pauses for approval) |
| `communications` | gpt-oss-20b | Emails, announcements and docs |
| `file_manager` | gpt-oss-20b | File structure and organization |
| `qa_reviewer` | gpt-oss-20b | Bugs, edge cases and security issues, with fixes |
| `memory_archivist` | *(no LLM)* | Workspace history via Postgres full-text search |
| `merger` | *(no LLM)* | Deterministically merges outputs into files |

Prompts, models, temperature and tools for every agent are editable at runtime
on the **Agent Registry** page (`agent_registry` table). Changes apply to the
next run without a restart. Groq is the only provider, and the API rejects any
other model with HTTP 400.

## Quick start

**Requirements:** Python 3.11+, Node 22+, a Postgres database
([Neon](https://neon.tech) free tier works), and a
[Groq API key](https://console.groq.com/keys).

### Backend

```bash
cd agentsphere/backend
python3 -m venv .venv && source .venv/bin/activate
pip install -r requirements.txt
cp .env.example .env        # set DATABASE_URL and GROQ_API_KEY
python check_groq.py        # optional: confirms your key and models
uvicorn main:app --reload --port 8000
```

Tables are created on first start. `GET http://localhost:8000/health` reports
the database, the graph and each MCP server.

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
| `GROQ_API_KEY` | *(required)* | Groq key |
| `DEFAULT_FAST_MODEL` / `DEFAULT_STRONG_MODEL` | `groq:openai/gpt-oss-20b` / `-120b` | Seed models for the registry |
| `GROQ_MODEL_OVERRIDE` | — | Force one model for every agent |
| `ALLOWED_ORIGINS` | `http://localhost:3000,...` | CORS origins |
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
| `GET` | `/health` | Liveness and readiness (database, graph, agents, MCP status) |
| `WS` | `/ws/{workspace_id}` | Run, stream, approve or deny (see below) |
| `GET` | `/workspace/{id}/state` | Latest checkpoint: timeline, artifact, pending approvals |
| `GET` / `PUT` | `/workspace/{id}/name` | Workspace display name |
| `POST` | `/workspace/{id}/duplicate` | Copy a workspace, including its run history |
| `DELETE` | `/workspace/{id}` | Delete checkpoints, telemetry, name and memory notes |
| `GET` | `/workspaces` | All workspaces, with status and token totals |
| `GET` | `/logs?page=&page_size=&search=` | Agent telemetry, paginated and searchable |
| `GET` / `PUT` | `/agents`, `/agents/{id}` | Agent registry |
| `GET` / `POST` / `DELETE` | `/mcp/servers[/{name}]` | MCP server config (`POST .../reconnect` too) |
| `GET` | `/mcp/tools` | Tools from all connected MCP servers |
| `POST` | `/deploy/export` | Validate files, then return a ZIP or upload to S3 |

### WebSocket protocol

On connect the server sends `{"type": "REHYDRATE_STATE", ...}` with the saved
timeline and artifact. The client then sends:

```jsonc
{"prompt": "Build a landing page", "file_context": "...", "mode": "creator"}
{"prompt": "Make the hero copy shorter", "mode": "modifier", "rerun_target": "communications"}
{"action": "approve"}   // or {"action": "deny"} while a node is pending
```

The server streams `NODE_UPDATE` messages: `node`, `status`
(`running` | `pending` | `completed` | `error`), `log`, `depth`, and per-node
extras: `execution_plan` (orchestrator), `artifact` and `tool_calls`
(specialists), and `artifact`, `tokens`, `latency_ms` (merger).

## Development

```bash
# backend: unit + WebSocket + MCP tests (no database or Groq key needed)
cd agentsphere/backend && pip install -r requirements-dev.txt && pytest

# backend: also run the Postgres integration suite against a throwaway database
TEST_DATABASE_URL=postgresql://postgres:postgres@localhost:5432/agentsphere_test pytest --cov=core --cov=main

# frontend
cd agentsphere/frontend && npm run typecheck && npm test && npm run build
```

| Metric | Value |
|---|---|
| Backend tests | 113 (106 without Postgres), ~3 s |
| Backend coverage (`core` + `main`) | 90% with the Postgres suite |
| Frontend tests (vitest) | 43, under 1 s |
| `npm audit` | 0 vulnerabilities |
| Workspace route first-load JS | 263 kB (language grammars load on demand) |

The LLM is scripted in tests, so nothing is ever sent to Groq. CI runs both
suites on every push and pull request, with a real Postgres service.

## Project layout

```
agentsphere/
├── backend/
│   ├── main.py               FastAPI app: REST, WebSocket streaming, HITL, export
│   ├── check_groq.py         Groq key and model connectivity check
│   ├── core/
│   │   ├── graph.py          LangGraph StateGraph (orchestrator → router → specialists → merger)
│   │   ├── orchestrator.py   Planning, validation and dependency ordering
│   │   ├── merger.py         Deterministic ### file merger
│   │   ├── common.py         Groq client, model resolution, MCP tool loop
│   │   ├── mcp_client.py     MCP connections (stdio and streamable HTTP)
│   │   ├── registry.py       Runtime agent configuration
│   │   └── agents/           One module per specialist
│   └── tests/                pytest suites (+ a tiny MCP echo server fixture)
└── frontend/
    ├── app/                  Routes: /, /workspace/[id], /workspaces, /agents, /mcp, /logs
    ├── components/           Canvas, output viewer, preview, registry, MCP and logs pages
    ├── hooks/                useAgentSocket (WS + reconnect), useMotion (GSAP reveals)
    ├── lib/                  Artifact parsing, preview helpers, providers, motion tokens
    └── tests/                vitest suites
```

## Troubleshooting

- **`DATABASE_URL is not set`**: copy `.env.example` to `.env` in `agentsphere/backend`.
- **Stuck on "Reconnecting…"**: the backend is down or `NEXT_PUBLIC_WS_URL` is wrong.
  Use `ws://localhost:8000`, without `/ws`.
- **`model ... not available`**: run `python check_groq.py` to see which models
  your key can use. The client substitutes an available model automatically.
- **Warning about the `vector` extension**: harmless. Memory search uses
  Postgres full-text search, so pgvector is not needed.
- **A run waits forever**: a node is pending approval. Approve or deny it in
  the output panel or on the graph node.
