"use client";

import { useEffect, useId, useRef, useState } from "react";
import { Loader2, Sparkles, X } from "lucide-react";

interface NewWorkspaceModalProps {
  open: boolean;
  defaultName?: string;
  onClose: () => void;
  onConfirm: (name: string) => Promise<void>;
}

const MAX_NAME_LENGTH = 80;
const FOCUSABLE_SELECTOR =
  'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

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
  const dialogRef = useRef<HTMLFormElement>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const defaultNameRef = useRef(defaultName);
  const onCloseRef = useRef(onClose);
  const titleId = useId();
  const inputId = useId();
  const counterId = useId();
  const errorId = useId();

  useEffect(() => {
    defaultNameRef.current = defaultName;
  }, [defaultName]);

  useEffect(() => {
    onCloseRef.current = onClose;
  }, [onClose]);

  // Mount first, then flip `visible` on the next frame so the blur/fade
  // transition plays in; on close, fade out and unmount after 200ms.
  useEffect(() => {
    if (open) {
      previousFocusRef.current =
        document.activeElement instanceof HTMLElement ? document.activeElement : null;
      setName(defaultNameRef.current);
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
    const prev = previousFocusRef.current;
    previousFocusRef.current = null;
    if (prev && prev.isConnected) {
      prev.focus();
    }
    const timer = setTimeout(() => setMounted(false), 200);
    return () => clearTimeout(timer);
  }, [open]);

  // Restore focus if unmounted while open.
  useEffect(() => {
    return () => {
      const prev = previousFocusRef.current;
      previousFocusRef.current = null;
      if (prev && prev.isConnected) prev.focus();
    };
  }, []);

  // Lock body scroll while the dialog is open.
  useEffect(() => {
    if (!open) return;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      document.body.style.overflow = prevOverflow;
    };
  }, [open]);

  // Global Escape handler and Tab focus trap.
  useEffect(() => {
    if (!open) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        if (!saving) {
          event.preventDefault();
          onCloseRef.current();
        }
        return;
      }
      if (event.key !== "Tab") return;
      const container = dialogRef.current;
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
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [open, saving]);

  const submit = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (saving) return;
    const trimmed = name.trim();
    if (!trimmed) {
      setError("Please enter a name.");
      inputRef.current?.focus();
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
          : "pointer-events-none bg-slate-900/0 opacity-0 backdrop-blur-none"
      }`}
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && !saving) onClose();
      }}
      role="dialog"
      aria-modal="true"
      aria-labelledby={titleId}
    >
      <form
        ref={dialogRef}
        onSubmit={submit}
        noValidate
        className={`glass-panel !bg-white/95 max-h-[90vh] w-full max-w-md overflow-y-auto p-6 transition-transform duration-200 ${
          visible ? "scale-100" : "scale-95"
        }`}
      >
        <div className="mb-4 flex items-start justify-between gap-3">
          <div className="flex items-center gap-3">
            <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-gradient-to-br from-accent to-accent-dim shadow-glow">
              <Sparkles size={16} className="text-white" aria-hidden="true" />
            </div>
            <div>
              <h2 id={titleId} className="text-base font-semibold text-gray-900">
                New workspace
              </h2>
              <p className="text-xs text-gray-600">Give it a name you will recognise later.</p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            disabled={saving}
            aria-label="Close"
            className="rounded-md p-1.5 text-gray-600 hover:bg-white/60 hover:text-gray-900 disabled:opacity-40"
          >
            <X size={15} aria-hidden="true" />
          </button>
        </div>

        <div className="flex items-center justify-between gap-2">
          <label htmlFor={inputId} className="text-sm font-medium text-gray-700">
            Workspace name
          </label>
          <span id={counterId} className="text-xs tabular-nums text-gray-600">
            {name.length}/{MAX_NAME_LENGTH}
          </span>
        </div>
        <input
          id={inputId}
          ref={inputRef}
          value={name}
          onChange={(event) => {
            setName(event.target.value);
            if (error) setError("");
          }}
          maxLength={MAX_NAME_LENGTH}
          disabled={saving}
          aria-invalid={Boolean(error)}
          aria-describedby={error ? `${counterId} ${errorId}` : counterId}
          placeholder="e.g. Landing page redesign"
          className="field mt-2"
        />

        {error && (
          <p id={errorId} role="alert" className="mt-2 text-xs text-red-700">
            {error}
          </p>
        )}

        <div className="mt-5 flex justify-end gap-2">
          <button
            type="button"
            onClick={onClose}
            disabled={saving}
            className="btn-ghost disabled:opacity-40"
          >
            Cancel
          </button>
          <button type="submit" disabled={saving} className="btn-primary disabled:opacity-60">
            {saving && <Loader2 size={14} className="animate-spin" aria-hidden="true" />}
            {saving ? "Creating…" : "Create workspace"}
          </button>
        </div>
      </form>
    </div>
  );
}