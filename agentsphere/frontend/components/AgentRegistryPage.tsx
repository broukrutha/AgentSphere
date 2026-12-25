"use client";

import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Hand, Loader2, TriangleAlert } from "lucide-react";
import AgentIcon from "@/components/AgentIcon";
import LoadError from "@/components/LoadError";
import PageHeader from "@/components/PageHeader";
import PageNav from "@/components/PageNav";
import { useSlidingIndicator, useStaggerIn } from "@/hooks/useMotion";
import { useMediaQuery } from "@/hooks/useMediaQuery";
import { agentLabel, agentRole } from "@/lib/agents";
import { fetchJson, reasonOf } from "@/lib/api";
import { omit } from "@/lib/omit";
import { DEFAULT_PROVIDER, PROVIDERS, buildModel, getProvider, parseModel } from "@/lib/providers";
import { toast } from "@/lib/toast";

interface AgentConfig {
  id: string;
  system_prompt: string;
  model: string;
  temperature: number;
  tools: string[];
  updated_at: string;
}

interface McpToolInfo {
  name: string; // qualified: <server>__<tool>
  server: string;
  description: string;
  read_only: boolean;
}

const CUSTOM_OPTION = "__custom__";
const LABEL = "block text-[13px] font-medium text-ink";

const toolName = (qualified: string) => qualified.split("__").slice(1).join("__") || qualified;

function isDirty(draft: AgentConfig, saved: AgentConfig | undefined): boolean {
  return (
    !!saved &&
    (draft.system_prompt !== saved.system_prompt ||
      draft.model !== saved.model ||
      draft.temperature !== saved.temperature ||
      [...draft.tools].sort().join() !== [...saved.tools].sort().join())
  );
}

/** Selects the agent named in links to /agents?agent=coder. */
function SelectFromUrl({ onSelect }: { onSelect: (id: string) => void }) {
  const id = useSearchParams().get("agent");
  useEffect(() => {
    if (id) onSelect(id);
  }, [id, onSelect]);
  return null;
}

