"use client";

import dynamic from "next/dynamic";
import { useEffect, useMemo, useRef } from "react";
import { linkCitations, type SourceRef } from "@/lib/liveRun";
import type { ArtifactFile } from "@/lib/inferFilename";
import { inlineAssets, kindOf } from "@/lib/preview";
import { useStageView } from "@/lib/stage/store";

const ArtifactFiles = dynamic(() => import("@/components/ArtifactFiles"), { ssr: false });
const Markdown = dynamic(() => import("@/components/Markdown"), { ssr: false });

/** The width a page is laid out at; a phone gets one it can still read. */
const pageWidth = (width: number) => (width < 480 ? 620 : 1180);

/** A web page laid out wide and scaled down to the sheet. */
function Page({ html, title }: { html: string; title: string }) {
  const box = useRef<HTMLDivElement>(null);
  const frame = useRef<HTMLIFrameElement>(null);
  useEffect(() => {
    const observer = new ResizeObserver(([entry]) => {
      const { width, height } = entry.contentRect;
      const scale = Math.min(1, width / pageWidth(width));
      Object.assign(frame.current!.style, {
        width: `${width / scale}px`,
        height: `${height / scale}px`,
        transform: `scale(${scale})`,
      });
    });
    observer.observe(box.current!);
    return () => observer.disconnect();
  }, []);
  return (
    <div ref={box} className="h-full w-full">
      <iframe
        ref={frame}
        title={title}
        srcDoc={html}
        // No allow-same-origin: generated code runs, but cannot reach this
        // app's cookies, storage or page.
        sandbox="allow-scripts allow-forms allow-popups"
        className="origin-top-left border-0 bg-white"
      />
    </div>
  );
}

interface ResultSheetProps {
  /** The run is done; the sheet is laid out before it is shown. */
  finished: boolean;
  /** The details beside the run show the same result, so this one steps back. */
  covered: boolean;
  artifact: string;
  files: ArtifactFile[];
  sources: SourceRef[];
}

/** The result itself. It takes over from the points once they have landed. */
export default function ResultSheet({ finished, covered, artifact, files, sources }: ResultSheetProps) {
  const shown = useStageView((view) => view.revealed) && !covered;
  const page = files.find((file) => kindOf(file) === "html");
  const html = useMemo(() => (page ? inlineAssets(page.content, files, page.path) : ""), [page, files]);
  const cite = (text: string) => linkCitations(text, sources);

  return (
    <section data-anchor="sheet" data-shown={shown} aria-label="Result" className="run-sheet paper">
      {finished &&
        (page ? (
          <Page html={html} title={`Preview of ${page.path}`} />
        ) : (
          <div tabIndex={0} role="region" aria-label="Result text" className="h-full overflow-y-auto p-6 focus-visible:!outline-offset-[-4px] md:p-8">
            {files.length > 0 ? <ArtifactFiles files={files} artifact={artifact} cite={cite} /> : <Markdown>{cite(artifact)}</Markdown>}
          </div>
        ))}
    </section>
  );
}
