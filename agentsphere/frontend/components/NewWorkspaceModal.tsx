"use client";

import { useEffect, useRef, useState } from "react";
import { Loader2, Sparkles, X } from "lucide-react";

interface NewWorkspaceModalProps {
  open: boolean;
  defaultName?: string;
  onClose: () => void;
  onConfirm: (name: string) => Promise<void>;
}

export default function NewWorkspaceModal({
  open,
  defaultName = "",
  onClose,
  onConfirm,
}: NewWorkspaceModalProps) {
  const [mounted, setMounted] = useState(false);
  const [visible, setVisible] = useState(false);
  const [name, setName] = useState(defaultName);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const inputRef = useRef<HTMLInputElement>(null);

  // Mount first, then flip `visible` on the next frame so the blur/fade
  // transition plays in; on close, fade out and unmount after 200ms.
  useEffect(() => {
    if (open) {
      setName(defaultName);
      setError("");
      setSaving(false);
      setMounted(true);
      const raf = requestAnimationFrame(() => {
        setVisible(true);
        inputRef.current?.focus();
        inputRef.current?.select();
      });
      return () => cancelAnimationFrame(raf);
    }
    setVisible(false);
    const timer = setTimeout(() => setMounted(false), 200);
    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    const trimmed = name.trim();
    if (!trimmed) {
      setError("Please enter a name.");
      return;
    }
    setSaving(true);
    setError("");
    try {
      await onConfirm(trimmed);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not create workspace.");
      setSaving(false);
    }
  };

  if (!mounted) return null;

  return (
    <div
      className={`fixed inset-0 z-50 flex items-center justify-center p-4 transition-all duration-200 ${
        visible
          ? "bg-slate-900/25 opacity-100 backdrop-blur-md"
          : "bg-slate-900/0 opacity-0 backdrop-blur-none"
      }`}
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && !saving) onClose();
      }}
      onKeyDown={(event) => {
        if (event.key === "Escape" && !saving) onClose();
      }}
      role="dialog"
      aria-modal="true"
      aria-label="Name your workspace"
    >
      <form
        onSubmit={submit}
        className={`glass-panel !bg-white/90 w-full max-w-md p-6 transition-transform duration-200 ${
          visible ? "scale-100" : "scale-95"
        }`}
      >
        <div className="mb-4 flex items-start justify-between gap-3">
          <div className="flex items-center gap-3">
            <div className="flex h-9 w-9 items-center justify-center rounded-lg bg-gradient-to-br from-accent to-accent-dim shadow-glow">
              <Sparkles size={16} className="text-white" />
            </div>
            <div>
              <h2 className="text-base font-semibold text-gray-900">New workspace</h2>
              <p className="text-xs text-gray-500">Give it a name you will recognise later.</p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            disabled={saving}
            aria-label="Close"
            className="rounded-md p-1.5 text-gray-400 hover:bg-white/60 hover:text-gray-700"
          >
            <X size={15} />
          </button>
        </div>

        <label className="block text-sm font-medium text-gray-700">
          Workspace name
          <input
            ref={inputRef}
            value={name}
            onChange={(event) => setName(event.target.value)}
            maxLength={80}
            disabled={saving}
            placeholder="e.g. Landing page redesign"
            className="field mt-2"
          />
        </label>

        {error && <p className="mt-2 text-xs text-status-error">{error}</p>}

        <div className="mt-5 flex justify-end gap-2">
          <button type="button" onClick={onClose} disabled={saving} className="btn-ghost">
            Cancel
          </button>
          <button type="submit" disabled={saving} className="btn-primary disabled:opacity-60">
            {saving && <Loader2 size={14} className="animate-spin" />}
            Create workspace
          </button>
        </div>
      </form>
    </div>
  );
}