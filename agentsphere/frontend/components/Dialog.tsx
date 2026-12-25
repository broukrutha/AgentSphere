"use client";

import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { X, type LucideIcon } from "lucide-react";
import { EASE, gsap, prefersReducedMotion } from "@/lib/motion";

interface DialogProps {
  open: boolean;
  onClose: () => void;
  title: string;
  description?: ReactNode;
  icon?: LucideIcon;
  tone?: "accent" | "danger";
  /** While true, Escape and the backdrop do nothing (a save is in flight). */
  locked?: boolean;
  /** Hide the visible header; the title still names the dialog. */
  bare?: boolean;
  className?: string;
  children: ReactNode;
}

/**
 * Every modal in the app. Built on the native <dialog>, which keeps Tab
 * inside, makes the page behind inert, closes on Escape, returns focus to the
 * control that opened it, and always draws above everything else.
 *
 * Put `data-autofocus` on the element that should take focus first.
 */
export default function Dialog({
  open,
  onClose,
  title,
  description,
  icon: Icon,
  tone = "accent",
  locked = false,
  bare = false,
  className = "max-w-md",
  children,
}: DialogProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const backdropRef = useRef<HTMLDivElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  // Content stays mounted while the exit animation plays.
  const [rendered, setRendered] = useState(open);
  const titleId = useId();
  const descriptionId = useId();

  useEffect(() => {
    if (open) setRendered(true);
  }, [open]);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog || !rendered) return;
    const parts = [backdropRef.current, panelRef.current];
    const still = prefersReducedMotion();
    gsap.killTweensOf(parts);

    if (open) {
      if (!dialog.open) {
        dialog.showModal();
        dialog.querySelector<HTMLElement>("[data-autofocus]")?.focus();
        if (!still) gsap.set(backdropRef.current, { opacity: 0 });
        if (!still) gsap.set(panelRef.current, { opacity: 0, y: 14, scale: 0.97 });
      }
      gsap.to(backdropRef.current, { opacity: 1, duration: still ? 0 : 0.2, ease: "none" });
      gsap.to(panelRef.current, {
        opacity: 1,
        y: 0,
        scale: 1,
        duration: still ? 0 : 0.36,
        ease: EASE.out,
        clearProps: "transform",
      });
      return;
    }

    const finish = () => {
      dialog.close();
      setRendered(false);
    };
    if (still) {
      finish();
      return;
    }
    gsap.to(backdropRef.current, { opacity: 0, duration: 0.16, ease: "none" });
    gsap.to(panelRef.current, { opacity: 0, y: 6, scale: 0.985, duration: 0.16, ease: EASE.in, onComplete: finish });
  }, [open, rendered]);

  useEffect(() => {
    const parts = [backdropRef.current, panelRef.current];
    return () => gsap.killTweensOf(parts);
  }, [rendered]);

  if (!rendered) return null;

  return (
    <dialog
      ref={dialogRef}
      aria-labelledby={titleId}
      aria-describedby={description ? descriptionId : undefined}
      onCancel={(event) => {
        // Escape: let React close it, so the exit animation plays.
        event.preventDefault();
        if (!locked) onClose();
      }}
      className={`fixed inset-0 m-0 h-dvh max-h-none w-screen max-w-none overflow-y-auto bg-transparent p-4 text-ink backdrop:bg-transparent open:flex ${
        bare ? "items-start justify-center pt-[12vh]" : "items-center justify-center"
      }`}
    >
      <div
        ref={backdropRef}
        aria-hidden
        className="fixed inset-0 bg-[#0a0c13]/55"
        onMouseDown={() => {
          if (!locked) onClose();
        }}
      />
      <div ref={panelRef} className={`floating relative w-full ${className}`}>
        {bare ? (
          <h2 id={titleId} className="sr-only">
            {title}
          </h2>
        ) : (
          <div className="flex items-start gap-3 px-5 pt-5">
            {Icon && (
              <div
                className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-[10px] ${
                  tone === "danger" ? "bg-status-error-soft text-status-error-fg" : "bg-accent-soft text-accent-fg"
                }`}
              >
                <Icon size={17} aria-hidden />
              </div>
            )}
            <div className="min-w-0 flex-1 pt-0.5">
              <h2 id={titleId} className="text-base font-semibold leading-tight text-ink">
                {title}
              </h2>
              {description && (
                <div id={descriptionId} className="mt-1 break-words text-[13px] leading-relaxed text-ink-muted">
                  {description}
                </div>
              )}
            </div>
            <button
              type="button"
              onClick={onClose}
              disabled={locked}
              aria-label="Close"
              className="icon-btn -mr-1.5 -mt-1"
            >
              <X size={16} aria-hidden />
            </button>
          </div>
        )}
        {children}
      </div>
    </dialog>
  );
}
