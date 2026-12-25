"use client";

import { useEffect, useState } from "react";
import { Loader2, PackageOpen } from "lucide-react";
import Dialog from "@/components/Dialog";
import type { ArtifactFile } from "@/lib/inferFilename";
import { exportFiles } from "@/lib/workspaceApi";
import { toast } from "@/lib/toast";

interface ExportDialogProps {
  open: boolean;
  onClose: () => void;
  workspaceId: string;
  files: ArtifactFile[];
}

function fileSize(content: string): string {
  const bytes = new Blob([content]).size;
  return bytes < 1024 ? `${bytes} B` : `${(bytes / 1024).toFixed(1)} KB`;
}

export default function ExportDialog({ open, onClose, workspaceId, files }: ExportDialogProps) {
  const [selected, setSelected] = useState<string[]>([]);
  const [destination, setDestination] = useState("staging");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  // Every file is picked each time the dialog opens.
  useEffect(() => {
    if (!open) return;
    setSelected(files.map((file) => file.path));
    setError("");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  const toggle = (path: string) =>
    setSelected((now) => (now.includes(path) ? now.filter((p) => p !== path) : [...now, path]));

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setError("");
    try {
      const done = await exportFiles(
        workspaceId,
        destination,
        files.filter((file) => selected.includes(file.path))
      );
      toast(done, "success");
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Export failed. Try again.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog
      open={open}
      onClose={onClose}
      title="Export files"
      description="Downloads a zip, or uploads it to S3 when the backend has a bucket set up."
      icon={PackageOpen}
      locked={busy}
    >
      <form onSubmit={(event) => void submit(event)} className="p-5">
        <fieldset disabled={busy}>
          <legend className="mb-2 text-[13px] font-medium text-ink">Files</legend>
          <div className="max-h-52 overflow-y-auto rounded-[10px] border border-line">
            {files.map((file, i) => (
              <label
                key={file.path}
                className="flex cursor-pointer items-center gap-2.5 border-b border-line px-3 py-2 text-[13px] text-ink-soft transition-colors last:border-0 hover:bg-surface-raised"
              >
                <input
                  type="checkbox"
                  data-autofocus={i === 0 ? true : undefined}
                  checked={selected.includes(file.path)}
                  onChange={() => toggle(file.path)}
                  className="h-4 w-4 accent-accent"
                />
                <span className="min-w-0 flex-1 truncate font-mono text-xs">{file.path}</span>
                <span className="shrink-0 font-mono text-meta text-ink-muted">{fileSize(file.content)}</span>
              </label>
            ))}
          </div>

          <label className="mt-4 block text-[13px] font-medium text-ink">
            Environment
            <select value={destination} onChange={(event) => setDestination(event.target.value)} className="field mt-1.5">
              <option value="development">Development</option>
              <option value="staging">Staging</option>
              <option value="production">Production</option>
            </select>
          </label>
        </fieldset>

        {error && (
          <p role="alert" className="mt-4 break-words rounded-lg bg-status-error-soft px-3 py-2 text-[13px] text-status-error-fg">
            {error}
          </p>
        )}

        <div className="mt-5 flex justify-end gap-2">
          <button type="button" onClick={onClose} disabled={busy} className="btn btn-ghost">
            Cancel
          </button>
          <button type="submit" disabled={busy || selected.length === 0} className="btn btn-primary">
            {busy && <Loader2 size={14} className="animate-spin" aria-hidden />}
            Export {selected.length} {selected.length === 1 ? "file" : "files"}
          </button>
        </div>
      </form>
    </Dialog>
  );
}
