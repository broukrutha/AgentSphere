import { TriangleAlert } from "lucide-react";

/** Shown in place of a list that could not be loaded. */
export default function LoadError({ message, onRetry }: { message: string; onRetry: () => void }) {
  return (
    <div role="alert" className="flex flex-col items-center gap-3 px-6 py-12 text-center">
      <div className="flex h-10 w-10 items-center justify-center rounded-[11px] bg-status-error-soft text-status-error-fg">
        <TriangleAlert size={18} aria-hidden />
      </div>
      <p className="max-w-[52ch] break-words text-[13px] text-ink-soft">{message}</p>
      <button type="button" onClick={onRetry} className="btn btn-ghost">
        Try again
      </button>
    </div>
  );
}
