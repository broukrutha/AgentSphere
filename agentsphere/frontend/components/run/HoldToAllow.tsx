"use client";

import { useEffect, useRef, useState } from "react";
import { ShieldCheck } from "lucide-react";

/** Hold with a pointer. Keyboard and assistive clicks use native button activation. */
export default function HoldToAllow({ label, onAllow }: { label: string; onAllow: () => boolean }) {
  const timer = useRef<number | null>(null);
  const [holding, setHolding] = useState(false);

  function cancel() {
    if (timer.current === null) return;
    window.clearTimeout(timer.current);
    timer.current = null;
    setHolding(false);
  }

  useEffect(() => {
    window.addEventListener("blur", cancel);
    return () => {
      window.removeEventListener("blur", cancel);
      if (timer.current !== null) window.clearTimeout(timer.current);
    };
  }, []);

  return (
    <button
      type="button"
      aria-label={`${holding ? "Keep holding" : "Hold to allow"} ${label}`}
      data-holding={holding}
      onPointerDown={(event) => {
        if (event.button !== 0 || !event.isPrimary || timer.current !== null) return;
        event.currentTarget.setPointerCapture(event.pointerId);
        setHolding(true);
        timer.current = window.setTimeout(() => {
          cancel();
          onAllow();
        }, 1000);
      }}
      onPointerUp={cancel}
      onPointerCancel={cancel}
      onLostPointerCapture={cancel}
      onBlur={cancel}
      onContextMenu={(event) => event.preventDefault()}
      onKeyDown={(event) => { if (event.repeat) event.preventDefault(); }}
      onClick={(event) => {
        if (event.detail !== 0) return;
        cancel();
        onAllow();
      }}
      className="btn btn-primary hold"
    >
      <ShieldCheck size={17} aria-hidden />
      {holding ? "Keep holding" : "Hold to allow"}
    </button>
  );
}
