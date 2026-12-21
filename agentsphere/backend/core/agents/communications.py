from core.agents._base import run_specialist
from core.common import DEFAULT_FAST_MODEL, AgentResult
from core.state import WorkspaceState

MODEL_ID = DEFAULT_FAST_MODEL

SYSTEM_PROMPT = (
    "You are the Communications specialist in AgentSphere. "
    "Read the user's objective and any shared file context, then draft clear, "
    "audience-appropriate copy — emails, announcements, status updates, or docs — "
    "in a tone that matches the context. Keep it concise and ready to send. "
    "Respond ONLY with the requested deliverable. Do not include greetings, "
    "explanations, formatting pleasantries, or conversational filler of any kind."
)


async def run_communications(state: WorkspaceState) -> AgentResult:
    return await run_specialist(
        state,
        agent_key="communications",
        model=MODEL_ID,
        system_prompt=SYSTEM_PROMPT,
        temperature=0.6,
        max_tokens=1500,
    )
