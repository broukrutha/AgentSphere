"use client";

import Link from "next/link";
import { Loader2, RefreshCcw, X } from "lucide-react";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import PageNav from "@/components/PageNav";
import { useStaggerIn } from "@/hooks/useMotion";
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
const KNOWN_PROVIDERS = new Set(PROVIDERS.map((p) => p.id));
const FOCUSABLE_SELECTOR =
  'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

// FastAPI errors look like {"detail": "..."} or Pydantic 422 arrays.
async function errorText(response: Response, fallback: string): Promise<string> {
  const raw = await response.text().catch(() => "");
  if (!raw.trim()) return fallback;
  try {
    const parsed = JSON.parse(raw);
    const detail = parsed?.detail;
    if (typeof detail === "string" && detail.trim()) return detail;
    if (Array.isArray(detail)) {
      const messages = detail
        .map((item) => {
          if (typeof item === "string") return item;
          if (item && typeof item === "object") {
            const loc = Array.isArray(item.loc)
              ? item.loc.filter((part: unknown) => part !== "body").join(".")
              : "";
            const msg = typeof item.msg === "string" ? item.msg : JSON.stringify(item);
            return loc ? `${loc}: ${msg}` : msg;
          }
          return String(item);
        })
        .filter(Boolean);
      if (messages.length > 0) return messages.join("; ");
    }
    if (detail !== undefined) return JSON.stringify(detail);
  } catch {
    // Non-JSON response body
  }
  return raw.trim() || fallback;
}

/**
 * Wraps lib/providers parseModel with explicit empty-model and unknown-prefix guards
 * so values like "groq:", "gemini:", or "openai:gpt-4o" never render as "groq:groq:".
 */
