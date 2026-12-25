import {
  Archive,
  BarChart3,
  Code2,
  Compass,
  Cpu,
  FolderTree,
  GitMerge,
  Globe2,
  Megaphone,
  Palette,
  ShieldCheck,
  Waypoints,
  type LucideIcon,
} from "lucide-react";
import { baseAgentId } from "@/lib/agents";

const ICONS: Record<string, LucideIcon> = {
  orchestrator: Waypoints,
  web_researcher: Globe2,
  strategist: Compass,
  designer_architect: Palette,
  coder: Code2,
  data_analyst: BarChart3,
  communications: Megaphone,
  qa_reviewer: ShieldCheck,
  file_manager: FolderTree,
  memory_archivist: Archive,
  merger: GitMerge,
};

/** The one icon each agent has everywhere: graph, tabs, registry, palette. */
export default function AgentIcon({ id, size = 14, className }: { id: string; size?: number; className?: string }) {
  const Icon = ICONS[baseAgentId(id)] ?? Cpu;
  return <Icon size={size} className={className} aria-hidden />;
}
