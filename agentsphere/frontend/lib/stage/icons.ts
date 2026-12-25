// Outlines the particles gather into. Lucide icons (ISC licence), the same
// ones components/AgentIcon.tsx draws. "C x y r" is a circle ("F" fills it),
// "R x y w h r" a rounded rectangle, anything else an SVG path.
import { baseAgentId } from "@/lib/agents";

const ICONS: Record<string, string[]> = {
  orchestrator: ["C 12 4.5 2.5", "m10.2 6.3-3.9 3.9", "C 4.5 12 2.5", "M7 12h10", "C 19.5 12 2.5", "m13.8 17.7 3.9-3.9", "C 12 19.5 2.5"],
  web_researcher: ["M21.54 15H17a2 2 0 0 0-2 2v4.54", "M7 3.34V5a3 3 0 0 0 3 3a2 2 0 0 1 2 2c0 1.1.9 2 2 2a2 2 0 0 0 2-2c0-1.1.9-2 2-2h3.17", "M11 21.95V18a2 2 0 0 0-2-2a2 2 0 0 1-2-2v-1a2 2 0 0 0-2-2H2.05", "C 12 12 10"],
  strategist: ["m16.24 7.76-1.804 5.411a2 2 0 0 1-1.265 1.265L7.76 16.24l1.804-5.411a2 2 0 0 1 1.265-1.265z", "C 12 12 10"],
  designer_architect: ["C 13.5 6.5 .5 F", "C 17.5 10.5 .5 F", "C 8.5 7.5 .5 F", "C 6.5 12.5 .5 F", "M12 2C6.5 2 2 6.5 2 12s4.5 10 10 10c.926 0 1.648-.746 1.648-1.688 0-.437-.18-.835-.437-1.125-.29-.289-.438-.652-.438-1.125a1.64 1.64 0 0 1 1.668-1.668h1.996c3.051 0 5.555-2.503 5.555-5.554C21.965 6.012 17.461 2 12 2z"],
  coder: ["m18 16 4-4-4-4", "m6 8-4 4 4 4", "m14.5 4-5 16"],
  data_analyst: ["M3 3v16a2 2 0 0 0 2 2h16", "M18 17V9", "M13 17V5", "M8 17v-3"],
  communications: ["m3 11 18-5v12L3 14v-3z", "M11.6 16.8a3 3 0 1 1-5.8-1.6"],
  qa_reviewer: ["M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z", "m9 12 2 2 4-4"],
  file_manager: ["M20 10a1 1 0 0 0 1-1V6a1 1 0 0 0-1-1h-2.5a1 1 0 0 1-.8-.4l-.9-1.2A1 1 0 0 0 15 3h-2a1 1 0 0 0-1 1v5a1 1 0 0 0 1 1Z", "M20 21a1 1 0 0 0 1-1v-3a1 1 0 0 0-1-1h-2.9a1 1 0 0 1-.88-.55l-.42-.85a1 1 0 0 0-.92-.6H13a1 1 0 0 0-1 1v5a1 1 0 0 0 1 1Z", "M3 5a2 2 0 0 0 2 2h3", "M3 3v13a2 2 0 0 0 2 2h3"],
  memory_archivist: ["R 2 3 20 5 1", "M4 8v11a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8", "M10 12h4"],
  merger: ["C 18 18 3", "C 6 6 3", "M6 21V9a9 9 0 0 0 9 9"],
  plug: ["M12 22v-5", "M9 8V2", "M15 8V2", "M18 8v5a4 4 0 0 1-4 4h-4a4 4 0 0 1-4-4V8Z"],
};

/** An agent nobody drew an icon for gets the processor every list shows for it. */
const UNKNOWN = ["R 4 4 16 16 2", "R 9 9 6 6 1", "M15 2v2", "M15 20v2", "M2 15h2", "M2 9h2", "M20 15h2", "M20 9h2", "M9 2v2", "M9 20v2"];

export const outlineOf = (id: string): string[] => ICONS[id] ?? ICONS[baseAgentId(id)] ?? UNKNOWN;