export default function AgentRegistryPage() {
  const [agents, setAgents] = useState<AgentConfig[] | null>(null);
  const [loadError, setLoadError] = useState("");
  // Edits are kept per agent, so looking at another agent does not lose them.
  const [drafts, setDrafts] = useState<Record<string, AgentConfig>>({});
  const [selectedId, setSelectedId] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [mcpTools, setMcpTools] = useState<McpToolInfo[]>([]);

  const listRef = useRef<HTMLDivElement>(null);
  const indicatorRef = useRef<HTMLSpanElement>(null);
  const wide = useMediaQuery("(min-width: 1024px)");
  useStaggerIn(listRef, "[data-stagger]", [agents?.length]);

  const load = useCallback(() => {
    setLoadError("");
    fetchJson<{ agents: AgentConfig[] }>("/agents", "Unable to load the agents")
      .then((data) => setAgents(data.agents))
      .catch((err) => setLoadError(reasonOf(err)));
  }, []);

  useEffect(() => {
    load();
    fetchJson<{ tools?: McpToolInfo[] }>("/mcp/tools", "")
      .then((data) => setMcpTools(data.tools ?? []))
      .catch(() => {
        /* tools are optional: the section below says none are connected */
      });
  }, [load]);

  const saved = agents?.find((agent) => agent.id === selectedId) ?? agents?.[0];
  const draft = saved ? drafts[saved.id] ?? saved : undefined;
  const dirty = draft ? isDirty(draft, saved) : false;
  const dirtyIds = useMemo(
    () => new Set((agents ?? []).filter((agent) => drafts[agent.id] && isDirty(drafts[agent.id], agent)).map((agent) => agent.id)),
    [agents, drafts]
  );
  useSlidingIndicator(listRef, indicatorRef, `${saved?.id ?? ""}-${wide}`);

  const selectAgent = useCallback((id: string) => {
    setSelectedId(id);
    setError("");
  }, []);

  // Leaving the site with unsaved edits asks first.
  useEffect(() => {
    if (dirtyIds.size === 0) return;
    const warn = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [dirtyIds]);

  const edit = (patch: Partial<AgentConfig>) => {
    if (!draft) return;
    setError("");
    setDrafts((all) => ({ ...all, [draft.id]: { ...draft, ...patch } }));
  };

  const discard = () => {
    if (!draft) return;
    setError("");
    setDrafts((all) => omit(all, draft.id));
  };

  const toolsByServer = mcpTools.reduce<Record<string, McpToolInfo[]>>((groups, tool) => {
    (groups[tool.server] ??= []).push(tool);
    return groups;
  }, {});
  // Tools saved on the agent that no connected server exposes right now.
  const missingTools = (draft?.tools ?? []).filter((name) => !mcpTools.some((tool) => tool.name === name));

  const toggleTool = (name: string) => {
    if (!draft) return;
    edit({ tools: draft.tools.includes(name) ? draft.tools.filter((tool) => tool !== name) : [...draft.tools, name] });
  };

  const parsed = draft ? parseModel(draft.model) : { provider: DEFAULT_PROVIDER, model: "" };
  const provider = getProvider(parsed.provider);
  const isCustomModel = !provider.models.includes(parsed.model);

  const save = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!draft) return;
    if (!parsed.model.trim()) {
      setError("Enter a model ID before saving.");
      return;
    }
    setSaving(true);
    setError("");
    try {
      const updated = await fetchJson<AgentConfig>(`/agents/${encodeURIComponent(draft.id)}`, "Unable to save the agent", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          system_prompt: draft.system_prompt,
          model: buildModel(parsed.provider, parsed.model),
          temperature: draft.temperature,
          tools: draft.tools,
        }),
      });
      setAgents((all) => all?.map((agent) => (agent.id === updated.id ? updated : agent)) ?? null);
      setDrafts((all) => omit(all, updated.id));
      toast(`${agentLabel(updated.id)} saved. The next run uses it.`, "success");
    } catch (err) {
      setError(reasonOf(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <main className="app-canvas p-3 sm:p-5 md:p-8">
      <Suspense>
        <SelectFromUrl onSelect={selectAgent} />
      </Suspense>
      <div className="mx-auto max-w-6xl">
        <PageNav />

        <PageHeader
          title="Agent Registry"
          description="What each agent is told, which model it uses and which tools it can call. Changes apply from the next run."
        />

        {loadError ? (
          <div data-reveal="up" className="panel">
            <LoadError message={loadError} onRetry={load} />
          </div>
        ) : (
          <div data-reveal="up" className="grid gap-4 lg:grid-cols-[272px_minmax(0,1fr)] lg:gap-6">
            <nav aria-label="Agents" className="panel h-fit overflow-hidden lg:sticky lg:top-8">
              {/* A column beside the form, or a row that scrolls above it. */}
              <div ref={listRef} className="no-scrollbar relative flex gap-0.5 overflow-x-auto p-1.5 lg:flex-col">
                <span ref={indicatorRef} aria-hidden className="pointer-events-none absolute left-0 top-0 rounded-[10px] bg-accent-soft opacity-0" />
                {agents === null &&
                  Array.from({ length: 9 }, (_, i) => (
                    <div key={i} aria-hidden className="flex h-[52px] shrink-0 items-center gap-3 px-3">
                      <div className="skeleton h-5 w-5" />
                      <div className="skeleton h-3 w-28" />
                    </div>
                  ))}
                {agents?.map((agent) => {
                  const current = agent.id === saved?.id;
                  return (
                    <button
                      key={agent.id}
                      type="button"
                      data-stagger
                      data-active={current}
                      aria-current={current ? "true" : undefined}
                      onClick={() => selectAgent(agent.id)}
                      className="relative z-10 flex shrink-0 items-center gap-3 rounded-[10px] px-3 py-2 text-left max-lg:h-11"
                    >
                      <AgentIcon id={agent.id} size={17} className={`shrink-0 ${current ? "text-accent-fg" : "text-ink-muted"}`} />
                      <span className="min-w-0 flex-1">
                        <span className={`block whitespace-nowrap text-[13px] font-medium ${current ? "text-accent-fg" : "text-ink"}`}>
                          {agentLabel(agent.id)}
                        </span>
                        <span className="block truncate text-xs text-ink-muted max-lg:hidden">{agentRole(agent.id)}</span>
                      </span>
                      {dirtyIds.has(agent.id) && (
                        <span className="h-2 w-2 shrink-0 rounded-full bg-status-pending" title="Unsaved changes">
                          <span className="sr-only">Unsaved changes</span>
                        </span>
                      )}
                    </button>
                  );
                })}
              </div>
            </nav>

            {!draft ? (
              <div className="panel space-y-4 p-6" aria-hidden>
                <div className="skeleton h-5 w-40" />
                <div className="skeleton h-48 w-full" />
                <div className="skeleton h-9 w-full" />
              </div>
            ) : (
              <form onSubmit={(event) => void save(event)} className="panel">
                <div className="flex items-center gap-3 border-b border-line px-5 py-4 md:px-6">
                  <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-[10px] bg-accent-soft text-accent-fg">
                    <AgentIcon id={draft.id} size={17} />
                  </div>
                  <div className="min-w-0">
                    <h2 className="text-base font-semibold text-ink">{agentLabel(draft.id)}</h2>
                    <p className="truncate text-[13px] text-ink-muted">{agentRole(draft.id)}</p>
                  </div>
                </div>

                <div className="space-y-6 p-5 md:p-6">
                  <label className={LABEL}>
                    Instructions
                    <textarea
                      value={draft.system_prompt}
                      onChange={(event) => edit({ system_prompt: event.target.value })}
                      className="field mt-1.5 min-h-56 resize-y font-mono text-[12.5px] font-normal leading-relaxed"
                    />
                  </label>

                  <div className="grid gap-x-5 gap-y-4 md:grid-cols-2">
                    <label className={LABEL}>
                      Provider
                      <select
                        value={parsed.provider}
                        onChange={(event) =>
                          // Start from the provider's first suggested model.
                          edit({ model: buildModel(event.target.value, getProvider(event.target.value).models[0] ?? "") })
                        }
                        className="field mt-1.5 font-normal"
                      >
                        {PROVIDERS.map((item) => (
                          <option key={item.id} value={item.id}>
                            {item.label}
                          </option>
                        ))}
                      </select>
                    </label>
                    <div className="space-y-2">
                      {provider.models.length > 0 && (
                        <label className={LABEL}>
                          Model
                          <select
                            value={isCustomModel ? CUSTOM_OPTION : parsed.model}
                            onChange={(event) =>
                              // "Custom" clears the id so the text box starts empty.
                              edit({ model: buildModel(parsed.provider, event.target.value === CUSTOM_OPTION ? "" : event.target.value) })
                            }
                            className="field mt-1.5 font-mono font-normal"
                          >
                            {provider.models.map((model) => (
                              <option key={model} value={model}>
                                {model}
                              </option>
                            ))}
                            <option value={CUSTOM_OPTION}>Custom model ID…</option>
                          </select>
                        </label>
                      )}
                      {isCustomModel && (
                        <label className={LABEL}>
                          <span className={provider.models.length > 0 ? "sr-only" : ""}>Model ID</span>
                          <input
                            value={parsed.model}
                            onChange={(event) => edit({ model: buildModel(parsed.provider, event.target.value) })}
                            placeholder="Exact model ID from the provider"
                            className="field mt-1.5 font-mono font-normal"
                          />
                        </label>
                      )}
                    </div>
                    <p className="text-xs leading-relaxed text-ink-muted md:col-span-2">
                      {provider.keyEnv ? (
                        <>
                          Needs <code className="font-mono text-ink-soft">{provider.keyEnv}</code> in{" "}
                          <code className="font-mono text-ink-soft">backend/.env</code>.{" "}
                        </>
                      ) : (
                        "No API key needed. "
                      )}
                      {provider.note}
                    </p>
                  </div>

                  <label className={LABEL}>
                    <span className="flex items-baseline justify-between">
                      Temperature
                      <output className="font-mono text-[13px] tabular-nums text-accent-fg">{draft.temperature.toFixed(1)}</output>
                    </span>
                    <input
                      type="range"
                      min="0"
                      max="2"
                      step="0.1"
                      value={draft.temperature}
                      onChange={(event) => edit({ temperature: Number(event.target.value) })}
                      className="range mt-2 block"
                      style={{ "--filled": `${(draft.temperature / 2) * 100}%` } as React.CSSProperties}
                    />
                    <span className="flex justify-between text-xs font-normal text-ink-muted" aria-hidden>
                      <span>Consistent</span>
                      <span>Varied</span>
                    </span>
                  </label>

                  <fieldset>
                    <div className="mb-2 flex items-center justify-between">
                      <legend className="float-left text-[13px] font-medium text-ink">Tools</legend>
                      <Link href="/mcp" className="rounded text-[13px] font-medium text-accent-fg underline-offset-2 hover:underline">
                        Manage MCP servers
                      </Link>
                    </div>

                    {mcpTools.length === 0 && missingTools.length === 0 && (
                      <p className="rounded-[10px] border border-dashed border-line-strong px-4 py-3 text-[13px] text-ink-muted">
                        No tools are connected. Add an MCP server to give agents tools.
                      </p>
                    )}

                    <div className="space-y-3">
                      {Object.entries(toolsByServer).map(([server, tools]) => (
                        <div key={server} className="overflow-hidden rounded-[10px] border border-line">
                          <div className="border-b border-line bg-surface-raised px-3.5 py-2 font-mono text-xs font-medium text-ink-soft">{server}</div>
                          {tools.map((tool) => (
                            <label
                              key={tool.name}
                              className="flex cursor-pointer items-start gap-2.5 border-b border-line px-3.5 py-2.5 transition-colors last:border-0 hover:bg-surface-raised"
                            >
                              <input
                                type="checkbox"
                                checked={draft.tools.includes(tool.name)}
                                onChange={() => toggleTool(tool.name)}
                                className="mt-0.5 h-4 w-4 shrink-0 accent-accent"
                              />
                              <span className="min-w-0 flex-1">
                                <span className="block truncate font-mono text-[12.5px] text-ink">{toolName(tool.name)}</span>
                                {tool.description && <span className="line-clamp-2 text-xs leading-relaxed text-ink-muted">{tool.description}</span>}
                              </span>
                              {!tool.read_only && (
                                <span className="flex shrink-0 items-center gap-1 text-meta font-medium text-status-pending-fg">
                                  <Hand size={12} aria-hidden />
                                  Asks first
                                </span>
                              )}
                            </label>
                          ))}
                        </div>
                      ))}

                      {missingTools.length > 0 && (
                        <div className="rounded-[10px] border border-status-error/40 bg-status-error-soft px-3.5 py-3">
                          <p className="mb-2 flex items-center gap-1.5 text-[13px] font-medium text-status-error-fg">
                            <TriangleAlert size={14} aria-hidden />
                            Not connected any more. Uncheck these to save.
                          </p>
                          {missingTools.map((name) => (
                            <label key={name} className="flex items-center gap-2.5 py-1 font-mono text-[12.5px] text-ink">
                              <input type="checkbox" checked onChange={() => toggleTool(name)} className="h-4 w-4 accent-accent" />
                              {name}
                            </label>
                          ))}
                        </div>
                      )}
                    </div>
                  </fieldset>
                </div>

                <div className="sticky bottom-0 z-10 flex flex-wrap items-center justify-end gap-2 rounded-b-[14px] border-t border-line bg-surface px-5 py-3 md:px-6">
                  <p role={error ? "alert" : "status"} className={`mr-auto min-w-0 break-words text-[13px] ${error ? "text-status-error-fg" : "text-ink-muted"}`}>
                    {error || (dirty ? "Unsaved changes" : "")}
                  </p>
                  {dirty && (
                    <button type="button" onClick={discard} disabled={saving} className="btn btn-ghost">
                      Discard
                    </button>
                  )}
                  <button type="submit" disabled={!dirty || saving} className="btn btn-primary">
                    {saving && <Loader2 size={14} className="animate-spin" aria-hidden />}
                    Save changes
                  </button>
                </div>
              </form>
            )}
          </div>
        )}
      </div>
    </main>
  );
}
