# AgentSphere

**Give a team of AI agents a task, follow their work, and keep the files they produce.**
AgentSphere runs locally with a Next.js interface, a FastAPI backend, PostgreSQL,
and a Groq or Google Gemini key.

[Quick start](#quick-start) · [Try a run](#try-a-run) · [Architecture](#architecture) · [API](#api) · [Development](#development)

[![CI](https://github.com/broukrutha/AgentSphere/actions/workflows/ci.yml/badge.svg)](https://github.com/broukrutha/AgentSphere/actions/workflows/ci.yml)

## Try a run

After [setup](#quick-start), open the workspace and try this prompt.

> Build a one-page portfolio in HTML and CSS for an AI engineering student.
> Include two project cards and ask the reviewer to check keyboard navigation.

You can also pick **Research**, **Design**, **Code** or **Analyze** to fill
the prompt box. Edit the example before choosing **Run**. To find a specialist
or change its settings, open **Agents** and search by name or skill.

1. **Check the plan.** Select any recorded step from the list or the **Run step**
   menu on smaller screens. **Back to live** returns to the latest step.
   **Details** opens activity, the graph, model names and individual outputs.
2. **Review requests.** Hold the approval button or press Enter to allow a
   step. Review all listed tool arguments before you decide. One decision
   covers the whole displayed group. You can deny or stop the run.
3. **Preview the result.** Choose **Open** for a larger view or **Export** for
   a ZIP. **Replay** walks through recorded steps without calling the models.
   To make a change, choose **Next prompt** → **Only Coder** and ask for a
   smaller heading. The merger keeps files the agent leaves untouched.
4. **Compare versions.** Open **History** in the run toolbar and choose the
   original prompt. Expand a changed file to see lines added or removed since
   that result. Use **Show both files** to read the full versions. Large edits
   open in full automatically. If some files are unchanged, **Changes only**
   hides them. Export the saved version or choose **Open a copy** to continue
   in a separate workspace. Comparing and copying make no model calls.

### Resume an unfinished prompt

Each workspace keeps its unsent text and specialist choice in the current
tab's session storage. Open **Workspaces** and look for **Draft** to pick up
where you left off, even before the first run. If you're viewing a result,
choose **Resume draft**. You can also discard the restored text.

The browser clears a submitted draft when the server confirms acceptance.
If the connection drops first, check the workspace for an active or completed
run before sending again. Drafts never run automatically. Uploads and file
paths stay out of draft storage. If a reload could change which files are
sent, review the selection and reattach any missing uploads before running.

### What the agents receive

- Use **Attach files** to add text files. Open the file count to review the
  selection, remove uploads, or uncheck generated files. The browser sends
  checked files with the next prompt. Common secret filenames such as `.env`
  start unchecked. Always review the content yourself.
- The browser counts headers and separators toward its 300,000-character
  limit and asks you to narrow the selection if it is too large. The planner
  uses an excerpt of up to 12,000 characters. Individual model limits still apply.
- File selections and local attachments last for the current page session.
  Unchecking a file does not erase earlier runs, saved outputs or memory notes.
  A copy made from History includes the chosen result, prompt, agent outputs
  and run details. The original checkpoints and uploaded context stay in the
  source workspace.
- A run continues if you close the tab. Reconnect to follow it, use **Stop**
  to keep completed work, or **Try again** to retry a failed step.

### Research and models

The web researcher plans parallel queries, runs grounded searches with Gemini
or Groq Compound, checks for gaps and writes a brief with numbered citations.
Model calls stream over WebSocket. The router retries transient errors, detects
stalled responses and can switch providers when both keys are configured.

## Architecture

```mermaid
flowchart LR
    UI["Next.js 15 UI<br/>React · Tailwind · React Flow"] <-->|"WebSocket /ws/{id}<br/>REST"| API[FastAPI]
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
npm ci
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
| `AWS_S3_BUCKET` | — | Enable the optional S3 upload control. The browser defaults to ZIP download |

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
| `GET` | `/workspace/{id}/results?limit=20` | Completed results, newest first. Pass the returned `next` as `before` for the next page |
| `GET` | `/workspace/{id}/results/{result_id}` | Prompt and artifact for one completed result |
| `POST` | `/workspace/{id}/results/{result_id}/copy` | Open one result in a new independent workspace |
| `GET` / `PUT` | `/workspace/{id}/name` | Workspace display name |
| `POST` | `/workspace/{id}/duplicate` | Copy a workspace, including its run history |
| `DELETE` | `/workspace/{id}` | Delete checkpoints, telemetry, name and memory notes |
| `GET` | `/workspaces` | All workspaces, last used first, with `updated_at`, token totals and `status`: `new` \| `running` \| `in_progress` \| `completed` |
| `GET` | `/logs?page=&page_size=&search=` | Agent telemetry with workspace names, paginated and searchable |
| `GET` / `PUT` | `/agents`, `/agents/{id}` | Agent registry |
| `GET` / `POST` / `DELETE` | `/mcp/servers[/{name}]` | MCP server config (`POST .../reconnect` too) |
| `GET` | `/mcp/tools` | Tools from all connected MCP servers |
| `POST` | `/deploy/export` | Set `delivery` to `download` or `s3`. Older clients that omit it use S3 when configured |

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
{"action": "approve", "approval_id": "..."}   // or "deny" with the same id
{"action": "cancel"}    // stop the run; finished steps are kept
{"action": "retry"}     // run a failed step again; finished steps are kept
```

A prompt may include a `request_id` string of 1–64 characters. The server
echoes it in `PROMPT_ACCEPTED` only to the sending socket when a run starts.
The ID correlates a response with a submission. Reusing it does not prevent a
second run. Concurrent commands for one workspace are processed in order.

Send `explicit_context: true` to use exactly the selected file context on a
refinement. Older clients that omit this flag receive the previous artifact
as extra model context. The merger retains the previous result either way.

Echo the `approval_id` from the paused status or rehydrated state. If another
tab has moved on, the server rejects the stale ID and returns the current
state. A changed write request cannot reuse approval for different arguments.
Completed writes use LangGraph tasks so a later question in the same step
can replay their results. A remote tool can still need its own idempotency
handling if it succeeds just before a process crash.

The server streams (every message carries `ts`; ones replayed to a late tab
also carry `replay: true`):

| Type | Fields | Meaning |
|---|---|---|
| `PROMPT_ACCEPTED` | `request_id` | Confirms acceptance to the submitting socket only. Omitted from replay. |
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

CI runs Ruff, pytest with PostgreSQL, TypeScript, ESLint, Vitest, an npm
audit and a production build. Backend coverage must stay above 90%. Tests use
scripted Groq and Gemini responses.

### Optional browser tests

Build and start the frontend with its default localhost URLs in one terminal.

```bash
cd agentsphere/frontend
npm ci
npm run build
npm start
```

In a second terminal, activate the backend virtual environment and use a fresh
test database. The tests start their own backend on port 8000, so leave that
port free. They cover file selection, refinements, line comparisons, ZIP contents,
workspace isolation, approvals, replay and HTML preview. They also verify draft
recovery across navigation and reloads, file review and acceptance. The mobile
test checks the menu, theme, keyboard search, agent settings and prompt examples.

```bash
cd agentsphere/backend
pip install -r requirements-dev.txt "playwright>=1.53,<2"
python -m playwright install chromium
TEST_DATABASE_URL=postgresql://postgres:postgres@localhost:5432/agentsphere_test pytest -q tests/browser_workspace.py
```

### Changing the UI

[`design-system/agentsphere/MASTER.md`](design-system/agentsphere/MASTER.md) has the
colors, type, responsive layouts and interaction rules. Claude Code also
picks up the [UI/UX Pro Max](https://github.com/nextlevelbuilder/ui-ux-pro-max-skill)
skill from `.claude/skills/ui-ux-pro-max` (MIT licensed; needs Python 3 for its search script).

## Project layout

```
.claude/skills/ui-ux-pro-max/ UI/UX guidance for Claude Code
design-system/agentsphere/    Design tokens, responsive layouts and interaction rules
agentsphere/
├── backend/
│   ├── main.py               FastAPI app: REST, WebSocket streaming, HITL, export
│   ├── check_llm.py          Checks each model key, its models and grounded search
│   ├── core/
│   │   ├── llm/              Groq + Gemini SDK providers, router (retries, stall watchdog, fallback), model tiers
│   │   ├── research.py       Deep research: query plan, parallel grounded search, sources, citations
│   │   ├── events.py         Live stream / activity events bound to the running node
│   │   ├── runs.py           One background run per workspace: fan-out, replay, cancel
│   │   ├── history.py        Saved results, cursor pagination and independent copies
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
    ├── components/           Shared navigation, pages, run/ (prompt, steps, approval, result), agents/, details, dialogs
    ├── hooks/                useAgentSocket (WS + reconnect), useStory (a run as beats), useFollowed (which parallel agent to show), useTicker (one shared clock), useMotion
    ├── lib/                  Session and live run reducers, step history, artifact parsing, theme, API client
    └── tests/                vitest suites
```

## Troubleshooting

- **`DATABASE_URL is not set`**: copy `.env.example` to `.env` in `agentsphere/backend`.
- **Backend offline** can mean the server is down or `NEXT_PUBLIC_WS_URL` is wrong.
  Use `ws://localhost:8000`, without `/ws`. If you serve the frontend from
  another address, add it to `ALLOWED_ORIGINS`: the backend logs
  `Rejected WebSocket from origin ...` when it is missing.
- **Missing model key** messages under the prompt box mean you need to set `GROQ_API_KEY` or `GEMINI_API_KEY` in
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
