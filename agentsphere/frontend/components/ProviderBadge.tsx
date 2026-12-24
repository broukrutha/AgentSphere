"use client";

import { providerOf, shortModel } from "@/lib/liveRun";

/** "Groq · llama-3.3-70b-versatile" style pill, colored per provider. */
export default function ProviderBadge({
  model,
  fellBack = false,
  compact = false,
  className = "",
}: {
  model?: string;
  fellBack?: boolean;
  compact?: boolean;
  className?: string;
}) {
  if (!model) return null;
  const provider = providerOf(model);
  const name = provider === "groq" ? "Groq" : provider === "gemini" ? "Gemini" : "Model";
  const id = shortModel(model);
  const title = `${name} · ${id}${fellBack ? " (fallback: the first choice was unavailable)" : ""}`;
  return (
    <span
      className={`provider-badge provider-badge--${provider ?? "other"} ${className}`}
      title={title}
    >
      <span className="truncate">{compact ? name : `${name} · ${id}`}</span>
      {fellBack && (
        <span className="rounded-sm bg-white/70 px-1 text-[8.5px] font-semibold uppercase tracking-wide">
          fallback
        </span>
      )}
    </span>
  );
}
