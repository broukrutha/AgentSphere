"use client";

import { AlertTriangle, Loader2, RefreshCcw, ShieldAlert, X } from "lucide-react";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import PageNav from "@/components/PageNav";
import { useStaggerIn } from "@/hooks/useMotion";

interface McpServer {
  name: string;
  transport: "stdio" | "http";
  command: string | null;
  args: string[];
  url: string | null;
  env_vars: string[];
  auth_env: string | null;
  enabled: boolean;
  status: string;
}

interface McpToolInfo {
  name: string;
  server: string;
  description: string;
  read_only: boolean;
}

interface FormState {
  name: string;
  transport: "stdio" | "http";
  command: string;
  args: string; // one argument per line
  url: string;
  env_vars: string; // comma-separated NAMES of env vars
  auth_env: string;
  enabled: boolean;
}

const API_BASE_URL = process.env.NEXT_PUBLIC_API_URL || "http://localhost:8000";
const SERVER_NAME_RE = /^[a-z][a-z0-9]*$/;
const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const FOCUSABLE_SELECTOR =
  'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

const BLOCKED_ENV_VARS = new Set([
  "DATABASE_URL",
  "POSTGRES_URL",
  "POSTGRES_PASSWORD",
  "PGPASSWORD",
  "GROQ_API_KEY",
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "OPENAI_API_KEY",
  "ANTHROPIC_API_KEY",
  "SECRET_KEY",
  "SESSION_SECRET",
  "JWT_SECRET",
  "AUTH_SECRET",
  "AWS_SECRET_ACCESS_KEY",
  "AWS_ACCESS_KEY_ID",
]);

const EMPTY_FORM: FormState = {
  name: "",
  transport: "stdio",
  command: "",
  args: "",
  url: "",
  env_vars: "",
  auth_env: "",
  enabled: true,
};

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

function statusClass(status: string) {
  if (status === "connected") return "status-pill--success";
  if (status.startsWith("error")) return "status-pill--error";
  return "status-pill--running";
}

function setMembership(prev: Set<string>, id: string, present: boolean): Set<string> {
  const next = new Set(prev);
  if (present) next.add(id);
  else next.delete(id);
  return next;
}

function validateEnvVarName(rawName: string): string | null {
  if (rawName.includes("=")) {
    return "Enter environment variable names only (e.g. BRAVE_API_KEY), not KEY=value pairs.";
  }
  if (!ENV_NAME_RE.test(rawName)) {
    return `"${rawName}" is not a valid environment variable name.`;
  }
  if (BLOCKED_ENV_VARS.has(rawName.toUpperCase())) {
    return `Cannot expose backend secret env var "${rawName}" to an MCP server.`;
  }
  return null;
}

function validateForm(form: FormState): string | null {
  const name = form.name.trim();
  if (!name) return "Server name is required.";
  if (name.length > 40 || !SERVER_NAME_RE.test(name)) {
    return "Server name must start with a lowercase letter and contain only lowercase letters and digits (max 40 chars).";
  }

  if (form.transport === "stdio") {
    if (!form.command.trim()) {
      return "Command is required for stdio servers.";
    }
    const envNames = form.env_vars
      .split(",")
      .map((entry) => entry.trim())
      .filter(Boolean);
    for (const envName of envNames) {
      const err = validateEnvVarName(envName);
      if (err) return err;
    }
  } else {
    const rawUrl = form.url.trim();
    if (!rawUrl) return "URL is required for http servers.";
    try {
      const parsed = new URL(rawUrl);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        return "URL must start with http:// or https://.";
      }
    } catch {
      return "Enter a valid http:// or https:// URL.";
    }
    const authEnv = form.auth_env.trim();
    if (authEnv) {
      const err = validateEnvVarName(authEnv);
      if (err) return err;
    }
  }

  return null;
}

