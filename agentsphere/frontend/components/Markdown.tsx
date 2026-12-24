"use client";

import { memo } from "react";
import ReactMarkdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
// Async-light build: each language grammar is fetched only when needed.
import { PrismAsyncLight as SyntaxHighlighter } from "react-syntax-highlighter";
import { vscDarkPlus } from "react-syntax-highlighter/dist/esm/styles/prism";

const CODE_STYLE = {
  background: "#0F1218",
  border: "1px solid #232834",
  borderRadius: "8px",
  fontSize: "12.5px",
};

// Tables, task lists, strikethrough and bare links, as research reports use them.
const REMARK = [remarkGfm];

const components: Components = {
  code({ className, children, ...props }) {
    const match = /language-(\w+)/.exec(className || "");
    return match ? (
      // tabIndex: wide code scrolls sideways, so keyboard users can reach it.
      <SyntaxHighlighter style={vscDarkPlus} language={match[1]} PreTag="div" customStyle={CODE_STYLE} tabIndex={0}>
        {String(children).replace(/\n$/, "")}
      </SyntaxHighlighter>
    ) : (
      <code
        className="rounded border border-gray-200 bg-gray-100 px-1.5 py-0.5 text-[12px] font-medium text-purple-600"
        {...props}
      >
        {children}
      </code>
    );
  },
  // Citations and sources open beside the workspace, never in place of it.
  a({ href, children, title }) {
    const text = Array.isArray(children) ? children.join("") : children;
    const citation = typeof text === "string" && /^\[\d+\]$/.test(text);
    return (
      <a
        href={href}
        title={title}
        target="_blank"
        rel="noopener noreferrer"
        className={citation ? "citation-link" : undefined}
      >
        {children}
      </a>
    );
  },
};

/** Markdown the agents write, with highlighted code and safe external links. */
function Markdown({ children, className = "" }: { children: string; className?: string }) {
  return (
    <article
      className={`prose prose-sm max-w-none text-gray-800 prose-headings:font-semibold prose-headings:text-gray-900 prose-a:text-purple-600 prose-strong:text-gray-900 prose-code:text-purple-700 prose-code:before:content-none prose-code:after:content-none prose-pre:bg-transparent prose-pre:p-0 prose-table:text-[12px] prose-th:bg-white/50 prose-th:px-2 prose-td:px-2 ${className}`}
    >
      <ReactMarkdown remarkPlugins={REMARK} components={components}>
        {children}
      </ReactMarkdown>
    </article>
  );
}

export default memo(Markdown);
