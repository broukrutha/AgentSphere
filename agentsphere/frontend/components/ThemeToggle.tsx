"use client";

import { useRef } from "react";
import { Moon, Sun } from "lucide-react";
import { setTheme, useTheme } from "@/lib/theme";
import { EASE, MOTION_OK, gsap, useGSAP } from "@/lib/motion";

export default function ThemeToggle({ className = "icon-btn" }: { className?: string }) {
  const theme = useTheme();
  const ref = useRef<HTMLButtonElement>(null);
  const shown = useRef(theme);
  const next = theme === "dark" ? "light" : "dark";

  // The new icon swings in like the sun or moon rising; not on first load.
  useGSAP(
    () => {
      const previous = shown.current;
      shown.current = theme;
      if (!previous || previous === theme) return;
      gsap.matchMedia().add(MOTION_OK, () => {
        gsap.from(ref.current!.querySelector("svg"), {
          rotation: theme === "dark" ? -90 : 90,
          scale: 0.4,
          opacity: 0,
          duration: 0.5,
          ease: EASE.spring,
          clearProps: "all",
        });
      });
    },
    { dependencies: [theme], scope: ref }
  );

  return (
    <button
      ref={ref}
      type="button"
      onClick={() => setTheme(next)}
      aria-label={`Switch to ${next} theme`}
      title={`Switch to ${next} theme`}
      className={className}
    >
      {/* Until hydration the theme is unknown to React; CSS picks the icon. */}
      {theme === undefined ? (
        <>
          <Moon size={19} aria-hidden className="dark:hidden" />
          <Sun size={19} aria-hidden className="hidden dark:block" />
        </>
      ) : theme === "dark" ? (
        <Sun size={19} aria-hidden />
      ) : (
        <Moon size={19} aria-hidden />
      )}
    </button>
  );
}
