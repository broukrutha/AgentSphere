"use client";

import { useEffect, useRef, useSyncExternalStore } from "react";
import { CheckCircle2, Info, TriangleAlert, X } from "lucide-react";
import { dismissToast, getToasts, subscribeToasts, type Toast } from "@/lib/toast";
import { EASE, MOTION_OK, gsap, useGSAP } from "@/lib/motion";

const NONE: Toast[] = [];

const TONES = {
  success: { Icon: CheckCircle2, color: "text-status-stable-fg" },
  error: { Icon: TriangleAlert, color: "text-status-error-fg" },
  info: { Icon: Info, color: "text-accent-fg" },
} as const;

function ToastCard({ toast }: { toast: Toast }) {
  const ref = useRef<HTMLLIElement>(null);
  const { Icon, color } = TONES[toast.tone];

  useGSAP(
    () => {
      gsap.matchMedia().add(MOTION_OK, () => {
        gsap.from(ref.current, { y: 16, opacity: 0, duration: 0.4, ease: EASE.out, clearProps: "transform,opacity" });
      });
    },
    { scope: ref }
  );

  // Errors stay longer: they usually need reading twice.
  useEffect(() => {
    const timer = setTimeout(() => dismissToast(toast.id), toast.tone === "error" ? 9000 : 4500);
    return () => clearTimeout(timer);
  }, [toast.id, toast.tone]);

  return (
    <li ref={ref} className="floating pointer-events-auto flex w-full items-start gap-2.5 py-2.5 pl-3.5 pr-2 text-[13px] text-ink">
      <Icon size={16} className={`mt-1.5 shrink-0 ${color}`} aria-hidden />
      <p className="min-w-0 flex-1 break-words py-1.5 leading-snug">{toast.message}</p>
      <button type="button" onClick={() => dismissToast(toast.id)} aria-label="Dismiss" className="icon-btn">
        <X size={14} aria-hidden />
      </button>
    </li>
  );
}

export default function Toaster() {
  const toasts = useSyncExternalStore(subscribeToasts, getToasts, () => NONE);
  return (
    // The live region exists before its first message, or screen readers miss it.
    <div aria-live="polite" className="pointer-events-none fixed inset-x-4 top-[76px] z-50 flex justify-center sm:inset-x-auto sm:bottom-5 sm:right-5 sm:top-auto">
      <ul className="flex w-full max-w-sm flex-col gap-2 sm:w-[340px]">
        {toasts.map((t) => (
          <ToastCard key={t.id} toast={t} />
        ))}
      </ul>
    </div>
  );
}
