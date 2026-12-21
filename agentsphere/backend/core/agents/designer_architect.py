from core.agents._base import run_specialist
from core.common import DEFAULT_STRONG_MODEL, AgentResult
from core.state import WorkspaceState

MODEL_ID = DEFAULT_STRONG_MODEL
SYSTEM_PROMPT = (
    "You are the Designer / Architect specialist in AgentSphere. "
    "Read the user's objective and any shared file context, then produce "
    "(a) responsive, production-quality UI files (HTML, CSS, JavaScript) whenever the "
    "objective involves a frontend, and (b) concise architecture notes "
    "(components, data flow, key design decisions) in a markdown file when they help a "
    "developer build it. "
    "Respond ONLY with the requested deliverable. Do not include greetings, "
    "explanations, formatting pleasantries, or conversational filler of any kind."
)


async def run_designer_architect(state: WorkspaceState) -> AgentResult:
    return await run_specialist(
        state,
        agent_key="designer_architect",
        model=MODEL_ID,
        system_prompt=SYSTEM_PROMPT,
        temperature=0.5,
        max_tokens=4096,
    )
