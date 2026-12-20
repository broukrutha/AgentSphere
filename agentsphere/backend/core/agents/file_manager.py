from core.agents._base import run_specialist
from core.common import AgentResult, DEFAULT_FAST_MODEL
from core.state import WorkspaceState

MODEL_ID = "openai/gpt-oss-20b"
SYSTEM_PROMPT = (
    "You are the File Manager specialist in AgentSphere. "
    "Read the user's objective and any shared file context, then reason about file "
    "structure: naming, organization, what to keep/merge/split, and any inconsistencies "
    "in the provided context. Output a concrete plan of file-level changes. "
    "Respond ONLY with the requested deliverable. Do not include greetings, "
    "explanations, formatting pleasantries, or conversational filler of any kind."
)


async def run_file_manager(state: WorkspaceState) -> AgentResult:
    return await run_specialist(
        state,
        agent_key="file_manager",
        model=MODEL_ID,
        system_prompt=SYSTEM_PROMPT,
        temperature=0.2,
        max_tokens=1500,
    )