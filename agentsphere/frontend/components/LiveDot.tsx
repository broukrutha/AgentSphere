/** A pulsing dot: something is happening right now. */
export default function LiveDot({ size = 8 }: { size?: number }) {
  return (
    <span className="relative flex shrink-0" style={{ width: size, height: size }} aria-hidden>
      <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-status-running/50 motion-reduce:animate-none" />
      <span className="relative inline-flex h-full w-full rounded-full bg-status-running" />
    </span>
  );
}
