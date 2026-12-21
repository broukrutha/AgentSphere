"""Live run management for workspace WebSockets.

One ``RunChannel`` per workspace holds:

* the set of connected sockets (every tab / reconnect sees the same live
  events: a browser that reconnects mid-run keeps receiving updates),
* the single background task executing the graph for that workspace (one
  run at a time; a second prompt is refused rather than corrupting the
  checkpoint thread),
* a start lock so "check state, then start" is atomic across sockets.

The graph runs in its own asyncio task, so the socket loop keeps reading
messages while it executes. That is what makes ``cancel`` possible and lets
disconnects be noticed immediately. A run is *not* cancelled when its socket
disconnects; it finishes in the background and its result is persisted by
the checkpointer.

Limitation: channels live in process memory. Run the backend with a single
worker process (the default), or put sticky sessions in front of several.
"""

from __future__ import annotations

import asyncio
import time
from typing import Any, AsyncIterator, Optional

import psycopg
from fastapi import WebSocket

from core import config
from core.agents import AGENT_REGISTRY
from core.graph import SKIPPED_BY_REVIEWER
from core.logs import get_logger
from core.run_events import approval_log, pending_approvals, run_config, title
from core.security import public_error

log = get_logger("runs")


class Subscriber:
    """A connected socket. Sends are serialised per socket because the run
    task and the socket loop may both send at the same time."""

    def __init__(self, websocket: WebSocket) -> None:
        self.websocket = websocket
        self._lock = asyncio.Lock()
        self.alive = True

    async def send(self, payload: dict) -> bool:
        if not self.alive:
            return False
        try:
            async with self._lock:
                await self.websocket.send_json(payload)
            return True
        except Exception:
            self.alive = False
            return False


