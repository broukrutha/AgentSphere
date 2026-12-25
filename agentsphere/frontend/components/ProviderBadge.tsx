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
  const rawProvider = model.includes(":") ? model.slice(0, model.indexOf(":")).trim() : "";
  const name =
    provider === "groq"
      ? "Groq"
      : provider === "gemini"
        ? "Gemini"
        : rawProvider
          ? rawProvider.charAt(0).toUpperCase() + rawProvider.slice(1)
          : "Unknown model";
  const id = shortModel(model);
  const title = `${name} · ${id}${fellBack ? " (fallback: the first choice was unavailable)" : ""}`;
  return (
    <span
      className={`provider-badge provider-badge--${provider ?? "other"} !text-[10px] !leading-[16px] ${className}`}
      title={title}
    >
      <span className="truncate">{compact ? name : `${name} · ${id}`}</span>
      {compact && id && <span className="sr-only"> model {id}</span>}
      {fellBack && (
        <>
          <span className="rounded-sm bg-white/85 px-1 text-[9px] font-semibold uppercase tracking-wide">
            fallback
          </span>
          <span className="sr-only"> (the first choice was unavailable)</span>
        </>
      )}
    </span>
  );
}