export default function McpServersPage() {
  const [servers, setServers] = useState<McpServer[]>([]);
  const [tools, setTools] = useState<McpToolInfo[]>([]);
  const [loading, setLoading] = useState(true);
  const [toolsError, setToolsError] = useState("");
  const [form, setForm] = useState<FormState>(EMPTY_FORM);
  const [editing, setEditing] = useState(false);
  const [formError, setFormError] = useState("");
  const [banner, setBanner] = useState<{ text: string; tone: "info" | "success" | "error" } | null>(
    null
  );
  const [saving, setSaving] = useState(false);
  const [busyServers, setBusyServers] = useState<Set<string>>(() => new Set());
  const [confirmDeleteName, setConfirmDeleteName] = useState<string | null>(null);
  const [deleteError, setDeleteError] = useState("");

  const loadAbortRef = useRef<AbortController | null>(null);
  const formSessionRef = useRef(0);
  const confirmDialogRef = useRef<HTMLDivElement>(null);
  const confirmCancelRef = useRef<HTMLButtonElement>(null);
  const confirmTriggerRef = useRef<HTMLElement | null>(null);
  const pageRef = useRef<HTMLElement>(null);
  useStaggerIn(pageRef, "[data-stagger]", [servers.length]);

  const nameId = useId();
  const transportId = useId();
  const commandId = useId();
  const argsId = useId();
  const envVarsId = useId();
  const urlId = useId();
  const authEnvId = useId();
  const enabledId = useId();
  const confirmTitleId = useId();

  const load = useCallback(async () => {
    loadAbortRef.current?.abort();
    const controller = new AbortController();
    loadAbortRef.current = controller;
    setLoading(true);
    try {
      const [serversResponse, toolsResponse] = await Promise.all([
        fetch(`${API_BASE_URL}/mcp/servers`, { cache: "no-store", signal: controller.signal }),
        fetch(`${API_BASE_URL}/mcp/tools`, { cache: "no-store", signal: controller.signal }),
      ]);
      if (!serversResponse.ok) {
        throw new Error(
          await errorText(
            serversResponse,
            `Unable to load MCP servers (HTTP ${serversResponse.status}).`
          )
        );
      }
      const serversData = await serversResponse.json();
      if (controller.signal.aborted) return;
      setServers(Array.isArray(serversData.servers) ? serversData.servers : []);

      if (!toolsResponse.ok) {
        const msg = await errorText(
          toolsResponse,
          `Unable to load MCP tools (HTTP ${toolsResponse.status}).`
        );
        if (!controller.signal.aborted) {
          setTools([]);
          setToolsError(msg);
        }
      } else {
        const toolsData = await toolsResponse.json();
        if (!controller.signal.aborted) {
          setTools(Array.isArray(toolsData.tools) ? toolsData.tools : []);
          setToolsError("");
        }
      }
    } catch (error) {
      if (
        controller.signal.aborted ||
        (error instanceof DOMException && error.name === "AbortError")
      ) {
        return;
      }
      setBanner({
        text: error instanceof Error ? error.message : String(error),
        tone: "error",
      });
    } finally {
      if (loadAbortRef.current === controller) {
        loadAbortRef.current = null;
        setLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    void load();
    return () => {
      loadAbortRef.current?.abort();
    };
  }, [load]);

  const edit = (server: McpServer) => {
    formSessionRef.current += 1;
    setEditing(true);
    setFormError("");
    setForm({
      name: server.name,
      transport: server.transport,
      command: server.command ?? "",
      args: (server.args ?? []).join("\n"),
      url: server.url ?? "",
      env_vars: (server.env_vars ?? []).join(", "),
      auth_env: server.auth_env ?? "",
      enabled: server.enabled,
    });
  };

  const resetForm = useCallback(() => {
    formSessionRef.current += 1;
    setForm(EMPTY_FORM);
    setEditing(false);
    setFormError("");
  }, []);

  const closeDeleteConfirm = useCallback(() => {
    setConfirmDeleteName(null);
    setDeleteError("");
    const trigger = confirmTriggerRef.current;
    confirmTriggerRef.current = null;
    if (trigger && trigger.isConnected) {
      trigger.focus();
    }
  }, []);

  const deleteBusy = confirmDeleteName ? busyServers.has(confirmDeleteName) : false;
  useEffect(() => {
    if (!confirmDeleteName) return;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    const raf = requestAnimationFrame(() => {
      confirmCancelRef.current?.focus();
    });
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        if (!deleteBusy) {
          event.preventDefault();
          closeDeleteConfirm();
        }
        return;
      }
      if (event.key !== "Tab") return;
      const container = confirmDialogRef.current;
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
  }, [confirmDeleteName, deleteBusy, closeDeleteConfirm]);

  const handleSubmit = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (saving) return;

    const validationError = validateForm(form);
    if (validationError) {
      setFormError(validationError);
      return;
    }

    const submittedName = form.name.trim();
    if (busyServers.has(submittedName)) {
      setFormError(`An operation is already running for "${submittedName}". Please wait.`);
      return;
    }

    const session = formSessionRef.current;
    const payload =
      form.transport === "stdio"
        ? {
            name: submittedName,
            transport: "stdio" as const,
            command: form.command.trim(),
            args: form.args
              .split("\n")
              .map((arg) => arg.trim())
              .filter(Boolean),
            env_vars: form.env_vars
              .split(",")
              .map((entry) => entry.trim())
              .filter(Boolean),
            enabled: form.enabled,
          }
        : {
            name: submittedName,
            transport: "http" as const,
            url: form.url.trim(),
            auth_env: form.auth_env.trim() || null,
            enabled: form.enabled,
          };

    setSaving(true);
    setFormError("");
    setBusyServers((prev) => setMembership(prev, submittedName, true));
    setBanner({ text: `Saving and connecting ${submittedName}…`, tone: "info" });

    try {
      const response = await fetch(`${API_BASE_URL}/mcp/servers`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      if (!response.ok) {
        const msg = await errorText(
          response,
          `Unable to save MCP server (HTTP ${response.status}).`
        );
        if (formSessionRef.current === session) setFormError(msg);
        setBanner({ text: msg, tone: "error" });
        return;
      }
      const saved = await response.json();
      setBanner({
        text: `${saved.name}: ${saved.status}`,
        tone: typeof saved.status === "string" && saved.status.startsWith("error") ? "error" : "success",
      });
      if (formSessionRef.current === session) {
        resetForm();
      }
      await load();
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      if (formSessionRef.current === session) setFormError(msg);
      setBanner({ text: msg, tone: "error" });
    } finally {
      setSaving(false);
      setBusyServers((prev) => setMembership(prev, submittedName, false));
    }
  };

  const reconnect = async (name: string) => {
    if (busyServers.has(name)) return;
    setBusyServers((prev) => setMembership(prev, name, true));
    setBanner({ text: `Testing ${name}…`, tone: "info" });
    try {
      const response = await fetch(
        `${API_BASE_URL}/mcp/servers/${encodeURIComponent(name)}/reconnect`,
        { method: "POST" }
      );
      if (!response.ok) {
        setBanner({
          text: await errorText(response, `Failed to reconnect ${name} (HTTP ${response.status}).`),
          tone: "error",
        });
      } else {
        const data = await response.json();
        setBanner({
          text: `${name}: ${data.status}`,
          tone: typeof data.status === "string" && data.status.startsWith("error") ? "error" : "success",
        });
      }
      await load();
    } catch (error) {
      setBanner({
        text: error instanceof Error ? error.message : String(error),
        tone: "error",
      });
    } finally {
      setBusyServers((prev) => setMembership(prev, name, false));
    }
  };

  const requestRemove = (name: string, trigger: HTMLElement | null) => {
    if (busyServers.has(name)) return;
    confirmTriggerRef.current = trigger;
    setDeleteError("");
    setConfirmDeleteName(name);
  };

  const confirmRemove = async () => {
    if (!confirmDeleteName) return;
    const name = confirmDeleteName;
    if (busyServers.has(name)) return;
    setDeleteError("");
    setBusyServers((prev) => setMembership(prev, name, true));
    try {
      const response = await fetch(`${API_BASE_URL}/mcp/servers/${encodeURIComponent(name)}`, {
        method: "DELETE",
      });
      if (!response.ok) {
        const msg = await errorText(
          response,
          `Unable to delete ${name} (HTTP ${response.status}).`
        );
        setDeleteError(msg);
        setBanner({ text: msg, tone: "error" });
        return;
      }
      setBanner({ text: `${name} deleted`, tone: "success" });
      if (editing && form.name.trim() === name) {
        resetForm();
      }
      closeDeleteConfirm();
      await load();
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      setDeleteError(msg);
      setBanner({ text: msg, tone: "error" });
    } finally {
      setBusyServers((prev) => setMembership(prev, name, false));
    }
  };

  const toolsFor = (server: string) => tools.filter((tool) => tool.server === server);
  const trimmedName = form.name.trim();
  const duplicateNameWarning =
    !editing &&
    trimmedName.length > 0 &&
    servers.some((server) => server.name === trimmedName);
  const editTargetBusy = editing && busyServers.has(trimmedName);

  return (
    <main ref={pageRef} className="app-canvas p-5 md:p-8">
      <div className="mx-auto max-w-6xl">
        <PageNav />

        <div data-reveal="up" className="mb-8 flex flex-wrap items-end justify-between gap-4">
          <div className="max-w-3xl">
            <p className="mb-2 text-xs font-semibold uppercase tracking-[0.2em] text-accent-dim">
              Tool Integrations
            </p>
            <h1 className="text-3xl font-semibold tracking-tight text-gray-900">MCP Servers</h1>
            <p className="mt-2 text-sm text-gray-600">
              Connect Model Context Protocol servers, then assign their tools to agents on the
              Agents page. Secrets are never stored here: enter the <em>names</em> of environment
              variables set on the backend.
            </p>
          </div>
          <button
            type="button"
            disabled={loading}
            onClick={() => void load()}
            className="btn-ghost disabled:opacity-50"
          >
            <RefreshCcw size={14} className={loading ? "animate-spin" : ""} aria-hidden="true" />
            Refresh
          </button>
        </div>

        <div
          role="note"
          className="mb-4 flex items-start gap-2.5 rounded-xl border border-amber-200 bg-amber-50/80 px-4 py-3 text-xs text-[#92400e]"
        >
          <ShieldAlert size={15} className="mt-0.5 shrink-0" aria-hidden="true" />
          <p className="min-w-0 leading-relaxed">
            <strong>Security notice:</strong> <span className="font-mono">stdio</span> MCP servers
            execute local commands directly on the backend host — only register trusted commands.
            For <span className="font-mono">http</span> transport, prefer{" "}
            <span className="font-mono">https://</span> URLs so bearer tokens are encrypted in
            transit.
          </p>
        </div>

        {banner && (
          <div
            role={banner.tone === "error" ? "alert" : "status"}
            className={`glass-panel mb-4 break-words px-4 py-2.5 text-xs ${
              banner.tone === "error"
                ? "border border-red-200 !bg-red-50/80 text-[#b91c1c]"
                : banner.tone === "success"
                ? "border border-emerald-200 !bg-emerald-50/80 text-[#047857]"
                : "text-gray-700"
            }`}
          >
            {banner.text}
          </div>
        )}

        {toolsError && (
          <div
            role="alert"
            className="mb-4 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-amber-200 bg-amber-50/80 px-4 py-2.5 text-xs text-[#92400e]"
          >
            <span className="min-w-0 break-words">
              Could not load MCP tool list: {toolsError}
            </span>
            <button
              type="button"
              onClick={() => void load()}
              className="shrink-0 rounded border border-amber-300 bg-white px-2.5 py-1 text-xs font-medium text-[#92400e] hover:bg-amber-50"
            >
              Retry
            </button>
          </div>
        )}

        <div data-reveal="up" className="grid gap-6 lg:grid-cols-[1fr_380px]">
          <section aria-label="Configured MCP servers" className="space-y-3">
            {loading && servers.length === 0 ? (
              <div
                role="status"
                className="glass-panel flex items-center justify-center gap-2 p-8 text-sm text-gray-600"
              >
                <Loader2 size={16} className="animate-spin" aria-hidden="true" /> Loading servers…
              </div>
            ) : servers.length === 0 ? (
              <div className="glass-panel p-6 text-sm text-gray-600">
                No MCP servers yet. Add one using the form.
              </div>
            ) : null}

            {servers.map((server) => {
              const serverTools = toolsFor(server.name);
              const isBusy = busyServers.has(server.name);
              const endpoint =
                server.transport === "stdio"
                  ? [server.command, ...(server.args ?? [])].filter(Boolean).join(" ")
                  : server.url ?? "";

              return (
                <div key={server.name} data-stagger className="glass-panel p-5">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex min-w-0 flex-wrap items-center gap-2">
                      <h2 className="truncate font-mono text-base font-semibold text-gray-900">
                        {server.name}
                      </h2>
                      <span className="shrink-0 rounded bg-gray-100 px-1.5 py-0.5 text-[10px] font-medium uppercase text-gray-600">
                        {server.transport}
                      </span>
                      <span
                        title={server.status}
                        className={`status-pill max-w-full truncate ${statusClass(server.status)}`}
                      >
                        {server.status.length > 28
                          ? `${server.status.slice(0, 28)}…`
                          : server.status}
                      </span>
                    </div>
                    <div className="flex flex-wrap gap-1.5">
                      <button
                        type="button"
                        aria-label={`Test connection for ${server.name}`}
                        onClick={() => void reconnect(server.name)}
                        disabled={isBusy}
                        className="rounded-md border border-border bg-card px-2.5 py-1 text-[11px] font-medium text-gray-700 hover:bg-white disabled:opacity-50"
                      >
                        {isBusy ? "Working…" : "Test connection"}
                      </button>
                      <button
                        type="button"
                        aria-label={`Edit ${server.name}`}
                        onClick={() => edit(server)}
                        disabled={isBusy}
                        className="rounded-md border border-border bg-card px-2.5 py-1 text-[11px] font-medium text-gray-700 hover:bg-white disabled:opacity-50"
                      >
                        Edit
                      </button>
                      <button
                        type="button"
                        aria-label={`Delete ${server.name}`}
                        onClick={(event) => requestRemove(server.name, event.currentTarget)}
                        disabled={isBusy}
                        className="rounded-md border border-red-200 bg-red-50 px-2.5 py-1 text-[11px] font-medium text-[#b91c1c] hover:bg-red-100 disabled:opacity-50"
                      >
                        Delete
                      </button>
                    </div>
                  </div>

                  <p
                    title={endpoint || undefined}
                    className="mt-2 truncate font-mono text-xs text-gray-600"
                  >
                    {endpoint || "—"}
                  </p>

                  {server.status.startsWith("error") && (
                    <p className="mt-2 break-words text-xs text-[#b91c1c]">{server.status}</p>
                  )}

                  <div className="mt-3">
                    <div className="mb-1.5 text-[11px] font-semibold uppercase tracking-wide text-gray-600">
                      Tools ({toolsError ? "?" : serverTools.length})
                    </div>
                    {toolsError ? (
                      <p className="text-xs text-[#92400e]">
                        Tool list unavailable — could not reach /mcp/tools.
                      </p>
                    ) : serverTools.length === 0 ? (
                      <p className="text-xs text-gray-600">
                        {server.enabled
                          ? "No tools exposed (not connected?)"
                          : "Server is disabled"}
                      </p>
                    ) : (
                      <div className="flex flex-wrap gap-1.5">
                        {serverTools.map((tool) => (
                          <span
                            key={tool.name}
                            title={tool.description || undefined}
                            className={`rounded px-2 py-0.5 font-mono text-[11px] ${
                              tool.read_only
                                ? "bg-emerald-50 text-[#047857]"
                                : "bg-amber-50 text-[#92400e]"
                            }`}
                          >
                            {tool.name.split("__").slice(1).join("__")}
                            {!tool.read_only && (
                              <>
                                <span aria-hidden="true"> ⚠</span>
                                <span className="sr-only"> (needs approval)</span>
                              </>
                            )}
                          </span>
                        ))}
                      </div>
                    )}
                  </div>
                </div>
              );
            })}
          </section>

          <form onSubmit={handleSubmit} noValidate className="glass-panel h-fit p-5">
            <h2 className="mb-4 text-lg font-semibold text-gray-900">
              {editing ? `Edit ${form.name}` : "Add server"}
            </h2>

            <div>
              <label htmlFor={nameId} className="block text-sm font-medium text-gray-700">
                Name{" "}
                <span className="text-xs font-normal text-gray-600">(lowercase letters/digits)</span>
              </label>
              <input
                id={nameId}
                type="text"
                maxLength={40}
                value={form.name}
                disabled={editing || saving}
                onChange={(event) => {
                  setForm((prev) => ({ ...prev, name: event.target.value }));
                  if (formError) setFormError("");
                }}
                placeholder="brave"
                className="field mt-1.5 font-mono disabled:opacity-60"
              />
              {duplicateNameWarning && (
                <p
                  role="status"
                  className="mt-1.5 flex items-start gap-1.5 text-xs text-[#92400e]"
                >
                  <AlertTriangle size={13} className="mt-0.5 shrink-0" aria-hidden="true" />
                  <span>
                    A server named <span className="font-mono">{trimmedName}</span> already exists.
                    Saving will overwrite its configuration.
                  </span>
                </p>
              )}
            </div>

            <div className="mt-3">
              <label htmlFor={transportId} className="block text-sm font-medium text-gray-700">
                Transport
              </label>
              <select
                id={transportId}
                value={form.transport}
                disabled={saving}
                onChange={(event) => {
                  setForm((prev) => ({
                    ...prev,
                    transport: event.target.value as "stdio" | "http",
                  }));
                  if (formError) setFormError("");
                }}
                className="field mt-1.5 disabled:opacity-60"
              >
                <option value="stdio">stdio (local command)</option>
                <option value="http">http (streamable HTTP URL)</option>
              </select>
            </div>

            {form.transport === "stdio" ? (
              <>
                <div className="mt-3">
                  <label htmlFor={commandId} className="block text-sm font-medium text-gray-700">
                    Command
                  </label>
                  <input
                    id={commandId}
                    type="text"
                    value={form.command}
                    disabled={saving}
                    onChange={(event) => {
                      setForm((prev) => ({ ...prev, command: event.target.value }));
                      if (formError) setFormError("");
                    }}
                    placeholder="npx"
                    className="field mt-1.5 font-mono disabled:opacity-60"
                  />
                </div>
                <div className="mt-3">
                  <label htmlFor={argsId} className="block text-sm font-medium text-gray-700">
                    Arguments{" "}
                    <span className="text-xs font-normal text-gray-600">(one per line)</span>
                  </label>
                  <textarea
                    id={argsId}
                    value={form.args}
                    disabled={saving}
                    onChange={(event) => {
                      setForm((prev) => ({ ...prev, args: event.target.value }));
                      if (formError) setFormError("");
                    }}
                    placeholder={"-y\n@modelcontextprotocol/server-filesystem\n/path/to/sandbox"}
                    className="field mt-1.5 min-h-24 font-mono text-[12.5px] disabled:opacity-60"
                  />
                </div>
                <div className="mt-3">
                  <label htmlFor={envVarsId} className="block text-sm font-medium text-gray-700">
                    Env var names to pass{" "}
                    <span className="text-xs font-normal text-gray-600">(comma-separated)</span>
                  </label>
                  <input
                    id={envVarsId}
                    type="text"
                    value={form.env_vars}
                    disabled={saving}
                    onChange={(event) => {
                      setForm((prev) => ({ ...prev, env_vars: event.target.value }));
                      if (formError) setFormError("");
                    }}
                    placeholder="BRAVE_API_KEY"
                    className="field mt-1.5 font-mono disabled:opacity-60"
                  />
                </div>
              </>
            ) : (
              <>
                <div className="mt-3">
                  <label htmlFor={urlId} className="block text-sm font-medium text-gray-700">
                    URL
                  </label>
                  <input
                    id={urlId}
                    type="url"
                    value={form.url}
                    disabled={saving}
                    onChange={(event) => {
                      setForm((prev) => ({ ...prev, url: event.target.value }));
                      if (formError) setFormError("");
                    }}
                    placeholder="https://example.com/mcp"
                    className="field mt-1.5 font-mono disabled:opacity-60"
                  />
                </div>
                <div className="mt-3">
                  <label htmlFor={authEnvId} className="block text-sm font-medium text-gray-700">
                    Bearer token env var name{" "}
                    <span className="text-xs font-normal text-gray-600">(optional)</span>
                  </label>
                  <input
                    id={authEnvId}
                    type="text"
                    value={form.auth_env}
                    disabled={saving}
                    onChange={(event) => {
                      setForm((prev) => ({ ...prev, auth_env: event.target.value }));
                      if (formError) setFormError("");
                    }}
                    placeholder="MY_SERVER_TOKEN"
                    className="field mt-1.5 font-mono disabled:opacity-60"
                  />
                </div>
              </>
            )}

            <label
              htmlFor={enabledId}
              className="mt-4 flex cursor-pointer items-center gap-2 text-sm text-gray-700"
            >
              <input
                id={enabledId}
                type="checkbox"
                checked={form.enabled}
                disabled={saving}
                onChange={(event) => setForm((prev) => ({ ...prev, enabled: event.target.checked }))}
                className="accent-[#5b21b6]"
              />
              Enabled (connect on startup)
            </label>

            {formError && (
              <p role="alert" className="mt-3 break-words text-xs font-medium text-[#b91c1c]">
                {formError}
              </p>
            )}

            <div className="mt-5 flex flex-wrap gap-2">
              <button
                type="submit"
                disabled={saving || editTargetBusy}
                className="btn-primary disabled:opacity-50"
              >
                {saving && <Loader2 size={14} className="animate-spin" aria-hidden="true" />}
                {saving
                  ? "Saving…"
                  : editing
                  ? "Save changes"
                  : duplicateNameWarning
                  ? "Overwrite and connect"
                  : "Add and connect"}
              </button>
              {editing && (
                <button
                  type="button"
                  disabled={saving}
                  onClick={resetForm}
                  className="rounded-lg border border-border bg-card px-3 py-2 text-sm text-gray-700 hover:bg-white disabled:opacity-50"
                >
                  Cancel
                </button>
              )}
            </div>
          </form>
        </div>
      </div>

      {confirmDeleteName && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/25 p-4 backdrop-blur-md"
          onMouseDown={(event) => {
            if (event.target === event.currentTarget && !deleteBusy) closeDeleteConfirm();
          }}
          role="dialog"
          aria-modal="true"
          aria-labelledby={confirmTitleId}
        >
          <div
            ref={confirmDialogRef}
            className="glass-panel !bg-white/95 max-h-[90vh] w-full max-w-md overflow-y-auto p-6"
          >
            <div className="mb-3 flex items-start justify-between gap-3">
              <h2 id={confirmTitleId} className="text-base font-semibold text-gray-900">
                Delete MCP server?
              </h2>
              <button
                type="button"
                aria-label="Close confirmation"
                disabled={deleteBusy}
                onClick={closeDeleteConfirm}
                className="rounded-md p-1 text-gray-600 hover:bg-white/60 hover:text-gray-900 disabled:opacity-40"
              >
                <X size={15} aria-hidden="true" />
              </button>
            </div>
            <p className="text-sm text-gray-700">
              Delete MCP server{" "}
              <span className="font-mono font-semibold text-gray-900">{confirmDeleteName}</span>?
              Agents using its tools will lose access to them.
            </p>
            {deleteError && (
              <p role="alert" className="mt-3 break-words text-xs text-[#b91c1c]">
                {deleteError}
              </p>
            )}
            <div className="mt-5 flex justify-end gap-2">
              <button
                ref={confirmCancelRef}
                type="button"
                disabled={deleteBusy}
                onClick={closeDeleteConfirm}
                className="btn-ghost disabled:opacity-40"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={deleteBusy}
                onClick={() => void confirmRemove()}
                className="inline-flex items-center justify-center gap-2 rounded-[10px] bg-red-700 px-4 py-2 text-[13px] font-semibold text-white transition-colors hover:bg-red-800 disabled:opacity-60"
              >
                {deleteBusy && <Loader2 size={14} className="animate-spin" aria-hidden="true" />}
                {deleteBusy ? "Deleting…" : "Delete server"}
              </button>
            </div>
          </div>
        </div>
      )}
    </main>
  );
}