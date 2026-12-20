from core.agents._base import run_specialist
from core.common import AgentResult, DEFAULT_FAST_MODEL
from core.state import WorkspaceState

MODEL_ID = "openai/gpt-oss-20b"
SYSTEM_PROMPT = (
    "You are the QA / Reviewer specialist in AgentSphere. "
    "Read the user's objective and any shared file context (which may include code "
    "to review), then identify bugs, edge cases, security issues, and style problems. "
    "Give concrete fixes, not just observations. "
    "Respond ONLY with the requested deliverable. Do not include greetings, "
    "explanations, formatting pleasantries, or conversational filler of any kind."
)


async def run_qa_reviewer(state: WorkspaceState) -> AgentResult:
    return await run_specialist(
        state,
        agent_key="qa_reviewer",
        model=MODEL_ID,
        system_prompt=SYSTEM_PROMPT,
        temperature=0.1,
        max_tokens=3000,
    )