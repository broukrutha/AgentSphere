/** Shown in place of a list that could not be loaded. */
export default function LoadError({ message, onRetry }: { message: string; onRetry: () => void }) {
  return (
    <div role="alert" className="px-1 py-10">
      <p className="headline text-ink">This did not load</p>
      <p className="mt-2 max-w-[56ch] break-words text-[16px] leading-relaxed text-ink-soft">{message}</p>
      <button type="button" onClick={onRetry} className="btn btn-ghost mt-5">
        Try again
      </button>
    </div>
  );
}
