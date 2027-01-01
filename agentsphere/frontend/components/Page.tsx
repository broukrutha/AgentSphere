import type { ReactNode } from "react";

interface PageProps {
  title: string;
  intro: ReactNode;
  action?: ReactNode;
  children?: ReactNode;
}

/** Shared hierarchy for the directory, lists and error pages. */
export default function Page({ title, intro, action, children }: PageProps) {
  return (
    <main className="page">
      <div className="page-heading">
        <div className="min-w-0">
          <h1>{title}</h1>
          <div className="page-intro">{intro}</div>
        </div>
        {action}
      </div>
      {children}
    </main>
  );
}
