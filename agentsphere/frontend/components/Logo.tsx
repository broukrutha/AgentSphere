/** A core with one orbit: the same picture the start screen draws in points. */
export default function Logo({ size = 24 }: { size?: number }) {
  return (
    <svg viewBox="0 0 24 24" width={size} height={size} aria-hidden className="shrink-0">
      <circle cx="12" cy="12" r="4.2" fill="currentColor" />
      <ellipse cx="12" cy="12" rx="10.4" ry="4" fill="none" stroke="currentColor" strokeWidth="1.7" transform="rotate(-28 12 12)" />
    </svg>
  );
}
