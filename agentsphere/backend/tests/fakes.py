"""Test doubles: a scripted LLM client and a minimal async Postgres pool.

Nothing here touches the network.
"""

from __future__ import annotations

import inspect
import json
import re
from contextlib import asynccontextmanager
from types import SimpleNamespace
from typing import Any, Callable

PLANNER_MARKER = "You are the Orchestrator"
_AGENT_RE = re.compile(r"You are the ([A-Za-z /]+?) specialist")
_AGENT_KEYS = {
    "Coder": "coder",
    "Web Researcher": "web_researcher",
    "Data Analyst": "data_analyst",
    "Communications": "communications",
    "Designer / Architect": "designer_architect",
    "File Manager": "file_manager",
    "Strategist": "strategist",
    "QA / Reviewer": "qa_reviewer",
}


def agent_of(request: dict) -> str:
    system = request["messages"][0]["content"]
    if system.startswith(PLANNER_MARKER):
        return "orchestrator"
    match = _AGENT_RE.search(system)
    return _AGENT_KEYS.get(match.group(1), "unknown") if match else "unknown"


def completion(
    content: str = "",
    tool_calls: list[tuple[str, str, dict]] | None = None,
    tokens: int = 10,
    finish_reason: str = "stop",
) -> SimpleNamespace:
    calls = [
        SimpleNamespace(id=cid, function=SimpleNamespace(name=name, arguments=json.dumps(args)))
        for cid, name, args in (tool_calls or [])
    ]
    message = SimpleNamespace(content=content, tool_calls=calls or None)
    return SimpleNamespace(
        choices=[SimpleNamespace(message=message, finish_reason=finish_reason)],
        usage=SimpleNamespace(total_tokens=tokens),
    )


def default_output(agent: str) -> str:
    if agent in ("coder", "designer_architect"):
        return f"### {agent}/main.py\n```python\nprint('{agent}')\n```"
    return f"# {agent} notes\n\nFindings from {agent}."


class FakeLLM:
    """Async stand-in for the OpenAI-compatible client.

    ``plan`` is what the orchestrator returns; ``script`` maps an agent key to
    a callable(request, n) -> completion (n = how many calls that agent made).
    """

    def __init__(
        self, plan: dict | None = None, script: dict[str, Callable[[dict, int], Any]] | None = None
    ) -> None:
        self.plan = plan or {"execution_queue": ["strategist"], "agent_tasks": {}, "reasoning": "test"}
        self.script = script or {}
        self.calls: list[dict] = []
        self.calls_by_agent: dict[str, int] = {}
        self.chat = SimpleNamespace(completions=SimpleNamespace(create=self._create))

    async def _create(self, **request):
        self.calls.append(request)
        agent = agent_of(request)
        n = self.calls_by_agent.get(agent, 0)
        self.calls_by_agent[agent] = n + 1
        if agent in self.script:
            result = self.script[agent](request, n)
            if inspect.isawaitable(result):
                result = await result
            if isinstance(result, BaseException):
                raise result
            return result
        if agent == "orchestrator":
            return completion(json.dumps(self.plan), tokens=50)
        return completion(default_output(agent), tokens=20)


# ---------------------------------------------------------------------------
# Fake async pool (psycopg-like) for HTTP endpoint tests
# ---------------------------------------------------------------------------
class FakeCursor:
    def __init__(self, rows: list[dict]) -> None:
        self._rows = rows

    async def fetchone(self):
        return self._rows[0] if self._rows else None

    async def fetchall(self):
        return list(self._rows)


class FakeConnection:
    def __init__(self, pool: FakePool) -> None:
        self.pool = pool

    async def execute(self, query, params=None):
        text = query if isinstance(query, str) else repr(query)
        self.pool.queries.append((text, params))
        return FakeCursor(self.pool.respond(text, params))

    @asynccontextmanager
    async def transaction(self):
        yield self


class FakePool:
    def __init__(self, responder: Callable[[str, Any], list[dict]] | None = None) -> None:
        self.queries: list[tuple[str, Any]] = []
        self.responder = responder or (lambda q, p: [])

    def respond(self, query, params):
        return self.responder(query, params)

    @asynccontextmanager
    async def connection(self, timeout=None):  # noqa: ASYNC109 - mirrors psycopg_pool
        yield FakeConnection(self)
