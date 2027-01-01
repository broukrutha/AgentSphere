"use client";

import dynamic from "next/dynamic";
import { useMemo } from "react";
import { linkCitations, type SourceRef } from "@/lib/liveRun";
import type { ArtifactFile } from "@/lib/inferFilename";
import { inlineAssets, kindOf } from "@/lib/preview";

const ArtifactFiles = dynamic(() => import("@/components/ArtifactFiles"), { ssr: false });
const Markdown = dynamic(() => import("@/components/Markdown"), { ssr: false });

interface ResultSheetProps {
  artifact: string;
  files: ArtifactFile[];
  sources: SourceRef[];
}

/** Preview at the actual panel width so small screens get a usable responsive page. */
export default function ResultSheet({ artifact, files, sources }: ResultSheetProps) {
  const page = files.find((file) => kindOf(file) === "html");
  const html = useMemo(() => (page ? inlineAssets(page.content, files, page.path) : ""), [page, files]);
  const cite = (text: string) => linkCitations(text, sources);

  return (
    <section aria-label="Result" className="run-sheet">
      {page ? (
        <iframe title={`Preview of ${page.path}`} srcDoc={html}
          sandbox="allow-scripts allow-forms allow-popups" className="block w-full border-0 bg-white" />
      ) : (
        <div tabIndex={0} role="region" aria-label="Result text" className="result-text">
          {files.length ? <ArtifactFiles files={files} artifact={artifact} cite={cite} /> : <Markdown>{cite(artifact)}</Markdown>}
        </div>
      )}
    </section>
  );
}
