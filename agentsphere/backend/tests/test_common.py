import httpx
import openai
import psycopg
import pytest

from core import common
from core.common import AgentExecutionError, run_with_tools, tool_call_fingerprint
from core.mcp_client import McpTool, get_mcp
from tests.fakes import completion

_REQ = httpx.Request("POST", "https://api.groq.example/v1/chat/completions")


def _status_error(cls, status, body="provider said: secret-body"):
    return cls(body, response=httpx.Response(status, request=_REQ), body=None)


@pytest.mark.parametrize(
    ("exc", "transient", "needle"),
    [
        (_status_error(openai.AuthenticationError, 401), False, "GROQ_API_KEY"),
        (_status_error(openai.RateLimitError, 429), True, "rate limit"),
        (_status_error(openai.InternalServerError, 503), True, "server error"),
        (_status_error(openai.NotFoundError, 404), False, "not found"),
        (_status_error(openai.BadRequestError, 400, "context length exceeded"), False, "context window"),
        (openai.APIConnectionError(request=_REQ), True, "reach"),
        (psycopg.OperationalError("server at 10.0.0.7 closed"), True, "database"),
        (ValueError("SELECT * FROM secrets"), False, "ValueError"),
    ],
)
def test_errors_are_classified_and_sanitised(exc, transient, needle):
    err = AgentExecutionError.from_exception(exc, "coder")
    assert err.transient is transient
    assert err.node_name == "coder"
    assert needle.lower() in str(err).lower()
    for leaked in ("secret-body", "10.0.0.7", "SELECT"):
        assert leaked not in str(err)
    assert err.detail  # raw text kept for logs and internal decisions


def test_fingerprint_is_stable_and_specific():
    a = tool_call_fingerprint("files__write", {"path": "a", "mode": "w"})
    b = tool_call_fingerprint("files__write", {"mode": "w", "path": "a"})
    assert a == b
    assert a != tool_call_fingerprint("files__write", {"path": "b", "mode": "w"})
    assert a != tool_call_fingerprint("files__delete", {"path": "a", "mode": "w"})


def _register(read_only=True):
    get_mcp()._tools["docs__search"] = McpTool(
        qualified_name="docs__search",
        server="docs",
        name="search",
        description="Search",
        input_schema={"type": "object"},
        read_only=read_only,
    )


async def _run(tools):
    return await run_with_tools(
        system_prompt="You are the Coder specialist in AgentSphere.",
        user_content="do it",
        model="groq:openai/gpt-oss-20b",
        temperature=0.7,
        max_tokens=100,
        tool_names=tools,
        agent_name="coder",
    )


async def test_untrusted_note_only_when_tools_are_available(fake_llm):
    await _run([])
    assert common.UNTRUSTED_TOOL_NOTE not in fake_llm.calls[-1]["messages"][0]["content"]
    _register()
    await _run(["docs__search"])
    request = fake_llm.calls[-1]
    assert common.UNTRUSTED_TOOL_NOTE in request["messages"][0]["content"]
    assert request["temperature"] <= common.TOOL_TEMPERATURE_CAP


async def test_read_only_tools_run_without_approval_outside_a_graph(fake_llm, monkeypatch):
    _register(read_only=True)
    seen = []

    async def fake_call(name, args):
        seen.append(args)
        return "result text"

    monkeypatch.setattr(get_mcp(), "call", fake_call)
    fake_llm.script["coder"] = lambda req, n: (
        completion(tool_calls=[("c1", "docs__search", {"q": "x"})]) if n == 0 else completion("final")
    )
    result = await _run(["docs__search"])
    assert seen == [{"q": "x"}]
    assert result.artifact == "final"
    assert result.tool_calls[0]["status"] == "ok"
    # The tool result is fed back to the model as a tool message.
    assert fake_llm.calls[-1]["messages"][-1]["role"] == "tool"


async def test_oversized_tool_arguments_are_refused(fake_llm, monkeypatch):
    _register()
    seen = []

    async def fake_call(name, args):
        seen.append(args)
        return "x"

    monkeypatch.setattr(get_mcp(), "call", fake_call)
    huge = {"q": "x" * (common.MAX_TOOL_ARGS_CHARS + 10)}
    fake_llm.script["coder"] = lambda req, n: (
        completion(tool_calls=[("c1", "docs__search", huge)]) if n == 0 else completion("final")
    )
    result = await _run(["docs__search"])
    assert seen == []
    assert result.tool_calls[0]["status"] == "error"


async def test_tool_param_rejection_falls_back_to_plain_answer(fake_llm):
    _register()

    def provider(req, n):
        if "tools" in req:
            return AgentExecutionError("public text", detail="this model does not support tool use")
        return completion("plain answer")

    fake_llm.script["coder"] = provider
    result = await _run(["docs__search"])
    assert result.artifact == "plain answer"
    assert result.tool_calls[0]["status"] == "tools_unsupported"
