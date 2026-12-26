"use client";

import { useEffect, useId, useMemo, useRef, useState, useSyncExternalStore, type KeyboardEvent, type ReactNode } from "react";
import { useRouter } from "next/navigation";
import {
  CornerDownLeft,
  LayoutGrid,
  Moon,
  Pause,
  Play,
  Plug,
  Plus,
  ScrollText,
  Search,
  Sun,
  Users,
  Workflow,
} from "lucide-react";
import Dialog from "@/components/Dialog";
import AgentIcon from "@/components/AgentIcon";
import { agentLabel, agentRole } from "@/lib/agents";
import { filterCommands, type Command } from "@/lib/commands";
import { isCalm, onCalm, setCalm } from "@/lib/stage/store";
import { setTheme, useTheme } from "@/lib/theme";
import { timeAgo } from "@/lib/time";
import { UNTITLED, listWorkspaces, workspaceStatus, type SavedWorkspace } from "@/lib/workspaceApi";

interface PaletteCommand extends Command {
  icon: ReactNode;
  run: () => void;
}

const AGENT_IDS = [
  "coder",
  "communications",
  "data_analyst",
  "designer_architect",
  "file_manager",
  "memory_archivist",
  "qa_reviewer",
  "strategist",
  "web_researcher",
];

/** Jump to any page, workspace or agent, or run an app action, from the keyboard. */
export default function CommandPalette({ open, onClose }: { open: boolean; onClose: () => void }) {
  const router = useRouter();
  const theme = useTheme();
  const calm = useSyncExternalStore(onCalm, isCalm, () => false);
  const [query, setQuery] = useState("");
  const [index, setIndex] = useState(0);
  const [workspaces, setWorkspaces] = useState<SavedWorkspace[]>([]);
  const listRef = useRef<HTMLDivElement>(null);
  const listId = useId();

  useEffect(() => {
    if (!open) return;
    setQuery("");
    setIndex(0);
    const controller = new AbortController();
    listWorkspaces(controller.signal)
      .then(setWorkspaces)
      .catch(() => {
        /* backend down: pages and actions still work */
      });
    return () => controller.abort();
  }, [open]);

  const commands = useMemo<PaletteCommand[]>(() => {
    const go = (href: string) => () => router.push(href);
    return [
      { id: "new", group: "Actions", title: "New workspace", keywords: "create add project", icon: <Plus size={15} />, run: go("/workspaces?new=1") },
      {
        id: "theme",
        group: "Actions",
        title: theme === "dark" ? "Switch to light theme" : "Switch to dark theme",
        keywords: "dark light mode appearance color",
        icon: theme === "dark" ? <Sun size={15} /> : <Moon size={15} />,
        run: () => setTheme(theme === "dark" ? "light" : "dark"),
      },
      {
        id: "calm",
        group: "Actions",
        title: calm ? "Let the background move" : "Hold the background still",
        keywords: "pause stop motion animation particles",
        icon: calm ? <Play size={15} /> : <Pause size={15} />,
        run: () => setCalm(!calm),
      },
      { id: "p-canvas", group: "Pages", title: "Run", hint: "Give your agents a prompt", keywords: "home workspace graph canvas orchestration", icon: <Workflow size={15} />, run: go("/") },
      { id: "p-workspaces", group: "Pages", title: "Workspaces", hint: "Saved sessions", icon: <LayoutGrid size={15} />, run: go("/workspaces") },
      { id: "p-agents", group: "Pages", title: "Agents", hint: "Prompts, models and tools", keywords: "settings registry", icon: <Users size={15} />, run: go("/agents") },
      { id: "p-mcp", group: "Pages", title: "Tools", hint: "MCP servers", keywords: "mcp integrations", icon: <Plug size={15} />, run: go("/mcp") },
      { id: "p-logs", group: "Pages", title: "Logs", hint: "Every agent execution", keywords: "telemetry errors traces", icon: <ScrollText size={15} />, run: go("/logs") },
      ...workspaces.map((ws) => ({
        id: `w-${ws.thread_id}`,
        group: "Workspaces",
        title: ws.name || UNTITLED,
        hint: [workspaceStatus(ws).label, timeAgo(ws.updated_at ?? ws.created_at ?? "")].filter(Boolean).join(" · "),
        keywords: ws.thread_id,
        icon: <LayoutGrid size={15} />,
        run: go(`/workspace/${encodeURIComponent(ws.thread_id)}`),
      })),
      ...AGENT_IDS.map((id) => ({
        id: `a-${id}`,
        group: "Agents",
        title: agentLabel(id),
        hint: agentRole(id),
        keywords: "configure agent model prompt",
        icon: <AgentIcon id={id} size={15} />,
        run: go(`/agents?agent=${id}`),
      })),
    ];
  }, [router, theme, calm, workspaces]);

  const results = useMemo(() => {
    const found = filterCommands(commands, query);
    if (query.trim()) return found.slice(0, 30);
    // Unfiltered, a long list of workspaces would bury everything after it.
    let shown = 0;
    return found.filter((c) => c.group !== "Workspaces" || ++shown <= 5);
  }, [commands, query]);
  const active = results[Math.min(index, results.length - 1)];

  useEffect(() => {
    listRef.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: "nearest" });
  }, [active?.id]);

  const choose = (command: PaletteCommand | undefined) => {
    if (!command) return;
    onClose();
    command.run();
  };

  const onKeyDown = (event: KeyboardEvent) => {
    const last = results.length - 1;
    const at = Math.min(index, last);
    if (event.key === "ArrowDown") setIndex(at >= last ? 0 : at + 1);
    else if (event.key === "ArrowUp") setIndex(at <= 0 ? last : at - 1);
    else if (event.key === "Enter" && !event.nativeEvent.isComposing) choose(active);
    else return;
    event.preventDefault();
  };

  return (
    <Dialog open={open} onClose={onClose} title="Search or jump to" bare className="max-w-[560px] overflow-hidden">
      <div className="flex items-center gap-2.5 border-b border-line px-4">
        <Search size={16} className="shrink-0 text-ink-muted" aria-hidden />
        <input
          data-autofocus
          role="combobox"
          aria-expanded
          aria-controls={listId}
          aria-activedescendant={active ? `${listId}-${active.id}` : undefined}
          aria-label="Search pages, workspaces, agents and actions"
          autoComplete="off"
          spellCheck={false}
          value={query}
          onChange={(event) => {
            setQuery(event.target.value);
            setIndex(0);
          }}
          onKeyDown={onKeyDown}
          placeholder="Search or jump to…"
          className="h-[52px] min-w-0 flex-1 bg-transparent text-[14px] text-ink outline-none placeholder:text-ink-muted focus-visible:outline-none"
        />
        <span className="kbd" aria-hidden>
          Esc
        </span>
      </div>

      <div ref={listRef} id={listId} role="listbox" aria-label="Results" className="fade-end max-h-[min(460px,58dvh)] scroll-py-8 overflow-y-auto p-2 pb-6">
        {results.map((command, i) => {
          const selected = command.id === active?.id;
          const startsGroup = command.group !== results[i - 1]?.group;
          return (
            <div key={command.id} role="presentation">
              {startsGroup && (
                <div role="presentation" className="eyebrow px-2.5 pb-1 pt-2.5">
                  {command.group}
                </div>
              )}
              <div
                id={`${listId}-${command.id}`}
                role="option"
                aria-selected={selected}
                onMouseMove={() => setIndex(i)}
                onClick={() => choose(command)}
                className={`flex min-h-[38px] cursor-pointer items-center gap-2.5 rounded-lg px-2.5 text-[13px] ${
                  selected ? "bg-accent-soft text-ink" : "text-ink-soft"
                }`}
              >
                <span className={`shrink-0 ${selected ? "text-accent-fg" : "text-ink-muted"}`} aria-hidden>
                  {command.icon}
                </span>
                <span className="min-w-0 shrink-0 max-w-[60%] truncate font-medium">{command.title}</span>
                {command.hint && <span className="min-w-0 flex-1 truncate text-xs text-ink-muted">{command.hint}</span>}
                {selected && <CornerDownLeft size={13} className="ml-auto shrink-0 text-ink-muted" aria-hidden />}
              </div>
            </div>
          );
        })}
      </div>
      {results.length === 0 && (
        <p className="px-4 pb-6 pt-3 text-center text-[13px] text-ink-muted">Nothing matches “{query.trim()}”.</p>
      )}
      <span role="status" className="sr-only">
        {query.trim() ? `${results.length} result${results.length === 1 ? "" : "s"}` : ""}
      </span>
    </Dialog>
  );
}
