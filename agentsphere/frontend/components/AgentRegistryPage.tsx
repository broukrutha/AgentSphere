"use client";
import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import PageNav from "@/components/PageNav";
import { useReveal, useStaggerIn } from "@/hooks/useMotion";
import { DEFAULT_PROVIDER, PROVIDERS, buildModel, getProvider, parseModel } from "@/lib/providers";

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

const API_BASE_URL = process.env.NEXT_PUBLIC_API_URL || "http://localhost:8000";
const CUSTOM_OPTION = "__custom__";

// FastAPI errors look like {"detail": "..."}; show just the message.
async function errorText(response: Response): Promise<string> {
  const raw = await response.text();
  try {
    const parsed = JSON.parse(raw);
    if (typeof parsed.detail === "string") return parsed.detail;
    return JSON.stringify(parsed.detail ?? parsed);
  } catch {
    return raw;
  }
}

export default function AgentRegistryPage() {
  const [agents, setAgents] = useState<AgentConfig[]>([]);
  const [selectedId, setSelectedId] = useState<string>("");
  const [draft, setDraft] = useState<AgentConfig | null>(null);
  const [status, setStatus] = useState("");
  const [mcpTools, setMcpTools] = useState<McpToolInfo[]>([]);
  const pageRef = useRef<HTMLElement>(null);
  useReveal(pageRef);
  useStaggerIn(pageRef, "[data-stagger]", [agents.length]);

  useEffect(() => {
    fetch(`${API_BASE_URL}/agents`)
      .then(async (response) => {
        if (!response.ok) throw new Error(await response.text());
        return response.json();
      })
      .then((data) => {
        setAgents(data.agents);
        if (data.agents[0]) {
          setSelectedId(data.agents[0].id);
          setDraft(data.agents[0]);
        }
      })
      .catch((error) => setStatus(error instanceof Error ? error.message : String(error)));
  }, []);

  useEffect(() => {
    fetch(`${API_BASE_URL}/mcp/tools`)
      .then((response) => (response.ok ? response.json() : { tools: [] }))
      .then((data) => setMcpTools(data.tools ?? []))
      .catch(() => setMcpTools([]));
  }, []);

  const toolsByServer = mcpTools.reduce<Record<string, McpToolInfo[]>>((groups, tool) => {
    (groups[tool.server] ??= []).push(tool);
    return groups;
  }, {});

  // Tools saved on the agent that no connected server exposes right now.
  const missingTools = (draft?.tools ?? []).filter(
    (name) => !mcpTools.some((tool) => tool.name === name)
  );

  const toggleTool = (name: string) => {
    if (!draft) return;
    const has = draft.tools.includes(name);
    setDraft({
      ...draft,
      tools: has ? draft.tools.filter((tool) => tool !== name) : [...draft.tools, name],
    });
  };

  const selectAgent = (agent: AgentConfig) => {
    setSelectedId(agent.id);
    setDraft({ ...agent });
    setStatus("");
  };

  // --- Model picker helpers -------------------------------------------------
  const parsed = draft ? parseModel(draft.model) : { provider: DEFAULT_PROVIDER, model: "" };
  const providerInfo = getProvider(parsed.provider);
  const isCustomModel = !providerInfo.models.includes(parsed.model);

  const changeProvider = (providerId: string) => {
    if (!draft) return;
    const info = getProvider(providerId);
    // Jump to the provider's first suggested model; custom-only providers start empty.
    setDraft({ ...draft, model: buildModel(providerId, info.models[0] ?? "") });
  };

  const changeModelChoice = (choice: string) => {
    if (!draft) return;
    // Selecting "Custom" clears the id so the text box appears empty and ready.
    setDraft({ ...draft, model: buildModel(parsed.provider, choice === CUSTOM_OPTION ? "" : choice) });
  };

  const changeCustomModel = (value: string) => {
    if (!draft) return;
    setDraft({ ...draft, model: buildModel(parsed.provider, value) });
  };

  const save = async () => {
    if (!draft) return;
    if (!parsed.model.trim()) {
      setStatus("Enter a model ID before saving.");
      return;
    }
    setStatus("Saving...");
    const response = await fetch(`${API_BASE_URL}/agents/${encodeURIComponent(draft.id)}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        system_prompt: draft.system_prompt,
        model: buildModel(parsed.provider, parsed.model),
        temperature: draft.temperature,
        tools: draft.tools,
      }),
    });
    if (!response.ok) {
      setStatus(await errorText(response));
      return;
    }
    const saved = await response.json();
    setAgents((current) => current.map((agent) => (agent.id === saved.id ? saved : agent)));
    setDraft(saved);
    setStatus("Saved");
  };

  return (
    <main ref={pageRef} className="app-canvas p-5 md:p-8">
      <div className="mx-auto max-w-6xl">
        <PageNav />

        <div data-reveal="up" className="mb-8">
          <p className="mb-2 text-xs font-semibold uppercase tracking-[0.2em] text-accent">
            Specialist Management
          </p>
          <h1 className="text-3xl font-semibold tracking-tight text-gray-900">Agent Registry</h1>
          <p className="mt-2 text-sm text-gray-500">
            Configure the instructions and runtime parameters used by the next workflow run.
          </p>
        </div>

        <div data-reveal="up" className="grid gap-6 lg:grid-cols-[280px_1fr]">
          <section className="space-y-2">
            {agents.map((agent) => (
              <button
                key={agent.id}
                data-stagger
                onClick={() => selectAgent(agent)}
                className={`node-card w-full p-4 text-left ${
                  selectedId === agent.id ? "node-card--active" : ""
                }`}
              >
                <div className="text-sm font-medium capitalize text-gray-900">
                  {agent.id.replaceAll("_", " ")}
                </div>
                <div className="mt-1 truncate font-mono text-xs text-gray-500">{agent.model}</div>
              </button>
            ))}
          </section>

          {draft && (
            <section className="glass-panel p-6">
              <div className="mb-5 flex items-center justify-between">
                <h2 className="text-xl font-semibold capitalize text-gray-900">
                  {draft.id.replaceAll("_", " ")}
                </h2>
                {status && (
                  <span
                    className={`status-pill ${
                      status === "Saved"
                        ? "status-pill--success"
                        : status === "Saving..."
                        ? "status-pill--running"
                        : "status-pill--error"
                    }`}
                  >
                    {status.length > 40 ? "Error" : status}
                  </span>
                )}
              </div>

              <label className="block text-sm font-medium text-gray-700">
                System prompt
                <textarea
                  value={draft.system_prompt}
                  onChange={(event) => setDraft({ ...draft, system_prompt: event.target.value })}
                  className="field mt-2 min-h-48 font-mono text-[12.5px]"
                />
              </label>

              <div className="mt-5 grid gap-4 md:grid-cols-2">
                <div className="space-y-3">
                  <label className="block text-sm font-medium text-gray-700">
                    Provider
                    <select
                      value={parsed.provider}
                      onChange={(event) => changeProvider(event.target.value)}
                      className="field mt-2"
                    >
                      {PROVIDERS.map((provider) => (
                        <option key={provider.id} value={provider.id}>
                          {provider.label}
                        </option>
                      ))}
                    </select>
                  </label>

                  <label className="block text-sm font-medium text-gray-700">
                    LLM model
                    {providerInfo.models.length > 0 && (
                      <select
                        value={isCustomModel ? CUSTOM_OPTION : parsed.model}
                        onChange={(event) => changeModelChoice(event.target.value)}
                        className="field mt-2 font-mono"
                      >
                        {providerInfo.models.map((model) => (
                          <option key={model} value={model}>
                            {model}
                          </option>
                        ))}
                        <option value={CUSTOM_OPTION}>Custom model ID…</option>
                      </select>
                    )}
                    {(isCustomModel || providerInfo.models.length === 0) && (
                      <input
                        value={parsed.model}
                        onChange={(event) => changeCustomModel(event.target.value)}
                        placeholder="Exact model ID from the provider"
                        className="field mt-2 font-mono"
                      />
                    )}
                  </label>

                  <p className="text-xs text-gray-500">
                    {providerInfo.keyEnv
                      ? `Needs ${providerInfo.keyEnv} in backend/.env. `
                      : "No API key needed. "}
                    {providerInfo.note}
                  </p>
                  <p className="font-mono text-[11px] text-gray-400">
                    Stored as: {buildModel(parsed.provider, parsed.model)}
                  </p>
                </div>

                <label className="text-sm font-medium text-gray-700">
                  Temperature{" "}
                  <span className="font-mono text-accent">({draft.temperature})</span>
                  <input
                    type="range"
                    min="0"
                    max="2"
                    step="0.1"
                    value={draft.temperature}
                    onChange={(event) =>
                      setDraft({ ...draft, temperature: Number(event.target.value) })
                    }
                    className="mt-4 w-full accent-[#7c3aed]"
                  />
                </label>
              </div>

              <div className="mt-5">
                <div className="flex items-center justify-between">
                  <span className="text-sm font-medium text-gray-700">Assigned tools (MCP)</span>
                  <Link href="/mcp" className="text-xs font-medium text-accent hover:underline">
                    Manage MCP servers
                  </Link>
                </div>

                {Object.keys(toolsByServer).length === 0 && missingTools.length === 0 && (
                  <p className="mt-2 text-xs text-gray-500">
                    No MCP tools are connected yet. Add a server on the MCP page first.
                  </p>
                )}

                <div className="mt-2 space-y-3">
                  {Object.entries(toolsByServer).map(([server, tools]) => (
                    <div key={server} className="rounded-lg border border-white/50 bg-white/40 p-3">
                      <div className="mb-2 font-mono text-xs font-semibold text-gray-700">{server}</div>
                      <div className="grid gap-1.5 sm:grid-cols-2">
                        {tools.map((tool) => (
                          <label
                            key={tool.name}
                            title={tool.description}
                            className="flex cursor-pointer items-start gap-2 text-[12.5px] text-gray-800"
                          >
                            <input
                              type="checkbox"
                              checked={draft.tools.includes(tool.name)}
                              onChange={() => toggleTool(tool.name)}
                              className="mt-0.5 accent-[#7c3aed]"
                            />
                            <span className="min-w-0 flex-1 truncate font-mono">
                              {tool.name.split("__").slice(1).join("__")}
                            </span>
                            <span
                              className={`shrink-0 rounded px-1.5 py-0.5 text-[9.5px] font-medium uppercase tracking-wide ${
                                tool.read_only
                                  ? "bg-emerald-100 text-emerald-700"
                                  : "bg-amber-100 text-amber-700"
                              }`}
                            >
                              {tool.read_only ? "read-only" : "needs approval"}
                            </span>
                          </label>
                        ))}
                      </div>
                    </div>
                  ))}

                  {missingTools.length > 0 && (
                    <div className="rounded-lg border border-red-200 bg-red-50/60 p-3">
                      <div className="mb-2 text-xs font-semibold text-red-700">
                        Assigned but not connected (uncheck to remove, or saving will fail)
                      </div>
                      {missingTools.map((name) => (
                        <label key={name} className="flex items-center gap-2 text-[12.5px] text-red-800">
                          <input
                            type="checkbox"
                            checked
                            onChange={() => toggleTool(name)}
                            className="accent-[#7c3aed]"
                          />
                          <span className="font-mono">{name}</span>
                        </label>
                      ))}
                    </div>
                  )}
                </div>
              </div>

              <button onClick={save} className="btn-primary mt-6">
                Save agent configuration
              </button>
              {status && status !== "Saved" && status !== "Saving..." && (
                <p className="mt-3 text-xs text-red-600">{status}</p>
              )}
            </section>
          )}
        </div>
      </div>
    </main>
  );
}