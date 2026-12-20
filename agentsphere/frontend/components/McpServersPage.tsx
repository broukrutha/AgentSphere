"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import PageNav from "@/components/PageNav";
import { useReveal, useStaggerIn } from "@/hooks/useMotion";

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

function statusClass(status: string) {
  if (status === "connected") return "status-pill--success";
  if (status.startsWith("error")) return "status-pill--error";
  return "status-pill--running";
}

export default function McpServersPage() {
  const [servers, setServers] = useState<McpServer[]>([]);
  const [tools, setTools] = useState<McpToolInfo[]>([]);
  const [form, setForm] = useState<FormState>(EMPTY_FORM);
  const [editing, setEditing] = useState(false);
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState("");
  const pageRef = useRef<HTMLElement>(null);
  useReveal(pageRef);
  useStaggerIn(pageRef, "[data-stagger]", [servers.length]);

  const load = useCallback(async () => {
    try {
      const [serversResponse, toolsResponse] = await Promise.all([
        fetch(`${API_BASE_URL}/mcp/servers`),
        fetch(`${API_BASE_URL}/mcp/tools`),
      ]);
      if (!serversResponse.ok) throw new Error(await errorText(serversResponse));
      const serversData = await serversResponse.json();
      const toolsData = toolsResponse.ok ? await toolsResponse.json() : { tools: [] };
      setServers(serversData.servers ?? []);
      setTools(toolsData.tools ?? []);
    } catch (error) {
      setMessage(error instanceof Error ? error.message : String(error));
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  const edit = (server: McpServer) => {
    setEditing(true);
    setMessage("");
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

  const resetForm = () => {
    setForm(EMPTY_FORM);
    setEditing(false);
  };

  const save = async () => {
    setBusy("save");
    setMessage("Saving and connecting...");
    try {
      const response = await fetch(`${API_BASE_URL}/mcp/servers`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: form.name.trim(),
          transport: form.transport,
          command: form.transport === "stdio" ? form.command.trim() || null : null,
          args: form.transport === "stdio"
            ? form.args.split("\n").map((arg) => arg.trim()).filter(Boolean)
            : [],
          url: form.transport === "http" ? form.url.trim() || null : null,
          env_vars: form.env_vars.split(",").map((name) => name.trim()).filter(Boolean),
          auth_env: form.auth_env.trim() || null,
          enabled: form.enabled,
        }),
      });
      if (!response.ok) {
        setMessage(await errorText(response));
        return;
      }
      const saved = await response.json();
      setMessage(`${saved.name}: ${saved.status}`);
      resetForm();
      await load();
    } catch (error) {
      setMessage(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy("");
    }
  };

  const reconnect = async (name: string) => {
    setBusy(name);
    setMessage(`Testing ${name}...`);
    try {
      const response = await fetch(
        `${API_BASE_URL}/mcp/servers/${encodeURIComponent(name)}/reconnect`,
        { method: "POST" }
      );
      if (!response.ok) {
        setMessage(await errorText(response));
      } else {
        const data = await response.json();
        setMessage(`${name}: ${data.status}`);
      }
      await load();
    } catch (error) {
      setMessage(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy("");
    }
  };

  const remove = async (name: string) => {
    if (!window.confirm(`Delete MCP server "${name}"? Agents using its tools will lose them.`)) return;
    setBusy(name);
    try {
      const response = await fetch(`${API_BASE_URL}/mcp/servers/${encodeURIComponent(name)}`, {
        method: "DELETE",
      });
      if (!response.ok) setMessage(await errorText(response));
      else setMessage(`${name} deleted`);
      await load();
    } finally {
      setBusy("");
    }
  };

  const toolsFor = (server: string) => tools.filter((tool) => tool.server === server);

  return (
    <main ref={pageRef} className="app-canvas p-5 md:p-8">
      <div className="mx-auto max-w-6xl">
        <PageNav />

        <div data-reveal="up" className="mb-8">
          <p className="mb-2 text-xs font-semibold uppercase tracking-[0.2em] text-accent">
            Tool Integrations
          </p>
          <h1 className="text-3xl font-semibold tracking-tight text-gray-900">MCP Servers</h1>
          <p className="mt-2 text-sm text-gray-500">
            Connect Model Context Protocol servers, then assign their tools to agents on the Agents
            page. Secrets are never stored here: enter the <em>names</em> of environment variables
            set on the backend.
          </p>
        </div>

        {message && (
          <div className="glass-panel mb-4 px-4 py-2.5 text-xs text-gray-700">{message}</div>
        )}

        <div data-reveal="up" className="grid gap-6 lg:grid-cols-[1fr_380px]">
          <section className="space-y-3">
            {servers.length === 0 && (
              <div className="glass-panel p-6 text-sm text-gray-500">
                No MCP servers yet. Add one using the form.
              </div>
            )}

            {servers.map((server) => {
              const serverTools = toolsFor(server.name);
              return (
                <div key={server.name} data-stagger className="glass-panel p-5">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2.5">
                      <h2 className="font-mono text-base font-semibold text-gray-900">{server.name}</h2>
                      <span className="rounded bg-gray-100 px-1.5 py-0.5 text-[10px] font-medium uppercase text-gray-600">
                        {server.transport}
                      </span>
                      <span className={`status-pill ${statusClass(server.status)}`}>
                        {server.status.length > 28 ? server.status.slice(0, 28) + "…" : server.status}
                      </span>
                    </div>
                    <div className="flex gap-1.5">
                      <button
                        onClick={() => reconnect(server.name)}
                        disabled={busy === server.name}
                        className="rounded-md border border-border bg-card px-2.5 py-1 text-[11px] font-medium text-gray-700 hover:bg-white disabled:opacity-50"
                      >
                        Test connection
                      </button>
                      <button
                        onClick={() => edit(server)}
                        className="rounded-md border border-border bg-card px-2.5 py-1 text-[11px] font-medium text-gray-700 hover:bg-white"
                      >
                        Edit
                      </button>
                      <button
                        onClick={() => remove(server.name)}
                        disabled={busy === server.name}
                        className="rounded-md border border-status-error/40 bg-status-error/10 px-2.5 py-1 text-[11px] font-medium text-status-error hover:bg-status-error/20 disabled:opacity-50"
                      >
                        Delete
                      </button>
                    </div>
                  </div>

                  <p className="mt-2 truncate font-mono text-xs text-gray-500">
                    {server.transport === "stdio"
                      ? [server.command, ...(server.args ?? [])].join(" ")
                      : server.url}
                  </p>

                  {server.status.startsWith("error") && (
                    <p className="mt-2 break-words text-xs text-red-600">{server.status}</p>
                  )}

                  <div className="mt-3">
                    <div className="mb-1.5 text-[11px] font-semibold uppercase tracking-wide text-gray-500">
                      Tools ({serverTools.length})
                    </div>
                    {serverTools.length === 0 ? (
                      <p className="text-xs text-gray-400">
                        {server.enabled ? "No tools exposed (not connected?)" : "Server is disabled"}
                      </p>
                    ) : (
                      <div className="flex flex-wrap gap-1.5">
                        {serverTools.map((tool) => (
                          <span
                            key={tool.name}
                            title={tool.description}
                            className={`rounded px-2 py-0.5 font-mono text-[11px] ${
                              tool.read_only
                                ? "bg-emerald-50 text-emerald-700"
                                : "bg-amber-50 text-amber-700"
                            }`}
                          >
                            {tool.name.split("__").slice(1).join("__")}
                            {tool.read_only ? "" : " ⚠"}
                          </span>
                        ))}
                      </div>
                    )}
                  </div>
                </div>
              );
            })}
          </section>

          <section className="glass-panel h-fit p-5">
            <h2 className="mb-4 text-lg font-semibold text-gray-900">
              {editing ? `Edit ${form.name}` : "Add server"}
            </h2>

            <label className="block text-sm font-medium text-gray-700">
              Name <span className="text-xs font-normal text-gray-400">(lowercase letters/digits)</span>
              <input
                value={form.name}
                disabled={editing}
                onChange={(event) => setForm({ ...form, name: event.target.value })}
                placeholder="brave"
                className="field mt-1.5 font-mono disabled:opacity-60"
              />
            </label>

            <label className="mt-3 block text-sm font-medium text-gray-700">
              Transport
              <select
                value={form.transport}
                onChange={(event) =>
                  setForm({ ...form, transport: event.target.value as "stdio" | "http" })
                }
                className="field mt-1.5"
              >
                <option value="stdio">stdio (local command)</option>
                <option value="http">http (streamable HTTP URL)</option>
              </select>
            </label>

            {form.transport === "stdio" ? (
              <>
                <label className="mt-3 block text-sm font-medium text-gray-700">
                  Command
                  <input
                    value={form.command}
                    onChange={(event) => setForm({ ...form, command: event.target.value })}
                    placeholder="npx"
                    className="field mt-1.5 font-mono"
                  />
                </label>
                <label className="mt-3 block text-sm font-medium text-gray-700">
                  Arguments <span className="text-xs font-normal text-gray-400">(one per line)</span>
                  <textarea
                    value={form.args}
                    onChange={(event) => setForm({ ...form, args: event.target.value })}
                    placeholder={"-y\n@modelcontextprotocol/server-filesystem\n/path/to/sandbox"}
                    className="field mt-1.5 min-h-24 font-mono text-[12.5px]"
                  />
                </label>
                <label className="mt-3 block text-sm font-medium text-gray-700">
                  Env var names to pass{" "}
                  <span className="text-xs font-normal text-gray-400">(comma-separated)</span>
                  <input
                    value={form.env_vars}
                    onChange={(event) => setForm({ ...form, env_vars: event.target.value })}
                    placeholder="BRAVE_API_KEY"
                    className="field mt-1.5 font-mono"
                  />
                </label>
              </>
            ) : (
              <>
                <label className="mt-3 block text-sm font-medium text-gray-700">
                  URL
                  <input
                    value={form.url}
                    onChange={(event) => setForm({ ...form, url: event.target.value })}
                    placeholder="https://example.com/mcp"
                    className="field mt-1.5 font-mono"
                  />
                </label>
                <label className="mt-3 block text-sm font-medium text-gray-700">
                  Bearer token env var name
                  <input
                    value={form.auth_env}
                    onChange={(event) => setForm({ ...form, auth_env: event.target.value })}
                    placeholder="MY_SERVER_TOKEN"
                    className="field mt-1.5 font-mono"
                  />
                </label>
              </>
            )}

            <label className="mt-4 flex items-center gap-2 text-sm text-gray-700">
              <input
                type="checkbox"
                checked={form.enabled}
                onChange={(event) => setForm({ ...form, enabled: event.target.checked })}
                className="accent-[#7c3aed]"
              />
              Enabled (connect on startup)
            </label>

            <div className="mt-5 flex gap-2">
              <button
                onClick={save}
                disabled={busy === "save" || !form.name.trim()}
                className="btn-primary disabled:opacity-50"
              >
                {editing ? "Save changes" : "Add and connect"}
              </button>
              {editing && (
                <button
                  onClick={resetForm}
                  className="rounded-lg border border-border bg-card px-3 py-2 text-sm text-gray-700 hover:bg-white"
                >
                  Cancel
                </button>
              )}
            </div>
          </section>
        </div>
      </div>
    </main>
  );
}