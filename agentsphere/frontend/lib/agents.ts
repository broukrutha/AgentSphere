// Names and one-line roles for every graph node, so the canvas, tabs, run
// bar, registry and command palette all describe an agent the same way.

interface AgentInfo {
  label: string;
  role: string;
  /** What the giant word says while this agent works. */
  word: string;
  /** One line more for the agents page. */
  more: string;
  /** Something to try it with. */
  prompt: string;
}

const AGENTS: Record<string, AgentInfo> = {
  orchestrator: {
    label: "Orchestrator",
    role: "Plans the run",
    word: "Plan",
    more: "Splits your prompt into steps and picks which agents take them.",
    prompt: "Plan and run a launch week for a small coffee app",
  },
  web_researcher: {
    label: "Web Researcher",
    role: "Searches the web, cites sources",
    word: "Research",
    more: "Reads pages, compares them and keeps a link to every source.",
    prompt: "Compare the top five note-taking apps on price and features",
  },
  strategist: {
    label: "Strategist",
    role: "Roadmaps, risks, trade-offs",
    word: "Strategy",
    more: "Turns findings into a plan, with the risks written down.",
    prompt: "Write a 90-day roadmap for a two-person studio",
  },
  designer_architect: {
    label: "Designer Architect",
    role: "UI and system design",
    word: "Design",
    more: "Lays out screens and the systems behind them.",
    prompt: "Design the booking flow for a climbing gym",
  },
  coder: {
    label: "Coder",
    role: "Writes complete, runnable code",
    word: "Build",
    more: "Hands over whole files, ready to run.",
    prompt: "Build a countdown timer as one HTML file",
  },
  data_analyst: {
    label: "Data Analyst",
    role: "Finds trends in your data",
    word: "Analyze",
    more: "Works on the files you add and explains what changed.",
    prompt: "Find the three biggest trends in the attached sales file",
  },
  communications: {
    label: "Communications",
    role: "Emails, docs, announcements",
    word: "Write",
    more: "Drafts the words that go with the work.",
    prompt: "Draft a release note for version two",
  },
  qa_reviewer: {
    label: "QA Reviewer",
    role: "Finds bugs and edge cases",
    word: "Review",
    more: "Checks the result before it reaches you.",
    prompt: "Review the signup form for edge cases",
  },
  file_manager: {
    label: "File Manager",
    role: "Organizes files and folders",
    word: "Organize",
    more: "Names and sorts what a run needs and what it produced.",
    prompt: "Propose a folder structure for a client project",
  },
  memory_archivist: {
    label: "Memory Archivist",
    role: "Recalls earlier work",
    word: "Recall",
    more: "Brings back what past runs already worked out.",
    prompt: "What did we decide about pricing last time?",
  },
  merger: {
    label: "Merger",
    role: "Assembles the final files",
    word: "Merge",
    more: "Joins every agent's part into one result.",
    prompt: "Merge the attached drafts into one report",
  },
};

/** Every agent a run can use, in the order it uses them. */
export const AGENT_IDS = Object.keys(AGENTS);

const titled = (base: string) => base.replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());

/** A repeat call to an agent has the id "coder__1"; its agent is "coder". */
export function baseAgentId(id: string): string {
  return id.split("__")[0];
}

export function agentLabel(id: string): string {
  const base = baseAgentId(id);
  return AGENTS[base]?.label ?? titled(base);
}

export function agentRole(id: string): string | undefined {
  return AGENTS[baseAgentId(id)]?.role;
}

export function agentWord(id: string): string {
  const base = baseAgentId(id);
  return AGENTS[base]?.word ?? titled(base);
}

export function agentIntro(id: string): { more?: string; prompt?: string } {
  const { more, prompt } = AGENTS[baseAgentId(id)] ?? {};
  return { more, prompt };
}
