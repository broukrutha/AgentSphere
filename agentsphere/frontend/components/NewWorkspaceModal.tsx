"use client";

import { useEffect, useRef, useState } from "react";
import { LayoutGrid, Loader2 } from "lucide-react";
import Dialog from "@/components/Dialog";

interface NewWorkspaceModalProps {
  open: boolean;
  defaultName?: string;
  onClose: () => void;
  /** Rejecting keeps the dialog open and shows the error. */
  onConfirm: (name: string) => Promise<void>;
}

export default function NewWorkspaceModal({ open, defaultName = "", onClose, onConfirm }: NewWorkspaceModalProps) {
  const [name, setName] = useState(defaultName);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!open) return;
    setName(defaultName);
    setError("");
    setSaving(false);
    const frame = requestAnimationFrame(() => inputRef.current?.select());
    return () => cancelAnimationFrame(frame);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    const trimmed = name.trim();
    if (!trimmed) {
      setError("Enter a name for the workspace.");
      inputRef.current?.focus();
      return;
    }
    setSaving(true);
    setError("");
    try {
      await onConfirm(trimmed);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not create the workspace. Try again.");
      setSaving(false);
    }
  };

  return (
    <Dialog
      open={open}
      onClose={onClose}
      title="New workspace"
      description="Each workspace keeps its own runs, files and results."
      icon={LayoutGrid}
      locked={saving}
    >
      <form onSubmit={(event) => void submit(event)} noValidate className="p-5">
        <label className="block text-[13px] font-medium text-ink">
          Name
          <input
            ref={inputRef}
            data-autofocus
            value={name}
            onChange={(event) => setName(event.target.value)}
            maxLength={80}
            disabled={saving}
            autoComplete="off"
            aria-invalid={Boolean(error)}
            aria-describedby={error ? "workspace-name-error" : undefined}
            placeholder="Landing page redesign"
            className="field mt-1.5"
          />
        </label>
        {error && (
          <p id="workspace-name-error" role="alert" className="mt-2 break-words text-[13px] text-status-error-fg">
            {error}
          </p>
        )}
        <div className="mt-5 flex justify-end gap-2">
          <button type="button" onClick={onClose} disabled={saving} className="btn btn-ghost">
            Cancel
          </button>
          <button type="submit" disabled={saving} className="btn btn-primary">
            {saving && <Loader2 size={14} className="animate-spin" aria-hidden />}
            Create workspace
          </button>
        </div>
      </form>
    </Dialog>
  );
}
