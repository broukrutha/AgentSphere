"""Shared runner used by every specialist.

All specialists go through `run_with_tools`, so any of them can use the MCP
tools assigned to it in the registry. With no tools assigned it behaves like
a plain single completion. It is fully async and keeps no shared mutable
state, so many specialists can safely run in parallel.
"""
import json
import logging
import os

from core.common import (
    MAX_FILE_CONTEXT_CHARS,
    MAX_USER_PROMPT_CHARS,
    AgentResult,
    run_with_tools,
)
from core.registry import current_agent_config
from core.state import WorkspaceState

logger = logging.getLogger(__name__)


def _env_int(name: str, default: int, minimum: int, maximum: int) -> int:
    raw = os.getenv(name)
    if raw is None or not raw.strip():
        return default
    try:
        val = int(raw)
    except ValueError:
        logger.warning("Invalid int for %s=%r; using %s", name, raw, default)
        return default
    return min(max(val, minimum), maximum)


# Hard cap on how much earlier-step output is fed to a later agent.
MAX_PREVIOUS_CHARS = _env_int("MAX_PREVIOUS_OUTPUT_CHARS", 24000, 0, 200_000)
_SKIPPED_PREFIX = "[Skipped"
_TRUNC_MARKER = "\n...[truncated for length]"


def _previous_outputs(state: WorkspaceState) -> str:
    if MAX_PREVIOUS_CHARS <= 0:
        return ""
    names = state.get("specialist_name") or []
    outputs = state.get("specialist_output") or []
    pairs = []
    for idx, output in enumerate(outputs):
        if not output or not isinstance(output, str) or output.startswith(_SKIPPED_PREFIX):
            continue
        name = names[idx] if idx < len(names) else "specialist"
        header = f"--- Output from {str(name).replace('_', ' ')} ---\n"
        pairs.append((header, output))
    if not pairs:
        return ""

    sep_cost = 2 * (len(pairs) - 1)
    header_cost = sum(len(h) for h, _ in pairs)
    available = MAX_PREVIOUS_CHARS - sep_cost - header_cost
    if available <= 0:
        joined = "\n\n".join(h.rstrip() for h, _ in pairs)
        return joined[:MAX_PREVIOUS_CHARS]

    # Distribute unused budget from short outputs to longer ones without any
    # unconditional per-agent floor that could blow past MAX_PREVIOUS_CHARS.
    allocations = [0] * len(pairs)
    remaining_indices = list(range(len(pairs)))
    remaining_budget = available
    while remaining_indices and remaining_budget > 0:
        share = remaining_budget // len(remaining_indices)
        if share == 0:
            for idx in remaining_indices[:remaining_budget]:
                allocations[idx] += 1
            break
        fitted = [i for i in remaining_indices if len(pairs[i][1]) <= share]
        if not fitted:
            for i in remaining_indices:
                allocations[i] = share
            leftover = remaining_budget - share * len(remaining_indices)
            for i in remaining_indices[:leftover]:
                allocations[i] += 1
            break
        for i in fitted:
            allocations[i] = len(pairs[i][1])
            remaining_budget -= len(pairs[i][1])
        remaining_indices = [i for i in remaining_indices if i not in fitted]

    parts = []
    for (header, output), budget in zip(pairs, allocations):
        if len(output) > budget:
            if budget > len(_TRUNC_MARKER):
                output = output[: budget - len(_TRUNC_MARKER)] + _TRUNC_MARKER
            else:
                output = output[:budget]
        parts.append(f"{header}{output}")
    joined = "\n\n".join(parts)
    if len(joined) > MAX_PREVIOUS_CHARS:
        joined = joined[:MAX_PREVIOUS_CHARS]
    return joined


def _cap_text(text: str, limit: int) -> str:
    if len(text) <= limit:
        return text
    if limit > len(_TRUNC_MARKER):
        return text[: limit - len(_TRUNC_MARKER)] + _TRUNC_MARKER
    return text[:limit]


def _build_user_content(state: WorkspaceState) -> str:
    prompt = _cap_text(state.get("user_prompt") or "", MAX_USER_PROMPT_CHARS)
    user_content = f"Task:\n{prompt}"
    raw_file_context = state.get("file_context") or ""
    if raw_file_context:
        safe_context = _cap_text(raw_file_context, MAX_FILE_CONTEXT_CHARS).replace(
            "</file_context>", "<\\/file_context>"
        )
        user_content += (
            "\n\nShared file context:\n"
            "<file_context>\n"
            f"{safe_context}\n"
            "</file_context>"
        )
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
    tools = config.get("tools")
    if tools is None:
        tools = []
    elif isinstance(tools, str):
        try:
            tools = json.loads(tools)
        except json.JSONDecodeError:
            tools = []
    if not isinstance(tools, list):
        tools = []

    raw_temp = config.get("temperature")
    if raw_temp is None:
        temp_val = float(temperature)
    else:
        try:
            temp_val = float(raw_temp)
        except (TypeError, ValueError):
            logger.warning("Invalid temperature %r for '%s'; using %s", raw_temp, agent_key, temperature)
            temp_val = float(temperature)
    temp_val = min(max(temp_val, 0.0), 2.0)

    default_max = min(max(int(max_tokens), 64), 32768)
    resolved_max_tokens = _env_int(f"MAX_TOKENS_{agent_key.upper()}", default_max, 64, 32768)

    return {
        "system_prompt": config.get("system_prompt") or system_prompt,
        "model": config.get("model") or model,
        "temperature": temp_val,
        "max_tokens": resolved_max_tokens,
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
