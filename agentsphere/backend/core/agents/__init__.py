from core.agents.web_researcher import run_web_researcher
from core.agents.coder import run_coder_agent
from core.agents.data_analyst import run_data_analyst
from core.agents.communications import run_communications
from core.agents.designer_architect import run_designer_architect
from core.agents.file_manager import run_file_manager
from core.agents.strategist import run_strategist
from core.agents.qa_reviewer import run_qa_reviewer
from core.agents.memory_archivist import run_memory_archivist
from core.agents.coder import MODEL_ID as CODER_MODEL_ID, SYSTEM_PROMPT as CODER_SYSTEM_PROMPT
from core.agents.data_analyst import MODEL_ID as DATA_ANALYST_MODEL_ID, SYSTEM_PROMPT as DATA_ANALYST_SYSTEM_PROMPT
from core.agents.communications import MODEL_ID as COMMUNICATIONS_MODEL_ID, SYSTEM_PROMPT as COMMUNICATIONS_SYSTEM_PROMPT
from core.agents.designer_architect import MODEL_ID as DESIGNER_MODEL_ID, SYSTEM_PROMPT as DESIGNER_SYSTEM_PROMPT
from core.agents.file_manager import MODEL_ID as FILE_MANAGER_MODEL_ID, SYSTEM_PROMPT as FILE_MANAGER_SYSTEM_PROMPT
from core.agents.strategist import MODEL_ID as STRATEGIST_MODEL_ID, SYSTEM_PROMPT as STRATEGIST_SYSTEM_PROMPT
from core.agents.qa_reviewer import MODEL_ID as QA_REVIEWER_MODEL_ID, SYSTEM_PROMPT as QA_REVIEWER_SYSTEM_PROMPT
from core.agents.web_researcher import MODEL_ID as WEB_RESEARCHER_MODEL_ID, SYSTEM_PROMPT as WEB_RESEARCHER_SYSTEM_PROMPT
from core.common import DEFAULT_FAST_MODEL

# --- Boundaries --------------------------------------------------------------
# The merger turns every specialist output into `### filename` + fenced block.
# Code-producing agents must therefore label each file themselves.
_FILE_RULE = (
    "Emit every file as a heading line `### path/filename.ext` immediately followed by a "
    "fenced code block with a language tag containing the COMPLETE file content "
    "(never partial snippets or placeholders). When existing files are provided in the "
    "shared context and you are asked to change one, reuse its exact filename and return "
    "the full updated file."
)

_LEGACY_NON_CODING = (
    "\n\nCRITICAL: You are an analyst/planner, NOT a software engineer. "
    "DO NOT write any code blocks, scripts, or implementations. Output ONLY prose, facts, and strategies."
)
_LEGACY_CODING = (
    "\n\nCRITICAL: You are a pure software engineer. DO NOT write planning documents, "
    "research briefs, or conversational filler. Output ONLY code files."
)

NON_CODING_BOUNDARY = (
    _LEGACY_NON_CODING
    + " Write plain markdown (headings, lists, tables). Do not add file headings or "
    "fenced blocks; your output is saved as a markdown document automatically."
)
REVIEW_BOUNDARY = (
    "\n\nCRITICAL: You are a code reviewer and QA specialist, NOT a project scaffolder. "
    "Write plain markdown (headings, lists, tables). Concise inline code snippets or short "
    "patch examples are allowed when giving concrete fixes, but do not emit standalone "
    "source-file headings (`### path/file.ext`) or full-file rewrites."
)
COMMUNICATIONS_BOUNDARY = (
    "\n\nCRITICAL: You are a communications and documentation writer, NOT a software engineer. "
    "Write clear markdown prose (headings, lists, tables). Short usage examples or CLI commands "
    "are allowed when drafting docs or READMEs, but do not emit standalone source-file headings "
    "(`### path/file.ext`) or full implementations."
)
CODING_BOUNDARY = (
    "\n\nCRITICAL: You are a pure software engineer. DO NOT write planning documents, "
    "research briefs, or conversational filler. Output ONLY code files. " + _FILE_RULE
)
DESIGNER_BOUNDARY = (
    "\n\nCRITICAL: You are a UI designer and system architect who delivers files. "
    "Output ONLY files: responsive HTML/CSS/JS for UI work and a markdown file for "
    "architecture notes. No conversational filler. " + _FILE_RULE
)

