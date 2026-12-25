import type { ReactNode } from "react";

/** Title row shared by every page except the canvas. */
export default function PageHeader({
  title,
  description,
  children,
}: {
  title: string;
  description: ReactNode;
  /** Page actions, on the right. */
  children?: ReactNode;
}) {
  return (
    <header data-reveal="up" className="mb-6 flex flex-wrap items-end justify-between gap-x-6 gap-y-4">
      <div className="min-w-0">
        <h1 className="text-[26px] font-semibold leading-tight tracking-tight text-ink max-sm:text-[22px]">{title}</h1>
        <div className="mt-1.5 max-w-[68ch] text-sm leading-relaxed text-ink-muted">{description}</div>
      </div>
      {children}
    </header>
  );
}
