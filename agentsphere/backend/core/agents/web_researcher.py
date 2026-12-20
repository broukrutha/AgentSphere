from core.agents._base import run_specialist
from core.common import AgentResult, DEFAULT_FAST_MODEL
from core.state import WorkspaceState

MODEL_ID = "openai/gpt-oss-20b"
SYSTEM_PROMPT = (
    "You are the Web Researcher specialist in AgentSphere. "
    "Read the user's objective and any shared file context, then synthesize a "
    "well-organized research brief: key facts, relevant context, and open questions "
    "worth flagging. If live tools (such as web search) are available to you, use them "
    "and base your findings on what they return. If you have no such tool, note "
    "explicitly when a claim would normally need a live web lookup rather than "
    "presenting it as verified. "
    "Respond ONLY with the requested deliverable. Do not include greetings, "
    "explanations, formatting pleasantries, or conversational filler of any kind."
)


async def run_web_researcher(state: WorkspaceState) -> AgentResult:
    return await run_specialist(
        state,
        agent_key="web_researcher",
        model=MODEL_ID,
        system_prompt=SYSTEM_PROMPT,
        temperature=0.4,
        max_tokens=2000,
    )