_ALL_BOUNDARIES = [
    NON_CODING_BOUNDARY,
    REVIEW_BOUNDARY,
    COMMUNICATIONS_BOUNDARY,
    CODING_BOUNDARY,
    DESIGNER_BOUNDARY,
    _LEGACY_NON_CODING,
    _LEGACY_CODING,
]


def boundary_for(agent_name: str) -> str:
    if agent_name == "coder":
        return CODING_BOUNDARY
    if agent_name == "designer_architect":
        return DESIGNER_BOUNDARY
    if agent_name == "qa_reviewer":
        return REVIEW_BOUNDARY
    if agent_name == "communications":
        return COMMUNICATIONS_BOUNDARY
    return NON_CODING_BOUNDARY


def apply_boundary(agent_name: str, prompt: str) -> str:
    """Strip any known (current or legacy) boundary from the end of the prompt,
    then append the right one. Safe for old database rows that still hold the
    previous boundary text."""
    text = (prompt or "").rstrip()
    changed = True
    while changed:
        changed = False
        for boundary in _ALL_BOUNDARIES:
            tail = boundary.strip()
            if text.endswith(tail):
                text = text[: -len(tail)].rstrip()
                changed = True
    return text + boundary_for(agent_name)


# Maps the orchestrator's `selected_agent` value (and the graph node name)
# to the async run function for that specialist.
AGENT_REGISTRY = {
    "web_researcher": run_web_researcher,
    "coder": run_coder_agent,
    "data_analyst": run_data_analyst,
    "communications": run_communications,
    "designer_architect": run_designer_architect,
    "file_manager": run_file_manager,
    "strategist": run_strategist,
    "qa_reviewer": run_qa_reviewer,
    "memory_archivist": run_memory_archivist,
}

_MEMORY_PROMPT = (
    "You retrieve relevant historical context for this workspace from "
    "workspace history (Postgres full-text search). No language model is called."
)
MEMORY_SYSTEM_PROMPT = _MEMORY_PROMPT

AGENT_DEFAULTS = {
    "web_researcher": {"system_prompt": apply_boundary("web_researcher", WEB_RESEARCHER_SYSTEM_PROMPT), "model": WEB_RESEARCHER_MODEL_ID, "temperature": 0.3, "tools": []},
    "coder": {"system_prompt": apply_boundary("coder", CODER_SYSTEM_PROMPT), "model": CODER_MODEL_ID, "temperature": 0.1, "tools": []},
    "data_analyst": {"system_prompt": apply_boundary("data_analyst", DATA_ANALYST_SYSTEM_PROMPT), "model": DATA_ANALYST_MODEL_ID, "temperature": 0.3, "tools": []},
    "communications": {"system_prompt": apply_boundary("communications", COMMUNICATIONS_SYSTEM_PROMPT), "model": COMMUNICATIONS_MODEL_ID, "temperature": 0.6, "tools": []},
    "designer_architect": {"system_prompt": apply_boundary("designer_architect", DESIGNER_SYSTEM_PROMPT), "model": DESIGNER_MODEL_ID, "temperature": 0.5, "tools": []},
    "file_manager": {"system_prompt": apply_boundary("file_manager", FILE_MANAGER_SYSTEM_PROMPT), "model": FILE_MANAGER_MODEL_ID, "temperature": 0.2, "tools": []},
    "strategist": {"system_prompt": apply_boundary("strategist", STRATEGIST_SYSTEM_PROMPT), "model": STRATEGIST_MODEL_ID, "temperature": 0.6, "tools": []},
    "qa_reviewer": {"system_prompt": apply_boundary("qa_reviewer", QA_REVIEWER_SYSTEM_PROMPT), "model": QA_REVIEWER_MODEL_ID, "temperature": 0.1, "tools": []},
    "memory_archivist": {"system_prompt": MEMORY_SYSTEM_PROMPT, "model": DEFAULT_FAST_MODEL, "temperature": 0.2, "tools": []},
}