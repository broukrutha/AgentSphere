"use client";

import { useMemo, useRef } from "react";
import { FileCode2, FileText } from "lucide-react";
import { artifactProse, type ArtifactFile } from "@/lib/inferFilename";
import { prefersReducedMotion } from "@/lib/motion";
import CodeBlock from "./CodeBlock";
import CopyButton from "./CopyButton";
import Markdown from "./Markdown";

const isDocument = (file: ArtifactFile) => /^(markdown|md)$/i.test(file.language) || /\.(md|markdown)$/i.test(file.path);

/** The finished work, one section per file: documents rendered, code highlighted. */
export default function ArtifactFiles({
  files,
  artifact,
  cite,
}: {
  files: ArtifactFile[];
  artifact: string;
  /** Turns [n] markers into links to their source. */
  cite: (markdown: string) => string;
}) {
  const rootRef = useRef<HTMLDivElement>(null);
  const prose = useMemo(() => artifactProse(artifact), [artifact]);

  const jump = (index: number) =>
    rootRef.current
      ?.querySelectorAll("section")
      [index]?.scrollIntoView({ behavior: prefersReducedMotion() ? "auto" : "smooth", block: "start" });

  return (
    <div ref={rootRef} className="space-y-6">
      {files.length > 1 && (
        <nav aria-label="Files in this result" className="flex flex-wrap gap-1.5">
          {files.map((file, i) => (
            <button
              key={file.path}
              type="button"
              onClick={() => jump(i)}
              className="flex max-w-full items-center gap-1.5 rounded-lg border border-line bg-surface-raised px-2.5 py-1 font-mono text-xs text-ink-soft transition-colors hover:border-line-strong hover:text-ink"
            >
              {isDocument(file) ? <FileText size={12} aria-hidden /> : <FileCode2 size={12} aria-hidden />}
              <span className="truncate">{file.path}</span>
            </button>
          ))}
        </nav>
      )}
      {prose && <Markdown>{cite(prose)}</Markdown>}
      {files.map((file) => (
        <section key={file.path} aria-label={file.path} className="scroll-mt-4">
          <div className="mb-3 flex items-center gap-2 border-b border-line pb-2">
            {isDocument(file) ? (
              <FileText size={14} className="shrink-0 text-ink-muted" aria-hidden />
            ) : (
              <FileCode2 size={14} className="shrink-0 text-ink-muted" aria-hidden />
            )}
            <h2 className="min-w-0 flex-1 truncate font-mono text-[12.5px] font-medium text-ink" title={file.path}>
              {file.path}
            </h2>
            <CopyButton text={file.content} label={file.path} className="icon-btn -my-1" />
          </div>
          {isDocument(file) ? (
            <Markdown>{cite(file.content)}</Markdown>
          ) : (
            <CodeBlock code={file.content} language={file.language} lineNumbers toolbar={false} />
          )}
        </section>
      ))}
    </div>
  );
}
