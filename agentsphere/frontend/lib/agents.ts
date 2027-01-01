// Names and one-line roles for every graph node, so the canvas, tabs, run
// bar, registry and command palette all describe an agent the same way.

interface AgentInfo {
  label: string;
  role: string;
  /** Short timeline label. */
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
    more: "Breaks a task into steps and assigns each to an agent.",
    prompt: "Plan and run a launch week for a small coffee app",
  },
  web_researcher: {
    label: "Web Researcher",
    role: "Searches the web, cites sources",
    word: "Research",
    more: "Compares web sources and cites the evidence.",
    prompt: "Compare the top five note-taking apps on price and features",
  },
  strategist: {
    label: "Strategist",
    role: "Roadmaps, risks, trade-offs",
    word: "Strategy",
    more: "Builds roadmaps and evaluates risks and trade-offs.",
    prompt: "Write a 90-day roadmap for a two-person studio",
  },
  designer_architect: {
    label: "Designer Architect",
    role: "UI and system design",
    word: "Design",
    more: "Plans user flows, screen layouts and system architecture.",
    prompt: "Design the booking flow for a climbing gym",
  },
  coder: {
    label: "Coder",
    role: "Writes complete, runnable code",
    word: "Build",
    more: "Writes and revises code for your project.",
    prompt: "Build a countdown timer as one HTML file",
  },
  data_analyst: {
    label: "Data Analyst",
    role: "Finds trends in your data",
    word: "Analyze",
    more: "Finds trends and explains changes in uploaded data.",
    prompt: "Find the three biggest trends in the attached sales file",
  },
  communications: {
    label: "Communications",
    role: "Emails, docs, announcements",
    word: "Write",
    more: "Drafts emails, release notes and announcements.",
    prompt: "Draft a release note for version two",
  },
  qa_reviewer: {
    label: "QA Reviewer",
    role: "Finds bugs and edge cases",
    word: "Review",
    more: "Reviews code for bugs and suggests fixes.",
    prompt: "Review the signup form for edge cases",
  },
  file_manager: {
    label: "File Manager",
    role: "Organizes files and folders",
    word: "Organize",
    more: "Organizes project files into folders.",
    prompt: "Propose a folder structure for a client project",
  },
  memory_archivist: {
    label: "Memory Archivist",
    role: "Recalls earlier work",
    word: "Recall",
    more: "Retrieves decisions and context from earlier runs.",
    prompt: "What did we decide about pricing last time?",
  },
  merger: {
    label: "Merger",
    role: "Assembles the final files",
    word: "Merge",
    more: "Combines agent outputs into the final result.",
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
