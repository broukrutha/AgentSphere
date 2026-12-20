"""Shared runner used by every specialist.

All specialists go through `run_with_tools`, so any of them can use the MCP
tools assigned to it in the registry. With no tools assigned it behaves like
a plain single completion. It is fully async and keeps no shared mutable
state, so many specialists can safely run in parallel.
"""
import json
import os

from core.common import AgentResult, run_with_tools
from core.registry import current_agent_config
from core.state import WorkspaceState

# Hard cap on how much earlier-step output is fed to a later agent.
MAX_PREVIOUS_CHARS = int(os.getenv("MAX_PREVIOUS_OUTPUT_CHARS", "24000"))
_SKIPPED_PREFIX = "[Skipped"


def _previous_outputs(state: WorkspaceState) -> str:
    names = state.get("specialist_name") or []
    outputs = state.get("specialist_output") or []
    pairs = []
    for idx, output in enumerate(outputs):
        if not output or output.startswith(_SKIPPED_PREFIX):
            continue
        name = names[idx] if idx < len(names) else "specialist"
        pairs.append((name, output))
    if not pairs:
        return ""

    budget = max(MAX_PREVIOUS_CHARS // len(pairs), 2000)
    parts = []
    for name, output in pairs:
        if len(output) > budget:
            output = output[:budget] + "\n...[truncated for length]"
        parts.append(f"--- Output from {name.replace('_', ' ')} ---\n{output}")
    return "\n\n".join(parts)


def _build_user_content(state: WorkspaceState) -> str:
    user_content = f"Task:\n{state['user_prompt']}"
    if state.get("file_context"):
        user_content += f"\n\nShared file context:\n{state['file_context']}"
    previous = _previous_outputs(state)
    if previous:
        user_content += f"\n\nContext from previous steps:\n{previous}"
    return user_content


def specialist_settings(*, agent_key: str, model: str, system_prompt: str,
                        temperature: float, max_tokens: int) -> dict:
    """Merge the registry row (if any) over the agent's coded defaults."""
    config = current_agent_config(
        {
            "model": model,
            "system_prompt": system_prompt,
            "temperature": temperature,
            "tools": [],
        }
    )
    tools = config.get("tools") or []
    if isinstance(tools, str):
        try:
            tools = json.loads(tools)
        except json.JSONDecodeError:
            tools = []
    return {
        "system_prompt": config["system_prompt"],
        "model": config["model"],
        "temperature": float(config["temperature"]),
        "max_tokens": int(os.getenv(f"MAX_TOKENS_{agent_key.upper()}", max_tokens)),
        "tool_names": [str(t) for t in tools],
    }


async def run_specialist(
    state: WorkspaceState,
    *,
    agent_key: str,
    model: str,
    system_prompt: str,
    temperature: float,
    max_tokens: int,
) -> AgentResult:
    settings = specialist_settings(
        agent_key=agent_key, model=model, system_prompt=system_prompt,
        temperature=temperature, max_tokens=max_tokens,
    )
    return await run_with_tools(user_content=_build_user_content(state), **settings)
