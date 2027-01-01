/** Tilted rings drawn with fewer strokes at navigation size. */
export default function Logo({ size = 30 }: { size?: number }) {
  const count = size > 40 ? 16 : 8;
  return (
    <svg viewBox="-32 -32 64 64" width={size} height={size} aria-hidden="true" className="sphere-mark">
      <g fill="none" stroke="currentColor" strokeWidth={size > 40 ? 1.42 : 3.3}>
        {Array.from({ length: count }, (_, i) => (
          <ellipse key={i} rx="29" ry="13" transform={`rotate(${-62 + 126 * i / (count - 1)})`} />
        ))}
      </g>
    </svg>
  );
}
