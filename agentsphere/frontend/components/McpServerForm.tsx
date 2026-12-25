"use client";

import { useEffect, useState } from "react";
import { Loader2, Plug } from "lucide-react";
import Dialog from "@/components/Dialog";
import { fetchJson, reasonOf } from "@/lib/api";

export interface McpServer {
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

function formOf(server: McpServer | null): FormState {
  return {
    name: server?.name ?? "",
    transport: server?.transport ?? "stdio",
    command: server?.command ?? "",
    args: (server?.args ?? []).join("\n"),
    url: server?.url ?? "",
    env_vars: (server?.env_vars ?? []).join(", "),
    auth_env: server?.auth_env ?? "",
    enabled: server?.enabled ?? true,
  };
}

interface McpServerFormProps {
  open: boolean;
  /** The server to change, or null to add one. */
  server: McpServer | null;
  onClose: () => void;
  onSaved: (saved: McpServer) => void;
}

const LABEL = "block text-[13px] font-medium text-ink";
const HINT = "mt-1 block text-xs font-normal text-ink-muted";

export default function McpServerForm({ open, server, onClose, onSaved }: McpServerFormProps) {
  const [form, setForm] = useState<FormState>(() => formOf(server));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const editing = server !== null;

  useEffect(() => {
    if (!open) return;
    setForm(formOf(server));
    setError("");
  }, [open, server]);

  const set = (patch: Partial<FormState>) => setForm((now) => ({ ...now, ...patch }));

  const save = async (event: React.FormEvent) => {
    event.preventDefault();
    const stdio = form.transport === "stdio";
    if (!form.name.trim()) return setError("Enter a name for the server.");
    if (stdio && !form.command.trim()) return setError("Enter the command that starts the server.");
    if (!stdio && !form.url.trim()) return setError("Enter the server's URL.");
    setSaving(true);
    setError("");
    try {
      const saved = await fetchJson<McpServer>("/mcp/servers", "Unable to save the server", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: form.name.trim(),
          transport: form.transport,
          command: stdio ? form.command.trim() || null : null,
          args: stdio ? form.args.split("\n").map((arg) => arg.trim()).filter(Boolean) : [],
          url: stdio ? null : form.url.trim() || null,
          env_vars: form.env_vars.split(",").map((name) => name.trim()).filter(Boolean),
          auth_env: form.auth_env.trim() || null,
          enabled: form.enabled,
        }),
      });
      onSaved(saved);
      onClose();
    } catch (err) {
      setError(reasonOf(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog
      open={open}
      onClose={onClose}
      title={editing ? `Edit ${server.name}` : "Add MCP server"}
      description="Enter the names of secrets set on the backend, never their values."
      icon={Plug}
      locked={saving}
      className="max-w-lg"
    >
      <form onSubmit={(event) => void save(event)} noValidate className="p-5">
        <fieldset disabled={saving} className="space-y-4">
          <div className="grid gap-4 sm:grid-cols-2">
            <label className={LABEL}>
              Name
              <input
                data-autofocus={editing ? undefined : true}
                value={form.name}
                disabled={editing}
                onChange={(event) => set({ name: event.target.value })}
                placeholder="brave"
                autoComplete="off"
                className="field mt-1.5 font-mono font-normal"
              />
              <span className={HINT}>Lowercase letters and digits</span>
            </label>
            <label className={LABEL}>
              Connection
              <select
                value={form.transport}
                onChange={(event) => set({ transport: event.target.value as "stdio" | "http" })}
                className="field mt-1.5 font-normal"
              >
                <option value="stdio">Local command (stdio)</option>
                <option value="http">URL (streamable HTTP)</option>
              </select>
            </label>
          </div>

          {form.transport === "stdio" ? (
            <>
              <label className={LABEL}>
                Command
                <input
                  value={form.command}
                  onChange={(event) => set({ command: event.target.value })}
                  placeholder="npx"
                  autoComplete="off"
                  className="field mt-1.5 font-mono font-normal"
                />
              </label>
              <label className={LABEL}>
                Arguments
                <textarea
                  value={form.args}
                  onChange={(event) => set({ args: event.target.value })}
                  placeholder={"-y\n@modelcontextprotocol/server-filesystem\n/path/to/sandbox"}
                  className="field mt-1.5 min-h-24 font-mono text-[12.5px] font-normal"
                />
                <span className={HINT}>One per line</span>
              </label>
              <label className={LABEL}>
                Environment variables to pass
                <input
                  value={form.env_vars}
                  onChange={(event) => set({ env_vars: event.target.value })}
                  placeholder="BRAVE_API_KEY"
                  autoComplete="off"
                  className="field mt-1.5 font-mono font-normal"
                />
                <span className={HINT}>Names only, separated by commas</span>
              </label>
            </>
          ) : (
            <>
              <label className={LABEL}>
                URL
                <input
                  type="url"
                  value={form.url}
                  onChange={(event) => set({ url: event.target.value })}
                  placeholder="https://example.com/mcp"
                  autoComplete="off"
                  className="field mt-1.5 font-mono font-normal"
                />
              </label>
              <label className={LABEL}>
                Bearer token variable
                <input
                  value={form.auth_env}
                  onChange={(event) => set({ auth_env: event.target.value })}
                  placeholder="MY_SERVER_TOKEN"
                  autoComplete="off"
                  className="field mt-1.5 font-mono font-normal"
                />
                <span className={HINT}>Name of the backend variable that holds the token</span>
              </label>
            </>
          )}

          <label className="flex cursor-pointer items-center gap-2.5 text-[13px] text-ink">
            <input
              type="checkbox"
              checked={form.enabled}
              onChange={(event) => set({ enabled: event.target.checked })}
              className="h-4 w-4 accent-accent"
            />
            Connect when the backend starts
          </label>
        </fieldset>

        {error && (
          <p role="alert" className="mt-4 break-words rounded-lg bg-status-error-soft px-3 py-2 text-[13px] text-status-error-fg">
            {error}
          </p>
        )}

        <div className="mt-5 flex justify-end gap-2">
          <button type="button" onClick={onClose} disabled={saving} className="btn btn-ghost">
            Cancel
          </button>
          <button type="submit" disabled={saving} className="btn btn-primary">
            {saving && <Loader2 size={14} className="animate-spin" aria-hidden />}
            {saving ? "Connecting" : editing ? "Save changes" : "Add server"}
          </button>
        </div>
      </form>
    </Dialog>
  );
}
