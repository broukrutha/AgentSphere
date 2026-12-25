"use client";

import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import { getStage } from "@/lib/stage/store";

/**
 * Permission takes a second of holding, so it cannot be given by a stray tap.
 * The ring of points around the button fills meanwhile. From the keyboard, or
 * for a screen reader, one press is enough: it fills by itself.
 */
export default function HoldToAllow({ label, answered, onAllow }: { label: string; answered: boolean; onAllow: () => boolean }) {
  const button = useRef<HTMLButtonElement>(null);
  const [share, setShare] = useState(0);
  const [hint, setHint] = useState("Hold to allow");
  const pressed = useRef(false);

  const draw = (now: number) => {
    setShare(now);
    button.current?.style.setProperty("--share", String(now));
    if (button.current) button.current.style.transform = `scale(${1 - 0.07 * now})`;
  };
  const finish = () => {
    pressed.current = false;
    if (onAllow()) return;
    getStage()?.release(draw);
  };
  const press = () => {
    if (answered || pressed.current) return;
    pressed.current = true;
    const stage = getStage();
    if (stage) stage.press(draw, finish);
    else finish();
  };
  const lift = () => {
    if (!pressed.current) return;
    pressed.current = false;
    setHint("Keep holding");
    getStage()?.release(draw);
  };
  useEffect(() => () => void (pressed.current && getStage()?.release(() => {})), []);

  const text = answered ? "Going on" : share > 0.02 ? "Keep holding" : hint;

  const onKeyDown = (event: KeyboardEvent) => {
    if ((event.key !== "Enter" && event.key !== " ") || event.repeat) return;
    event.preventDefault();
    press();
  };

  return (
    <button
      ref={button}
      type="button"
      data-anchor="ring"
      aria-label={`${text}: ${label}`}
      aria-disabled={answered}
      onPointerDown={(event) => {
        if (event.button !== 0) return;
        event.currentTarget.setPointerCapture(event.pointerId);
        press();
      }}
      onPointerUp={lift}
      onPointerCancel={lift}
      onContextMenu={(event) => event.preventDefault()}
      onKeyDown={onKeyDown}
      // A click without a pointer comes from assistive technology.
      onClick={(event) => {
        if (event.detail === 0) press();
      }}
      className="hold"
    >
      <span className="pointer-events-none mx-auto block max-w-[6ch]">{text}</span>
    </button>
  );
}
