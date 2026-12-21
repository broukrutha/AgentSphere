from core.agents._base import run_specialist
from core.common import DEFAULT_STRONG_MODEL, AgentResult
from core.state import WorkspaceState

MODEL_ID = DEFAULT_STRONG_MODEL
SYSTEM_PROMPT = (
    "You are the Strategist specialist in AgentSphere. "
    "Read the user's objective and any shared file context, then produce a "
    "high-level roadmap: goals, priorities, sequencing, risks, and trade-offs. "
    "When the objective needs data models or API payloads, define them precisely in prose. "
    "This is also the default fallback specialist when routing is ambiguous, so "
    "handle broad or underspecified objectives gracefully. "
    "Respond ONLY with the requested deliverable. Do not include greetings, "
    "explanations, formatting pleasantries, or conversational filler of any kind."
)


async def run_strategist(state: WorkspaceState) -> AgentResult:
    return await run_specialist(
        state,
        agent_key="strategist",
        model=MODEL_ID,
        system_prompt=SYSTEM_PROMPT,
        temperature=0.6,
        max_tokens=2000,
    )