function splitDraftModel(raw: string): {
  provider: string;
  model: string;
  unknownPrefix: string | null;
} {
  const trimmed = (raw ?? "").trim();
  const colonIdx = trimmed.indexOf(":");
  if (colonIdx > 0) {
    const headRaw = trimmed.slice(0, colonIdx).trim().toLowerCase();
    const head = headRaw === "google" ? "gemini" : headRaw;
    const rest = trimmed.slice(colonIdx + 1).trim();
    if (KNOWN_PROVIDERS.has(head)) {
      const normalizedRest = head === "gemini" ? rest.replace(/^models\//, "") : rest;
      return { provider: head, model: normalizedRest, unknownPrefix: null };
    }
    return { provider: DEFAULT_PROVIDER, model: trimmed, unknownPrefix: headRaw };
  }
  if (colonIdx === 0) {
    return { provider: DEFAULT_PROVIDER, model: "", unknownPrefix: null };
  }
  const parsed = parseModel(trimmed);
  const provider = KNOWN_PROVIDERS.has(parsed.provider) ? parsed.provider : DEFAULT_PROVIDER;
  const model = parsed.model === `${provider}:` ? "" : parsed.model;
  return { provider, model, unknownPrefix: null };
}

function validateModel(
  parsed: { provider: string; model: string; unknownPrefix: string | null }
): string | null {
  if (parsed.unknownPrefix) {
    return `Unsupported provider prefix "${parsed.unknownPrefix}:". Use Groq or Gemini models only.`;
  }
  const modelId = parsed.model.trim();
  if (!modelId) {
    return "Enter a model ID before saving.";
  }
  const innerColon = modelId.indexOf(":");
  if (innerColon >= 0) {
    const prefix = modelId.slice(0, innerColon).trim().toLowerCase();
    if (prefix && !KNOWN_PROVIDERS.has(prefix) && prefix !== "google") {
      return `Unsupported provider prefix "${prefix}:". Enter a ${getProvider(parsed.provider).label} model ID only.`;
    }
    return `Enter only the model ID without a "${prefix}:" prefix.`;
  }
  return null;
}

function isAgentDirty(draft: AgentConfig | null, saved: AgentConfig | undefined): boolean {
  if (!draft || !saved) return false;
  if (draft.system_prompt !== saved.system_prompt) return true;
  if (draft.model !== saved.model) return true;
  if (draft.temperature !== saved.temperature) return true;
  if (draft.tools.length !== saved.tools.length) return true;
  const savedSet = new Set(saved.tools);
  return draft.tools.some((tool) => !savedSet.has(tool));
}

export default function AgentRegistryPage() {
  const [agents, setAgents] = useState<AgentConfig[]>([]);
  const [loadingAgents, setLoadingAgents] = useState(true);
  const [loadError, setLoadError] = useState("");
  const [selectedId, setSelectedId] = useState<string>("");
  const selectedIdRef = useRef<string>("");
  const [draft, setDraft] = useState<AgentConfig | null>(null);
  const [statusMessage, setStatusMessage] = useState("");
  const [errorMessage, setErrorMessage] = useState("");
  const [saving, setSaving] = useState(false);

  const [mcpTools, setMcpTools] = useState<McpToolInfo[]>([]);
  const [loadingTools, setLoadingTools] = useState(true);
  const [mcpToolsError, setMcpToolsError] = useState("");

  const [pendingSwitch, setPendingSwitch] = useState<AgentConfig | null>(null);
  const switchDialogRef = useRef<HTMLDivElement>(null);
  const switchCancelRef = useRef<HTMLButtonElement>(null);
  const switchTriggerRef = useRef<HTMLElement | null>(null);

  const agentsAbortRef = useRef<AbortController | null>(null);
  const toolsAbortRef = useRef<AbortController | null>(null);
  const pageRef = useRef<HTMLElement>(null);
  useStaggerIn(pageRef, "[data-stagger]", [agents.length]);

  const systemPromptId = useId();
  const providerId = useId();
  const modelSelectId = useId();
  const customModelId = useId();
  const temperatureId = useId();
  const switchTitleId = useId();

  useEffect(() => {
    selectedIdRef.current = selectedId;
  }, [selectedId]);

  const loadAgents = useCallback(async () => {
    agentsAbortRef.current?.abort();
    const controller = new AbortController();
    agentsAbortRef.current = controller;
    setLoadingAgents(true);
    setLoadError("");
    try {
      const response = await fetch(`${API_BASE_URL}/agents`, {
        cache: "no-store",
        signal: controller.signal,
      });
      if (!response.ok) {
        throw new Error(
          await errorText(response, `Unable to load agents (HTTP ${response.status}).`)
        );
      }
      const data = await response.json();
      if (controller.signal.aborted) return;
      const list: AgentConfig[] = Array.isArray(data.agents) ? data.agents : [];
      setAgents(list);
      if (list.length > 0 && !selectedIdRef.current) {
        selectedIdRef.current = list[0].id;
        setSelectedId(list[0].id);
        setDraft({ ...list[0], tools: [...(list[0].tools ?? [])] });
      } else if (list.length === 0) {
        selectedIdRef.current = "";
        setSelectedId("");
        setDraft(null);
      }
    } catch (error) {
      if (
        controller.signal.aborted ||
        (error instanceof DOMException && error.name === "AbortError")
      ) {
        return;
      }
      setLoadError(error instanceof Error ? error.message : String(error));
    } finally {
      if (agentsAbortRef.current === controller) {
        agentsAbortRef.current = null;
        setLoadingAgents(false);
      }
    }
  }, []);

  const loadMcpTools = useCallback(async () => {
    toolsAbortRef.current?.abort();
    const controller = new AbortController();
    toolsAbortRef.current = controller;
    setLoadingTools(true);
    setMcpToolsError("");
    try {
      const response = await fetch(`${API_BASE_URL}/mcp/tools`, {
        cache: "no-store",
        signal: controller.signal,
      });
      if (!response.ok) {
        throw new Error(
          await errorText(response, `Unable to load MCP tools (HTTP ${response.status}).`)
        );
      }
      const data = await response.json();
      if (controller.signal.aborted) return;
      setMcpTools(Array.isArray(data.tools) ? data.tools : []);
    } catch (error) {
      if (
        controller.signal.aborted ||
        (error instanceof DOMException && error.name === "AbortError")
      ) {
        return;
      }
      setMcpTools([]);
      setMcpToolsError(
        error instanceof Error ? error.message : "Unable to load connected MCP tools."
      );
    } finally {
      if (toolsAbortRef.current === controller) {
        toolsAbortRef.current = null;
        setLoadingTools(false);
      }
    }
  }, []);

  useEffect(() => {
    void loadAgents();
    void loadMcpTools();
    return () => {
      agentsAbortRef.current?.abort();
      toolsAbortRef.current?.abort();
    };
  }, [loadAgents, loadMcpTools]);

  const savedSelected = agents.find((agent) => agent.id === selectedId);
  const dirty = isAgentDirty(draft, savedSelected);

  const applySelectAgent = useCallback((agent: AgentConfig) => {
    selectedIdRef.current = agent.id;
    setSelectedId(agent.id);
    setDraft({ ...agent, tools: [...(agent.tools ?? [])] });
    setStatusMessage("");
    setErrorMessage("");
  }, []);

  const closeSwitchDialog = useCallback(() => {
    setPendingSwitch(null);
    const trigger = switchTriggerRef.current;
    switchTriggerRef.current = null;
    if (trigger && trigger.isConnected) {
      trigger.focus();
    }
  }, []);

  useEffect(() => {
    if (!pendingSwitch) return;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    const raf = requestAnimationFrame(() => {
      switchCancelRef.current?.focus();
    });
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        closeSwitchDialog();
        return;
      }
      if (event.key !== "Tab") return;
      const container = switchDialogRef.current;
      if (!container) return;
      const focusables = Array.from(
        container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)
      ).filter((el) => el.offsetParent !== null);
      if (focusables.length === 0) {
        event.preventDefault();
        return;
      }
      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      const active = document.activeElement;
      if (event.shiftKey) {
        if (!active || !container.contains(active) || active === first) {
          event.preventDefault();
          last.focus();
        }
      } else if (!active || !container.contains(active) || active === last) {
        event.preventDefault();
        first.focus();
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => {
      cancelAnimationFrame(raf);
      window.removeEventListener("keydown", handleKeyDown);
      document.body.style.overflow = prevOverflow;
    };
  }, [pendingSwitch, closeSwitchDialog]);

  const requestSelectAgent = (agent: AgentConfig, trigger: HTMLElement | null) => {
    if (agent.id === selectedId) return;
    if (dirty) {
      switchTriggerRef.current = trigger;
      setPendingSwitch(agent);
      return;
    }
    applySelectAgent(agent);
  };

  const confirmDiscardAndSwitch = () => {
    if (!pendingSwitch) return;
    const target = pendingSwitch;
    setPendingSwitch(null);
    switchTriggerRef.current = null;
    applySelectAgent(target);
  };

  const toolsByServer = mcpTools.reduce<Record<string, McpToolInfo[]>>((groups, tool) => {
    (groups[tool.server] ??= []).push(tool);
    return groups;
  }, {});

  // Only flag assigned tools as missing/disconnected once /mcp/tools succeeded.
  const canVerifyTools = !loadingTools && !mcpToolsError;
  const missingTools = canVerifyTools
    ? (draft?.tools ?? []).filter((name) => !mcpTools.some((tool) => tool.name === name))
    : [];

  const toggleTool = (name: string) => {
    setDraft((current) => {
      if (!current) return current;
      const has = current.tools.includes(name);
      return {
        ...current,
        tools: has ? current.tools.filter((tool) => tool !== name) : [...current.tools, name],
      };
    });
    setStatusMessage("");
    setErrorMessage("");
  };

  // --- Model picker helpers -------------------------------------------------
  const parsed = draft
    ? splitDraftModel(draft.model)
    : { provider: DEFAULT_PROVIDER, model: "", unknownPrefix: null };
  const providerInfo = getProvider(parsed.provider);
  const isCustomModel =
    Boolean(parsed.unknownPrefix) ||
    providerInfo.models.length === 0 ||
    !providerInfo.models.includes(parsed.model);

  const changeProvider = (provider: string) => {
    const info = getProvider(provider);
    // Jump to the provider's first suggested model; custom-only providers start empty.
    setDraft((current) =>
      current ? { ...current, model: buildModel(provider, info.models[0] ?? "") } : current
    );
    setStatusMessage("");
    setErrorMessage("");
  };

  const changeModelChoice = (choice: string) => {
    // Selecting "Custom" clears the id so the text box appears empty and ready.
    setDraft((current) =>
      current
        ? { ...current, model: buildModel(parsed.provider, choice === CUSTOM_OPTION ? "" : choice) }
        : current
    );
    setStatusMessage("");
    setErrorMessage("");
  };

  const changeCustomModel = (value: string) => {
    setDraft((current) =>
      current ? { ...current, model: buildModel(parsed.provider, value) } : current
    );
    setStatusMessage("");
    setErrorMessage("");
  };

  const storedPreview = parsed.unknownPrefix
    ? draft?.model ?? ""
    : parsed.model.trim()
    ? buildModel(parsed.provider, parsed.model)
    : "— enter a model ID";

  const save = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!draft || saving) return;

    const targetId = draft.id;
    const currentParsed = splitDraftModel(draft.model);

    if (!draft.system_prompt.trim()) {
      setStatusMessage("");
      setErrorMessage("System prompt cannot be empty.");
      return;
    }

    const modelError = validateModel(currentParsed);
    if (modelError) {
      setStatusMessage("");
      setErrorMessage(modelError);
      return;
    }

    setSaving(true);
    setStatusMessage("Saving…");
    setErrorMessage("");

    try {
      const response = await fetch(`${API_BASE_URL}/agents/${encodeURIComponent(targetId)}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          system_prompt: draft.system_prompt,
          model: buildModel(currentParsed.provider, currentParsed.model),
          temperature: draft.temperature,
          tools: draft.tools,
        }),
      });
      if (!response.ok) {
        const message = await errorText(
          response,
          `Failed to save agent configuration (HTTP ${response.status}).`
        );
        if (selectedIdRef.current === targetId) {
          setStatusMessage("");
          setErrorMessage(message);
        }
        return;
      }
      const saved: AgentConfig = await response.json();
      setAgents((current) => current.map((agent) => (agent.id === saved.id ? saved : agent)));
      if (selectedIdRef.current === targetId) {
        setDraft({ ...saved, tools: [...(saved.tools ?? [])] });
        setStatusMessage("Saved");
      }
    } catch (error) {
      if (selectedIdRef.current === targetId) {
        setStatusMessage("");
        setErrorMessage(
          error instanceof Error ? error.message : "Failed to save agent configuration."
        );
      }
    } finally {
      setSaving(false);
    }
  };

  return (
    <main ref={pageRef} className="app-canvas p-5 md:p-8">
      <div className="mx-auto max-w-6xl">
        <PageNav />

        <div data-reveal="up" className="mb-8">
          <p className="mb-2 text-xs font-semibold uppercase tracking-[0.2em] text-accent-dim">
            Specialist Management
          </p>
          <h1 className="text-3xl font-semibold tracking-tight text-gray-900">Agent Registry</h1>
          <p className="mt-2 text-sm text-gray-600">
            Configure the instructions and runtime parameters used by the next workflow run.
          </p>
        </div>

        {loadError && (
          <div
            role="alert"
            className="glass-panel mb-6 flex flex-wrap items-center justify-between gap-3 border border-red-200 !bg-red-50/80 px-5 py-4 text-sm text-red-700"
          >
            <span className="min-w-0 break-words">{loadError}</span>
            <button
              type="button"
              onClick={() => void loadAgents()}
              className="inline-flex shrink-0 items-center gap-1.5 rounded-md border border-red-300 bg-white px-3 py-1.5 text-xs font-medium text-red-700 hover:bg-red-50"
            >
              <RefreshCcw size={13} aria-hidden="true" /> Retry
            </button>
          </div>
        )}

        {loadingAgents && agents.length === 0 ? (
          <div
            role="status"
            className="glass-panel flex items-center justify-center gap-2 p-12 text-sm text-gray-600"
          >
            <Loader2 size={16} className="animate-spin" aria-hidden="true" /> Loading agents…
          </div>
        ) : !loadError && agents.length === 0 ? (
          <div className="glass-panel p-12 text-center text-sm text-gray-600">
            No enabled agents were found in the registry.
          </div>
        ) : (
          <div data-reveal="up" className="grid gap-6 lg:grid-cols-[280px_1fr]">
            <section aria-label="Agents" className="space-y-2">
              {agents.map((agent) => {
                const isSelected = selectedId === agent.id;
                return (
                  <button
                    key={agent.id}
                    type="button"
                    aria-pressed={isSelected}
                    data-stagger
                    onClick={(event) => requestSelectAgent(agent, event.currentTarget)}
                    className={`node-card w-full p-4 text-left ${
                      isSelected ? "node-card--active" : ""
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-sm font-medium capitalize text-gray-900">
                        {agent.id.replaceAll("_", " ")}
                      </span>
                      {isSelected && dirty && (
                        <span className="shrink-0 rounded bg-amber-100 px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-[#92400e]">
                          Unsaved
                        </span>
                      )}
                    </div>
                    <div className="mt-1 truncate font-mono text-xs text-gray-600">
                      {agent.model}
                    </div>
                  </button>
                );
              })}
            </section>

            {draft && (
              <form onSubmit={save} noValidate className="glass-panel p-6">
                <div className="mb-5 flex flex-wrap items-center justify-between gap-2">
                  <h2 className="text-xl font-semibold capitalize text-gray-900">
                    {draft.id.replaceAll("_", " ")}
                  </h2>
                  <div className="flex items-center gap-2">
                    {dirty && !statusMessage && (
                      <span
                        role="status"
                        className="status-pill status-pill--warning"
                      >
                        Unsaved changes
                      </span>
                    )}
                    {statusMessage && (
                      <span
                        role="status"
                        className={`status-pill ${
                          statusMessage === "Saved"
                            ? "status-pill--success"
                            : "status-pill--running"
                        }`}
                      >
                        {statusMessage}
                      </span>
                    )}
                  </div>
                </div>

                <div>
                  <label htmlFor={systemPromptId} className="block text-sm font-medium text-gray-700">
                    System prompt
                  </label>
                  <textarea
                    id={systemPromptId}
                    value={draft.system_prompt}
                    onChange={(event) => {
                      const value = event.target.value;
                      setDraft((current) => (current ? { ...current, system_prompt: value } : current));
                      setStatusMessage("");
                      setErrorMessage("");
                    }}
                    className="field mt-2 min-h-48 font-mono text-[12.5px]"
                  />
                </div>

                <div className="mt-5 grid gap-4 md:grid-cols-2">
                  <div className="space-y-3">
                    <div>
                      <label htmlFor={providerId} className="block text-sm font-medium text-gray-700">
                        Provider
                      </label>
                      <select
                        id={providerId}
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
                    </div>

                    {providerInfo.models.length > 0 && (
                      <div>
                        <label htmlFor={modelSelectId} className="block text-sm font-medium text-gray-700">
                          LLM model
                        </label>
                        <select
                          id={modelSelectId}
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
                      </div>
                    )}

                    {isCustomModel && (
                      <div>
                        <label htmlFor={customModelId} className="block text-sm font-medium text-gray-700">
                          {providerInfo.models.length > 0 ? "Custom model ID" : "LLM model"}
                        </label>
                        <input
                          id={customModelId}
                          type="text"
                          value={parsed.model}
                          onChange={(event) => changeCustomModel(event.target.value)}
                          placeholder="Exact model ID from the provider"
                          className="field mt-2 font-mono"
                        />
                      </div>
                    )}

                    <p className="text-xs text-gray-600">
                      {providerInfo.keyEnv
                        ? `Needs ${providerInfo.keyEnv} in backend/.env. `
                        : "No API key needed. "}
                      {providerInfo.note}
                    </p>
                    <p className="font-mono text-[11px] text-gray-600">
                      Stored as: {storedPreview}
                    </p>
                  </div>

                  <div>
                    <label htmlFor={temperatureId} className="block text-sm font-medium text-gray-700">
                      Temperature{" "}
                      <span className="font-mono tabular-nums text-accent-dim">
                        ({draft.temperature})
                      </span>
                    </label>
                    <input
                      id={temperatureId}
                      type="range"
                      min="0"
                      max="2"
                      step="0.1"
                      value={draft.temperature}
                      onChange={(event) => {
                        const value = Number(event.target.value);
                        setDraft((current) =>
                          current ? { ...current, temperature: value } : current
                        );
                        setStatusMessage("");
                        setErrorMessage("");
                      }}
                      className="mt-4 w-full accent-[#5b21b6]"
                    />
                  </div>
                </div>

                <div className="mt-5">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="text-sm font-medium text-gray-700">Assigned tools (MCP)</span>
                    <Link href="/mcp" className="text-xs font-medium text-accent-dim hover:underline">
                      Manage MCP servers
                    </Link>
                  </div>

                  {mcpToolsError && (
                    <div
                      role="alert"
                      className="mt-2 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-200 bg-amber-50/80 px-3 py-2 text-xs text-[#92400e]"
                    >
                      <span className="min-w-0 break-words">
                        Could not load connected MCP tools: {mcpToolsError}
                      </span>
                      <button
                        type="button"
                        onClick={() => void loadMcpTools()}
                        className="shrink-0 rounded border border-amber-300 bg-white px-2 py-0.5 text-xs font-medium text-[#92400e] hover:bg-amber-50"
                      >
                        Retry
                      </button>
                    </div>
                  )}

                  {loadingTools && (
                    <p role="status" className="mt-2 flex items-center gap-1.5 text-xs text-gray-600">
                      <Loader2 size={12} className="animate-spin" aria-hidden="true" /> Loading MCP tools…
                    </p>
                  )}

                  {!loadingTools &&
                    !mcpToolsError &&
                    Object.keys(toolsByServer).length === 0 &&
                    missingTools.length === 0 && (
                      <p className="mt-2 text-xs text-gray-600">
                        No MCP tools are connected yet. Add a server on the MCP page first.
                      </p>
                    )}

                  <div className="mt-2 space-y-3">
                    {Object.entries(toolsByServer).map(([server, tools]) => (
                      <div key={server} className="rounded-lg border border-white/50 bg-white/40 p-3">
                        <div className="mb-2 font-mono text-xs font-semibold text-gray-700">
                          {server}
                        </div>
                        <div className="grid gap-2 sm:grid-cols-2">
                          {tools.map((tool) => {
                            const shortName = tool.name.split("__").slice(1).join("__");
                            const descId = `tool-desc-${tool.name}`;
                            return (
                              <label
                                key={tool.name}
                                className="flex min-w-0 cursor-pointer items-start gap-2 rounded-md p-1 text-[12.5px] text-gray-800 hover:bg-white/50"
                              >
                                <input
                                  type="checkbox"
                                  checked={draft.tools.includes(tool.name)}
                                  onChange={() => toggleTool(tool.name)}
                                  aria-describedby={tool.description ? descId : undefined}
                                  className="mt-0.5 shrink-0 accent-[#5b21b6]"
                                />
                                <span className="min-w-0 flex-1">
                                  <span className="flex min-w-0 flex-wrap items-center gap-1.5">
                                    <span className="truncate font-mono" title={shortName}>
                                      {shortName}
                                    </span>
                                    <span
                                      className={`shrink-0 rounded px-1.5 py-0.5 text-[9.5px] font-medium uppercase tracking-wide ${
                                        tool.read_only
                                          ? "bg-emerald-100 text-[#047857]"
                                          : "bg-amber-100 text-[#92400e]"
                                      }`}
                                    >
                                      {tool.read_only ? "read-only" : "needs approval"}
                                    </span>
                                  </span>
                                  {tool.description && (
                                    <span
                                      id={descId}
                                      className="mt-0.5 block line-clamp-2 text-[11px] leading-snug text-gray-600"
                                    >
                                      {tool.description}
                                    </span>
                                  )}
                                </span>
                              </label>
                            );
                          })}
                        </div>
                      </div>
                    ))}

                    {!canVerifyTools && draft.tools.length > 0 && (
                      <div className="rounded-lg border border-border bg-white/50 p-3">
                        <div className="mb-2 text-xs font-semibold text-gray-700">
                          Currently assigned tools (availability not verified)
                        </div>
                        <div className="space-y-1">
                          {draft.tools.map((name) => (
                            <label
                              key={name}
                              className="flex min-w-0 items-center gap-2 text-[12.5px] text-gray-800"
                            >
                              <input
                                type="checkbox"
                                checked
                                onChange={() => toggleTool(name)}
                                className="shrink-0 accent-[#5b21b6]"
                              />
                              <span className="truncate font-mono">{name}</span>
                            </label>
                          ))}
                        </div>
                      </div>
                    )}

                    {missingTools.length > 0 && (
                      <div className="rounded-lg border border-red-200 bg-red-50/70 p-3">
                        <div className="mb-2 text-xs font-semibold text-[#b91c1c]">
                          Assigned but not connected (uncheck to remove, or saving will fail)
                        </div>
                        <div className="space-y-1">
                          {missingTools.map((name) => (
                            <label
                              key={name}
                              className="flex min-w-0 items-center gap-2 text-[12.5px] text-[#b91c1c]"
                            >
                              <input
                                type="checkbox"
                                checked
                                onChange={() => toggleTool(name)}
                                className="shrink-0 accent-[#5b21b6]"
                              />
                              <span className="truncate font-mono">{name}</span>
                            </label>
                          ))}
                        </div>
                      </div>
                    )}
                  </div>
                </div>

                {errorMessage && (
                  <p role="alert" className="mt-4 break-words text-xs font-medium text-[#b91c1c]">
                    {errorMessage}
                  </p>
                )}

                <button
                  type="submit"
                  disabled={saving}
                  className="btn-primary mt-6 disabled:opacity-60"
                >
                  {saving && <Loader2 size={14} className="animate-spin" aria-hidden="true" />}
                  {saving ? "Saving…" : "Save agent configuration"}
                </button>
              </form>
            )}
          </div>
        )}
      </div>

      {pendingSwitch && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/25 p-4 backdrop-blur-md"
          onMouseDown={(event) => {
            if (event.target === event.currentTarget) closeSwitchDialog();
          }}
          role="dialog"
          aria-modal="true"
          aria-labelledby={switchTitleId}
        >
          <div
            ref={switchDialogRef}
            className="glass-panel !bg-white/95 max-h-[90vh] w-full max-w-md overflow-y-auto p-6"
          >
            <div className="mb-3 flex items-start justify-between gap-3">
              <h2 id={switchTitleId} className="text-base font-semibold text-gray-900">
                Discard unsaved changes?
              </h2>
              <button
                type="button"
                aria-label="Close confirmation"
                onClick={closeSwitchDialog}
                className="rounded-md p-1 text-gray-600 hover:bg-white/60 hover:text-gray-900"
              >
                <X size={15} aria-hidden="true" />
              </button>
            </div>
            <p className="text-sm text-gray-700">
              You have unsaved changes to{" "}
              <span className="font-semibold capitalize text-gray-900">
                {draft?.id.replaceAll("_", " ")}
              </span>
              . Switching to{" "}
              <span className="font-semibold capitalize text-gray-900">
                {pendingSwitch.id.replaceAll("_", " ")}
              </span>{" "}
              will discard them.
            </p>
            <div className="mt-5 flex justify-end gap-2">
              <button
                ref={switchCancelRef}
                type="button"
                onClick={closeSwitchDialog}
                className="btn-ghost"
              >
                Keep editing
              </button>
              <button
                type="button"
                onClick={confirmDiscardAndSwitch}
                className="inline-flex items-center justify-center rounded-[10px] bg-red-700 px-4 py-2 text-[13px] font-semibold text-white transition-colors hover:bg-red-800"
              >
                Discard changes
              </button>
            </div>
          </div>
        </div>
      )}
    </main>
  );
}