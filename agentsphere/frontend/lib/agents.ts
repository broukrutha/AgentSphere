// Names and one-line roles for every graph node, so the canvas, tabs, run
// bar, registry and command palette all describe an agent the same way.

const AGENTS: Record<string, { label: string; role: string }> = {
  orchestrator: { label: "Orchestrator", role: "Plans the run" },
  web_researcher: { label: "Web Researcher", role: "Searches the web, cites sources" },
  strategist: { label: "Strategist", role: "Roadmaps, risks, trade-offs" },
  designer_architect: { label: "Designer Architect", role: "UI and system design" },
  coder: { label: "Coder", role: "Writes complete, runnable code" },
  data_analyst: { label: "Data Analyst", role: "Finds trends in your data" },
  communications: { label: "Communications", role: "Emails, docs, announcements" },
  qa_reviewer: { label: "QA Reviewer", role: "Finds bugs and edge cases" },
  file_manager: { label: "File Manager", role: "Organizes files and folders" },
  memory_archivist: { label: "Memory Archivist", role: "Recalls earlier work" },
  merger: { label: "Merger", role: "Assembles the final files" },
};

/** A repeat call to an agent has the id "coder__1"; its agent is "coder". */
export function baseAgentId(id: string): string {
  return id.split("__")[0];
}

export function agentLabel(id: string): string {
  const base = baseAgentId(id);
  return AGENTS[base]?.label ?? base.replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
}

export function agentRole(id: string): string | undefined {
  return AGENTS[baseAgentId(id)]?.role;
}
