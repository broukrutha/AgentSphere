"use client";

import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { Suspense, useCallback, useEffect, useMemo, useState } from "react";
import { ArrowUpRight, Search, SlidersHorizontal } from "lucide-react";
import AgentIcon from "@/components/AgentIcon";
import AgentSettings, { isDirty, type AgentConfig, type McpToolInfo } from "@/components/agents/AgentSettings";
import Page from "@/components/Page";
import SideSheet from "@/components/SideSheet";
import { AGENT_IDS, agentIntro, agentLabel, agentRole } from "@/lib/agents";
import { fetchJson, reasonOf } from "@/lib/api";
import { omit } from "@/lib/omit";

// Also handle a command palette selection while already on this page.
function AgentLink({ onSelect }: { onSelect: (id: string) => void }) {
  const params = useSearchParams();
  const agent = params.get("agent");
  useEffect(() => {
    if (agent) onSelect(agent);
  }, [agent, onSelect]);
  return null;
}

export default function AgentsPage() {
  const [agents, setAgents] = useState<AgentConfig[] | null>(null);
  const [loadError, setLoadError] = useState("");
  const [tools, setTools] = useState<McpToolInfo[]>([]);
  // Edits are kept per agent, so looking at another agent does not lose them.
  const [drafts, setDrafts] = useState<Record<string, AgentConfig>>({});
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState("");

  const ids = useMemo(() => [...AGENT_IDS, ...(agents ?? []).map(({ id }) => id).filter((id) => !AGENT_IDS.includes(id))], [agents]);

  const load = useCallback(() => {
    setLoadError("");
    fetchJson<{ agents: AgentConfig[] }>("/agents", "Unable to load the agents")
      .then((data) => setAgents(data.agents))
      .catch((err) => setLoadError(reasonOf(err)));
  }, []);
  useEffect(() => {
    load();
    fetchJson<{ tools?: McpToolInfo[] }>("/mcp/tools", "")
      .then((data) => setTools(data.tools ?? []))
      .catch(() => {
        /* tools are optional: the settings say that none are connected */
      });
  }, [load]);

  const dirty = useMemo(() => new Set((agents ?? []).filter((agent) => drafts[agent.id] && isDirty(drafts[agent.id], agent)).map(({ id }) => id)), [agents, drafts]);
  // Leaving the site with unsaved edits asks first.
  useEffect(() => {
    if (dirty.size === 0) return;
    const warn = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [dirty]);

  const term = query.trim().toLowerCase();
  const visible = ids.filter((id) =>
    [agentLabel(id), agentRole(id), agentIntro(id).more, id].join(" ").toLowerCase().includes(term)
  );
  const id = ids.includes(selected) ? selected : "";
  const saved = agents?.find((agent) => agent.id === id);
  const close = () => {
    setSelected("");
    if (new URLSearchParams(window.location.search).has("agent")) {
      window.history.replaceState(null, "", window.location.pathname);
    }
  };

  return (
    <Page title="Agents" intro="Find a specialist, try a prompt or adjust its settings.">
      <Suspense><AgentLink onSelect={setSelected} /></Suspense>
      <label className="search mt-8">
        <Search size={18} aria-hidden />
        <input type="search" aria-label="Search agents" placeholder="Search by name or skill" value={query}
          onChange={(event) => setQuery(event.target.value)} />
      </label>
      {loadError && (
        <div role="alert" className="mt-4 flex flex-wrap items-center gap-2 text-sm text-status-error-fg">
          Settings unavailable. {loadError}
          <button type="button" onClick={load} className="btn btn-sm btn-ghost">Retry</button>
        </div>
      )}
      <ul className="directory" aria-label="Agents">
        {visible.map((one) => {
          const { more, prompt } = agentIntro(one);
          const editable = one !== "orchestrator" && one !== "merger" && (!agents || agents.some((item) => item.id === one));
          return (
            <li key={one}>
              <h2><AgentIcon id={one} size={20} />{agentLabel(one)}</h2>
              <p>{more || agentRole(one) || "Custom agent"}</p>
              <div className="directory-actions">
                {prompt && (
                  <Link href={`/?prompt=${encodeURIComponent(prompt)}`} aria-label={`Try prompt with ${agentLabel(one)}`}>
                    Try prompt <ArrowUpRight size={15} aria-hidden />
                  </Link>
                )}
                {editable && (
                  <button type="button" onClick={() => setSelected(one)} aria-haspopup="dialog"
                    aria-label={`${agentLabel(one)} ${dirty.has(one) ? "unsaved settings" : "settings"}`} data-dirty={dirty.has(one)}>
                    <SlidersHorizontal size={14} aria-hidden /> {dirty.has(one) ? "Unsaved settings" : "Settings"}
                  </button>
                )}
              </div>
            </li>
          );
        })}
      </ul>
      {visible.length === 0 && (
        <div className="flex items-center gap-3 py-6 text-sm" role="status">
          No matching agents.
          <button type="button" onClick={() => setQuery("")} className="btn btn-sm btn-ghost">Clear search</button>
        </div>
      )}

      <SideSheet open={!!id} onClose={close} side="right" label={`${agentLabel(id)} settings`} width={520}>
        <AgentSettings
          id={id}
          saved={saved}
          draft={drafts[id]}
          loading={agents === null}
          loadError={loadError}
          onRetry={load}
          tools={tools}
          onDraft={(draft) => setDrafts((all) => (draft ? { ...all, [id]: draft } : omit(all, id)))}
          onSaved={(updated) => {
            setAgents((all) => all?.map((agent) => (agent.id === updated.id ? updated : agent)) ?? null);
            setDrafts((all) => omit(all, updated.id));
          }}
          onClose={close}
        />
      </SideSheet>
    </Page>
  );
}
