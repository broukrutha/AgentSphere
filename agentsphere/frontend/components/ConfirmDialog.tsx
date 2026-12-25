"use client";

import { useState, type ReactNode } from "react";
import { Loader2, Trash2 } from "lucide-react";
import Dialog from "@/components/Dialog";

interface ConfirmDialogProps {
  open: boolean;
  title: string;
  description: ReactNode;
  confirmLabel: string;
  onClose: () => void;
  /** Rejecting keeps the dialog open and shows the error. */
  onConfirm: () => Promise<void>;
}

/** Asks before anything that cannot be undone. Focus starts on Cancel. */
export default function ConfirmDialog({
  open,
  title,
  description,
  confirmLabel,
  onClose,
  onConfirm,
}: ConfirmDialogProps) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const close = () => {
    setError("");
    onClose();
  };

  const confirm = async () => {
    setBusy(true);
    setError("");
    try {
      await onConfirm();
      close();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Something went wrong. Try again.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open={open} onClose={close} title={title} description={description} icon={Trash2} tone="danger" locked={busy}>
      {error && (
        <p role="alert" className="mx-5 mt-4 break-words rounded-lg bg-status-error-soft px-3 py-2 text-[13px] text-status-error-fg">
          {error}
        </p>
      )}
      <div className="flex justify-end gap-2 p-5">
        <button type="button" data-autofocus onClick={close} disabled={busy} className="btn btn-ghost">
          Cancel
        </button>
        <button type="button" onClick={() => void confirm()} disabled={busy} className="btn btn-danger">
          {busy && <Loader2 size={14} className="animate-spin" aria-hidden />}
          {confirmLabel}
        </button>
      </div>
    </Dialog>
  );
}
