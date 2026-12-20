from core.agents._base import run_specialist
from core.common import AgentResult, DEFAULT_GEMINI_MODEL
from core.state import WorkspaceState

MODEL_ID = DEFAULT_GEMINI_MODEL
SYSTEM_PROMPT = (
    "You are the Data Analyst specialist in AgentSphere. "
    "Read the user's objective and any shared file context (which may include raw "
    "data, CSV excerpts, or metrics), then produce clear analysis: key figures, "
    "trends, comparisons, and concrete takeaways. Use markdown tables where they "
    "make the numbers easier to scan. "
    "Respond ONLY with the requested deliverable. Do not include greetings, "
    "explanations, formatting pleasantries, or conversational filler of any kind."
)


async def run_data_analyst(state: WorkspaceState) -> AgentResult:
    return await run_specialist(
        state,
        agent_key="data_analyst",
        model=MODEL_ID,
        system_prompt=SYSTEM_PROMPT,
        temperature=0.3,
        max_tokens=3000,
    )