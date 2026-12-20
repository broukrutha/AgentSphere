# AgentSphere — Phase 1 Single-Agent MVP

An explainable AI workspace dashboard: a FastAPI backend that runs a single
LLM agent (via Hugging Face's free Serverless Inference API) and streams its
execution over WebSockets to a Next.js dashboard with a live node graph,
system-events terminal, and markdown/code output viewer.

```
agentsphere/
├── backend/          FastAPI app (Python 3.11+)
│   ├── core/
│   │   └── agent.py  LLM call wrapper (Meta-Llama-3-8B-Instruct via HF)
│   ├── main.py        Health check + workspace state and WebSocket endpoints
│   ├── requirements.txt
│   └── .env.example
└── frontend/         Next.js 15 (App Router) + Tailwind + React Flow
    ├── app/
    ├── components/
    ├── hooks/useAgentSocket.ts   WebSocket lifecycle hook
    └── lib/types.ts
```

## 1. Backend setup

```bash
cd backend
python3 -m venv .venv && source .venv/bin/activate
pip install -r requirements.txt
cp .env.example .env
# edit .env and add a free Hugging Face token (https://huggingface.co/settings/tokens)
uvicorn main:app --reload --port 8000
```

The health check is at `http://localhost:8000/`, and the agent socket is at
`ws://localhost:8000/ws/{workspace_id}`.

Agent configurations are persisted in the `agent_registry` PostgreSQL table.
Use `GET /agents` to list enabled specialists and `PUT /agents/{id}` to update
their system prompt, model, temperature, or assigned tools. Changes apply to
the next graph node execution without restarting the backend.

## 2. Frontend setup

```bash
cd frontend
npm install
cp .env.local.example .env.local   # defaults to ws://localhost:8000/ws
npm run dev
```

Open `http://localhost:3000`. Workspace sessions are also addressable directly
at `http://localhost:3000/workspace/{workspace_id}`; the route loads the latest
checkpoint from `GET /workspace/{workspace_id}/state` before opening its live
WebSocket connection. Type an objective in the bottom input bar and
hit "Run Workflow" (or Enter) — the graph node pulses sky-blue while the
agent runs, the terminal streams status logs, and the finished artifact
renders (with syntax-highlighted code blocks) in the right-hand panel.

The Agent Registry dashboard is available at `http://localhost:3000/agents`.

### Deployment / Code Export

When a workflow finishes, use **Deploy / Export** in the output panel to
review individual files from the merger's `### filename` / fenced-code
artifact, select a destination, and export only the checked files. The
`POST /deploy/export` endpoint validates paths, limits package size, and
returns a browser-downloadable ZIP by default. To upload instead, configure
standard boto3 AWS credentials plus `AWS_S3_BUCKET`; optionally set
`AWS_S3_PREFIX` (default: `agentsphere/exports`). S3 failures are returned as
explicit HTTP errors rather than silently falling back.

## Notes

- The WebSocket protocol is one prompt in, one artifact out per message —
  send another prompt on the same socket to run the agent again.
- `useAgentSocket` auto-reconnects (up to 5 attempts) if the connection
  drops, and reflects `connecting` / `connected` / `disconnected` state in
  the top-nav status badge.
- The Human-in-the-Loop banner in the output panel is a UI mock: "Approve"
  and "Reject" just dismiss the banner in this MVP.
- Colors and status semantics (sky blue = running, emerald = stable,
  amber = pending, crimson = error) are defined once as Tailwind tokens in
  `tailwind.config.ts`, so the palette stays consistent across the graph
  nodes, terminal, and badges.
