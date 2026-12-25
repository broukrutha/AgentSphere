"use client";

import { memo } from "react";
// Async-light build: same highlighting, but each language grammar is fetched
// only when a file needs it instead of shipping all ~300 in the first load.
import { PrismAsyncLight as SyntaxHighlighter } from "react-syntax-highlighter";
import { vscDarkPlus } from "react-syntax-highlighter/dist/esm/styles/prism";
import CopyButton from "./CopyButton";

interface CodeBlockProps {
  code: string;
  language: string;
  /** Line numbers are for whole files, not for snippets inside prose. */
  lineNumbers?: boolean;
  /** Hidden where the surrounding header already offers to copy the file. */
  toolbar?: boolean;
}

/** Highlighted code. Dark in both themes, like an editor pane. */
function CodeBlock({ code, language, lineNumbers = false, toolbar = true }: CodeBlockProps) {
  const text = code.replace(/\n$/, "");
  return (
    <div className="not-prose overflow-hidden rounded-[10px] border border-[#262c3b] bg-[#0f1218]">
      {toolbar && (
        <div className="flex h-8 items-center justify-between border-b border-[#262c3b] pl-3 pr-1 font-mono text-meta text-[#9aa3b8]">
          {language}
          <CopyButton
            text={text}
            label="code"
            size={13}
            className="flex h-7 w-7 items-center justify-center rounded-md text-[#9aa3b8] transition-colors hover:bg-white/10 hover:text-white"
          />
        </div>
      )}
      <SyntaxHighlighter
        style={vscDarkPlus}
        language={language}
        PreTag="div"
        showLineNumbers={lineNumbers}
        // Wide code scrolls sideways, so keyboard users must be able to reach it.
        tabIndex={0}
        customStyle={{ background: "transparent", margin: 0, padding: "12px 14px", fontSize: "12.5px", lineHeight: 1.6 }}
        codeTagProps={{ style: { fontFamily: "var(--font-mono)" } }}
        lineNumberStyle={{ color: "#6b7590", minWidth: "2.6em", userSelect: "none" }}
      >
        {text}
      </SyntaxHighlighter>
    </div>
  );
}

export default memo(CodeBlock);
