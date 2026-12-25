"use client";

import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { gsap, prefersReducedMotion } from "@/lib/motion";

interface SideSheetProps {
  open: boolean;
  onClose: () => void;
  side: "left" | "right";
  label: string;
  /** The page behind stays usable (there is room for both). */
  beside?: boolean;
  width: number;
  children: ReactNode;
}

/**
 * A panel from the side of the screen, built on the native <dialog>: Escape
 * closes it, focus goes back where it was, and as a modal it keeps Tab inside.
 * Put `data-autofocus` on the element that should take focus first.
 */
export default function SideSheet({ open, onClose, side, label, beside = false, width, children }: SideSheetProps) {
  const sheet = useRef<HTMLDialogElement>(null);
  const opener = useRef<Element | null>(null);
  // The content stays while the sheet slides out.
  const [rendered, setRendered] = useState(open);
  if (open && !rendered) setRendered(true);

  useEffect(() => {
    const el = sheet.current;
    if (!el || !rendered) return;
    const away = side === "right" ? 105 : -105;
    const time = prefersReducedMotion() ? 0 : 0.6;
    if (open) {
      const fresh = !el.open;
      if (fresh) {
        opener.current = document.activeElement;
        if (beside) el.show();
        else el.showModal();
        el.querySelector<HTMLElement>("[data-autofocus]")?.focus({ preventScroll: true });
      }
      gsap.fromTo(el, fresh ? { xPercent: away } : {}, { xPercent: 0, duration: time, ease: "power3.inOut", overwrite: true, clearProps: "transform" });
      return;
    }
    gsap.to(el, {
      xPercent: away,
      duration: time * 0.75,
      ease: "power3.inOut",
      overwrite: true,
      onComplete: () => {
        el.close();
        setRendered(false);
        // Only a modal does this by itself.
        if (beside && el.contains(document.activeElement)) (opener.current as HTMLElement | null)?.focus?.();
      },
    });
    // Changing side or size while open is not an entrance.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, rendered]);

  if (!rendered) return null;
  return (
    <dialog
      ref={sheet}
      aria-label={label}
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
      onKeyDown={(event) => {
        // A sheet beside the page is no modal, so Escape is not built in.
        if (beside && event.key === "Escape" && !event.defaultPrevented) onClose();
      }}
      onMouseDown={(event) => {
        // Outside of a modal: the click lands on the dialog's own backdrop.
        if (!beside && event.target === sheet.current) {
          const box = sheet.current.getBoundingClientRect();
          if (event.clientX < box.left || event.clientX > box.right) onClose();
        }
      }}
      style={{ "--sheet": `${width}px` } as CSSProperties}
      className={`side-sheet ${side === "right" ? "side-sheet--right" : "side-sheet--left"} ${beside ? "side-sheet--beside" : ""}`}
    >
      {children}
    </dialog>
  );
}
