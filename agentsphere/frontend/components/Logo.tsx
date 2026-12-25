import { Sparkles } from "lucide-react";

export default function Logo({ wordmark = "hidden sm:block" }: { wordmark?: string }) {
  return (
    <span className="flex shrink-0 items-center gap-2.5">
      <span className="flex h-8 w-8 items-center justify-center rounded-[9px] bg-accent">
        <Sparkles size={16} className="text-white" aria-hidden />
      </span>
      <span className={`text-[15px] font-semibold tracking-tight text-ink ${wordmark}`}>AgentSphere</span>
    </span>
  );
}
