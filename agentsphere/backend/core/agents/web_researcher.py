from core.agents._base import _build_user_content, specialist_settings
from core.common import AgentResult, DEFAULT_GEMINI_MODEL
from core.research import deep_research
from core.state import WorkspaceState

# Gemini answers the synthesis; searches use Gemini + Google Search grounding (or Groq Compound fallback).
MODEL_ID = DEFAULT_GEMINI_MODEL
SYSTEM_PROMPT = (
    "You are the Web Researcher specialist in AgentSphere. "
    "Turn live web findings into a well-organized research brief: the direct answer "
    "first, then key facts and figures, relevant context, how sources disagree, and "
    "open questions worth flagging. Prefer recent, primary sources and say when "
    "something could not be verified. "
    "Respond ONLY with the requested deliverable. Do not include greetings, "
    "explanations, formatting pleasantries, or conversational filler of any kind."
)


async def run_web_researcher(state: WorkspaceState) -> AgentResult:
    settings = specialist_settings(
        agent_key="web_researcher", model=MODEL_ID, system_prompt=SYSTEM_PROMPT,
        temperature=0.3, max_tokens=3000,
    )
    return await deep_research(
        objective=state.get("user_prompt", ""),
        context=_build_user_content(state),
        **settings,
    )
