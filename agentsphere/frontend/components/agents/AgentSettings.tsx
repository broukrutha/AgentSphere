"use client";

import Link from "next/link";
import { useState, type CSSProperties, type FormEvent } from "react";
import { Hand, Loader2, TriangleAlert, X } from "lucide-react";
import AgentIcon from "@/components/AgentIcon";
import LoadError from "@/components/LoadError";
import { agentLabel, agentRole } from "@/lib/agents";
import { fetchJson, reasonOf } from "@/lib/api";
import { DEFAULT_PROVIDER, PROVIDERS, buildModel, getProvider, parseModel } from "@/lib/providers";
import { toast } from "@/lib/toast";

export interface AgentConfig {
  id: string;
  system_prompt: string;
  model: string;
  temperature: number;
  tools: string[];
  updated_at: string;
}

export interface McpToolInfo {
  name: string; // qualified: <server>__<tool>
  server: string;
  description: string;
  read_only: boolean;
}

const CUSTOM_OPTION = "__custom__";
const LABEL = "block text-[15px] font-semibold text-ink";

const toolName = (qualified: string) => qualified.split("__").slice(1).join("__") || qualified;

export function isDirty(draft: AgentConfig, saved: AgentConfig): boolean {
  return (
    draft.system_prompt !== saved.system_prompt ||
    draft.model !== saved.model ||
    draft.temperature !== saved.temperature ||
    [...draft.tools].sort().join() !== [...saved.tools].sort().join()
  );
}

interface AgentSettingsProps {
  id: string;
  /** Undefined while the settings load, or when this agent has none. */
  saved?: AgentConfig;
  draft?: AgentConfig;
  loading: boolean;
  loadError: string;
  onRetry: () => void;
  tools: McpToolInfo[];
  /** Null throws the edits away. */
  onDraft: (draft: AgentConfig | null) => void;
  onSaved: (agent: AgentConfig) => void;
  onClose: () => void;
}

/** What an agent is told, which model it uses and which tools it can call. */
export default function AgentSettings({ id, saved, draft, loading, loadError, onRetry, tools, onDraft, onSaved, onClose }: AgentSettingsProps) {
  return (
    <div className="flex h-full flex-col">
      <header className="flex h-[72px] shrink-0 items-center gap-3 border-b border-line pl-5 pr-3">
        <AgentIcon id={id} size={24} className="shrink-0 text-accent-fg" />
        <div className="min-w-0 flex-1">
          <h2 className="truncate text-[20px] font-bold leading-tight text-ink">{agentLabel(id)}</h2>
          <p className="truncate text-[14px] text-ink-muted">{agentRole(id)}</p>
        </div>
        <button type="button" onClick={onClose} className="icon-btn" aria-label="Close the settings">
          <X size={20} aria-hidden />
        </button>
      </header>
      {saved ? (
        <Form key={id} saved={saved} draft={draft ?? saved} tools={tools} onDraft={onDraft} onSaved={onSaved} />
      ) : loadError ? (
        <LoadError message={loadError} onRetry={onRetry} />
      ) : loading ? (
        <div className="space-y-4 p-5" aria-hidden>
          <div className="skeleton h-4 w-32" />
          <div className="skeleton h-56 w-full" />
          <div className="skeleton h-11 w-full" />
        </div>
      ) : (
        <p className="max-w-[44ch] p-5 text-[15px] leading-relaxed text-ink-soft">
          {agentLabel(id)} runs every time and works the same way in each run, so there is nothing to set here.
        </p>
      )}
    </div>
  );
}

interface FormProps {
  saved: AgentConfig;
  draft: AgentConfig;
  tools: McpToolInfo[];
  onDraft: (draft: AgentConfig | null) => void;
  onSaved: (agent: AgentConfig) => void;
}