class RunChannel:
    def __init__(self, workspace_id: str) -> None:
        self.workspace_id = workspace_id
        self.subscribers: set[Subscriber] = set()
        self.task: Optional[asyncio.Task] = None
        self.start_lock = asyncio.Lock()
        self.current_node = "orchestrator"
        self.depth = 1
        self.run_start = time.perf_counter()

    @property
    def busy(self) -> bool:
        return self.task is not None and not self.task.done()

    @property
    def config(self) -> dict:
        return run_config(self.workspace_id, config.graph_recursion_limit())

    async def broadcast(self, payload: dict) -> None:
        for sub in list(self.subscribers):
            if not await sub.send(payload):
                self.subscribers.discard(sub)

    async def notice(self, message: str, level: str = "info", only: Optional[Subscriber] = None) -> None:
        payload = {"type": "NOTICE", "level": level, "message": message}
        if only is not None:
            await only.send(payload)
        else:
            await self.broadcast(payload)

    def reset_progress(self) -> None:
        self.current_node = "orchestrator"
        self.depth = 1
        self.run_start = time.perf_counter()

    # ------------------------------------------------------------------
    # Graph event -> WebSocket protocol
    # ------------------------------------------------------------------
    async def handle_update(self, graph, event: dict) -> None:
        metadata = event.get("__metadata__") or {}
        if metadata.get("cached"):
            # Results replayed from the checkpoint while resuming; they were
            # already reported when they first ran.
            return
        for node_name, node_state in event.items():
            # "__interrupt__" / "__metadata__" are not nodes, and durable
            # @task steps ("llm_call", "mcp_tool_call") are internal.
            if node_name.startswith("__"):
                continue
            if node_name not in AGENT_REGISTRY and node_name not in ("orchestrator", "router", "merger"):
                continue
            node_state = node_state if isinstance(node_state, dict) else {}
            self.current_node = node_name

            if node_name == "orchestrator":
                queue = node_state.get("execution_queue", [])
                await self.broadcast(
                    {
                        "type": "NODE_UPDATE",
                        "node": "orchestrator",
                        "status": "completed",
                        "log": f"Orchestrator Agent: Planned sequence {queue}.",
                        "reasoning": node_state.get("orchestrator_reasoning", ""),
                        "execution_queue": queue,
                        "execution_plan": node_state.get("execution_plan", queue),
                    }
                )

            elif node_name == "router":
                next_agent = node_state.get("next_agent")
                if next_agent == "merger":
                    await self.broadcast(
                        {
                            "type": "NODE_UPDATE",
                            "node": "merger",
                            "status": "running",
                            "log": "Merger Agent: Formatting final artifact...",
                            "depth": self.depth,
                        }
                    )
                elif next_agent:
                    batch = next_agent if isinstance(next_agent, list) else [next_agent]
                    suffix = "Working in parallel..." if len(batch) > 1 else "Working..."
                    for agent in batch:
                        await self.broadcast(
                            {
                                "type": "NODE_UPDATE",
                                "node": agent,
                                "status": "running",
                                "log": f"{title(agent)} Agent: {suffix}",
                                "depth": self.depth,
                            }
                        )
                    self.depth += 1

            elif node_name in AGENT_REGISTRY:
                artifact = (node_state.get("specialist_output") or [""])[-1]
                denied = artifact == SKIPPED_BY_REVIEWER
                await self.broadcast(
                    {
                        "type": "NODE_UPDATE",
                        "node": node_name,
                        "status": "error" if denied else "completed",
                        "log": (
                            f"{title(node_name)} Agent: Denied by reviewer, skipped."
                            if denied
                            else f"{title(node_name)} Agent: Done. Returning to router."
                        ),
                        "artifact": artifact,
                        "tool_calls": node_state.get("tool_calls", []),
                    }
                )

            elif node_name == "merger":
                # The update only holds the merger's own writes; read the
                # accumulated totals from the checkpoint so the UI shows the
                # whole run's tokens instead of the merger's zero.
                snapshot = await graph.aget_state(self.config)
                values = (snapshot.values if snapshot else None) or {}
                await self.broadcast(
                    {
                        "type": "NODE_UPDATE",
                        "node": "merger",
                        "status": "completed",
                        "log": "Workflow complete.",
                        "artifact": node_state.get("final_artifact", ""),
                        "specialist_output": values.get("specialist_output", []),
                        "specialist_name": values.get("specialist_name", []),
                        "tokens": values.get("total_tokens", 0),
                        "latency_ms": int((time.perf_counter() - self.run_start) * 1000),
                        "compute_ms": values.get("total_latency", 0),
                    }
                )

    async def announce_approvals(self, approvals: list[dict], only: Optional[Subscriber] = None) -> None:
        send = only.send if only is not None else self.broadcast
        for approval in approvals:
            await send(
                {
                    "type": "NODE_UPDATE",
                    "node": approval["node"],
                    "status": "pending",
                    "owner": "Reviewer",
                    "log": approval_log(approval),
                }
            )
        await send({"type": "APPROVAL_REQUIRED", "approvals": approvals})

    # ------------------------------------------------------------------
    # Execution
    # ------------------------------------------------------------------
    async def _stream_new_run(self, graph, inputs: dict) -> AsyncIterator[dict]:
        cfg = self.config
        try:
            async for event in graph.astream(inputs, config=cfg, stream_mode="updates"):
                yield event
        except psycopg.OperationalError:
            log.warning("Workspace %s: stale DB connection mid-run, retrying once.", self.workspace_id)
            # If the first attempt already saved this run's progress, resume
            # from the checkpoint instead of restarting the run.
            snap = await graph.aget_state(cfg)
            already_applied = bool(
                snap and snap.next and (snap.values or {}).get("user_prompt") == inputs["user_prompt"]
            )
            async for event in graph.astream(
                None if already_applied else inputs, config=cfg, stream_mode="updates"
            ):
                yield event

    async def execute(self, graph, run_input: Any, *, new_run: bool) -> None:
        status, error = "completed", None
        try:
            stream = (
                self._stream_new_run(graph, run_input)
                if new_run
                else graph.astream(run_input, config=self.config, stream_mode="updates")
            )
            async for event in stream:
                await self.handle_update(graph, event)
            snapshot = await graph.aget_state(self.config)
            approvals = pending_approvals(snapshot)
            if approvals:
                status = "awaiting_approval"
                await self.announce_approvals(approvals)
        except asyncio.CancelledError:
            status = "cancelled"
            await self.broadcast(
                {
                    "type": "NODE_UPDATE",
                    "node": self.current_node,
                    "status": "error",
                    "log": "Run cancelled.",
                }
            )
            raise
        except Exception as exc:
            status = "failed"
            error = public_error(exc, context="Workflow run")
            await self.broadcast(
                {
                    "type": "NODE_UPDATE",
                    "node": getattr(exc, "node_name", None) or self.current_node or "orchestrator",
                    "status": "error",
                    "log": f"Execution failed: {error}",
                }
            )
        finally:
            await self.broadcast({"type": "RUN_FINISHED", "status": status, "error": error})

    def start(self, coro) -> asyncio.Task:
        self.task = asyncio.create_task(coro, name=f"agentsphere-run-{self.workspace_id}")
        return self.task


class RunHub:
    def __init__(self) -> None:
        self._channels: dict[str, RunChannel] = {}

    def channel(self, workspace_id: str) -> RunChannel:
        channel = self._channels.get(workspace_id)
        if channel is None:
            channel = self._channels[workspace_id] = RunChannel(workspace_id)
        return channel

    def release(self, channel: RunChannel) -> None:
        """Forget idle channels so memory does not grow with every workspace."""
        if not channel.subscribers and not channel.busy:
            if self._channels.get(channel.workspace_id) is channel:
                del self._channels[channel.workspace_id]

    def watch(self, channel: RunChannel) -> None:
        if channel.task is not None:
            channel.task.add_done_callback(lambda _t: self.release(channel))

    async def shutdown(self) -> None:
        tasks = [c.task for c in self._channels.values() if c.busy]
        for task in tasks:
            task.cancel()
        if tasks:
            await asyncio.gather(*tasks, return_exceptions=True)
        self._channels.clear()

    def __len__(self) -> int:
        return len(self._channels)


hub = RunHub()