function Form({ saved, draft, tools, onDraft, onSaved }: FormProps) {
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const dirty = isDirty(draft, saved);
  const edit = (patch: Partial<AgentConfig>) => {
    setError("");
    onDraft({ ...draft, ...patch });
  };

  const byServer = tools.reduce<Record<string, McpToolInfo[]>>((groups, tool) => {
    (groups[tool.server] ??= []).push(tool);
    return groups;
  }, {});
  // Tools saved on the agent that no connected server exposes right now.
  const missing = draft.tools.filter((name) => !tools.some((tool) => tool.name === name));
  const toggleTool = (name: string) =>
    edit({ tools: draft.tools.includes(name) ? draft.tools.filter((tool) => tool !== name) : [...draft.tools, name] });

  const parsed = parseModel(draft.model);
  const provider = getProvider(parsed.provider || DEFAULT_PROVIDER);
  const isCustomModel = !provider.models.includes(parsed.model);

  const save = async (event: FormEvent) => {
    event.preventDefault();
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
      onSaved(updated);
      toast(`${agentLabel(updated.id)} saved. The next run uses it.`, "success");
    } catch (err) {
      setError(reasonOf(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <form onSubmit={(event) => void save(event)} className="flex min-h-0 flex-1 flex-col">
      <div className="min-h-0 flex-1 space-y-7 overflow-y-auto p-5">
        <label className={LABEL}>
          Instructions
          <textarea
            value={draft.system_prompt}
            onChange={(event) => edit({ system_prompt: event.target.value })}
            className="field mt-2 min-h-64 resize-y font-mono text-[13px] font-normal leading-relaxed"
          />
        </label>

        <div className="space-y-4">
          <label className={LABEL}>
            Provider
            <select
              value={parsed.provider}
              onChange={(event) =>
                // Start from the provider's first suggested model.
                edit({ model: buildModel(event.target.value, getProvider(event.target.value).models[0] ?? "") })
              }
              className="field mt-2 font-normal"
            >
              {PROVIDERS.map((item) => (
                <option key={item.id} value={item.id}>
                  {item.label}
                </option>
              ))}
            </select>
          </label>
          {provider.models.length > 0 && (
            <label className={LABEL}>
              Model
              <select
                value={isCustomModel ? CUSTOM_OPTION : parsed.model}
                onChange={(event) =>
                  // "Custom" clears the id so the text box starts empty.
                  edit({ model: buildModel(parsed.provider, event.target.value === CUSTOM_OPTION ? "" : event.target.value) })
                }
                className="field mt-2 font-mono font-normal"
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
                className="field mt-2 font-mono font-normal"
              />
            </label>
          )}
          <p className="text-[14px] leading-relaxed text-ink-muted">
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
            <output className="tabular-nums text-accent-fg">{draft.temperature.toFixed(1)}</output>
          </span>
          <input
            type="range"
            min="0"
            max="2"
            step="0.1"
            value={draft.temperature}
            onChange={(event) => edit({ temperature: Number(event.target.value) })}
            className="range mt-3 block"
            style={{ "--filled": `${(draft.temperature / 2) * 100}%` } as CSSProperties}
          />
          <span className="mt-1 flex justify-between text-[14px] font-normal text-ink-muted" aria-hidden>
            <span>Consistent</span>
            <span>Varied</span>
          </span>
        </label>

        <fieldset>
          <div className="mb-3 flex items-center justify-between">
            <legend className="float-left text-[15px] font-semibold text-ink">Tools</legend>
            <Link href="/mcp" className="rounded text-[14px] font-medium text-accent-fg underline underline-offset-4">
              Manage servers
            </Link>
          </div>
          {tools.length === 0 && missing.length === 0 && (
            <p className="text-[14px] leading-relaxed text-ink-muted">No tools are connected. Add a server to give agents tools.</p>
          )}
          <div className="space-y-4">
            {Object.entries(byServer).map(([server, own]) => (
              <div key={server} className="overflow-hidden rounded-xl border border-line">
                <p className="border-b border-line bg-surface-raised px-4 py-2.5 font-mono text-[13px] font-medium text-ink-soft">{server}</p>
                {own.map((tool) => (
                  <label key={tool.name} className="flex cursor-pointer items-start gap-3 border-b border-line px-4 py-3 transition-colors last:border-0 hover:bg-surface-raised">
                    <input type="checkbox" checked={draft.tools.includes(tool.name)} onChange={() => toggleTool(tool.name)} className="mt-0.5 h-5 w-5 shrink-0 accent-accent" />
                    <span className="min-w-0 flex-1">
                      <span className="block truncate font-mono text-[13px] text-ink">{toolName(tool.name)}</span>
                      {tool.description && <span className="line-clamp-2 text-[13px] leading-relaxed text-ink-muted">{tool.description}</span>}
                    </span>
                    {!tool.read_only && (
                      <span className="flex shrink-0 items-center gap-1 text-[13px] font-medium text-status-pending-fg">
                        <Hand size={14} aria-hidden />
                        Asks first
                      </span>
                    )}
                  </label>
                ))}
              </div>
            ))}
            {missing.length > 0 && (
              <div className="rounded-xl border border-status-error/40 bg-status-error-soft px-4 py-3">
                <p className="mb-2 flex items-center gap-2 text-[14px] font-medium text-status-error-fg">
                  <TriangleAlert size={16} className="shrink-0" aria-hidden />
                  Not connected any more. Uncheck these to save.
                </p>
                {missing.map((name) => (
                  <label key={name} className="flex items-center gap-3 py-1.5 font-mono text-[13px] text-ink">
                    <input type="checkbox" checked onChange={() => toggleTool(name)} className="h-5 w-5 accent-accent" />
                    {name}
                  </label>
                ))}
              </div>
            )}
          </div>
        </fieldset>
      </div>

      <footer className="flex shrink-0 flex-wrap items-center justify-end gap-2 border-t border-line px-5 py-3.5">
        <p role={error ? "alert" : "status"} className={`mr-auto min-w-0 break-words text-[14px] ${error ? "text-status-error-fg" : "text-ink-muted"}`}>
          {error || (dirty ? "Unsaved changes" : "")}
        </p>
        {dirty && (
          <button type="button" onClick={() => onDraft(null)} disabled={saving} className="btn btn-ghost">
            Discard
          </button>
        )}
        <button type="submit" disabled={!dirty || saving} className="btn btn-primary">
          {saving && <Loader2 size={15} className="animate-spin" aria-hidden />}
          Save changes
        </button>
      </footer>
    </form>
  );
}
