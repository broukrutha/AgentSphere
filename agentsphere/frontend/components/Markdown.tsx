"use client";

import { memo } from "react";
import ReactMarkdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import CodeBlock from "./CodeBlock";

// Tables, task lists, strikethrough and bare links, as research reports use them.
const REMARK = [remarkGfm];

const components: Components = {
  // CodeBlock draws its own frame.
  pre({ children }) {
    return <div className="my-4">{children}</div>;
  },
  code({ className, children, ...props }) {
    const text = String(children);
    const language = /language-([\w-]+)/.exec(className || "")?.[1];
    // A fence without a language still ends in a newline; inline code never does.
    if (language || text.endsWith("\n")) return <CodeBlock code={text} language={language ?? "text"} />;
    return (
      <code
        className="break-words rounded border border-line bg-surface-sunken px-1.5 py-0.5 text-[0.9em] font-medium text-ink"
        {...props}
      >
        {children}
      </code>
    );
  },
  // Wide tables scroll inside their own box instead of widening the page.
  table({ children }) {
    return (
      <div className="my-4 overflow-x-auto rounded-[10px] border border-line" tabIndex={0} role="region" aria-label="Table">
        <table className="!my-0">{children}</table>
      </div>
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
      className={`prose prose-sm max-w-none break-words dark:prose-invert
        prose-headings:font-semibold prose-headings:tracking-tight prose-headings:text-ink prose-h1:text-xl prose-h2:text-base prose-h3:text-sm
        prose-p:text-ink-soft prose-li:text-ink-soft prose-strong:text-ink prose-blockquote:text-ink-soft prose-a:text-accent-fg
        prose-code:before:content-none prose-code:after:content-none prose-table:text-[12.5px]
        prose-th:bg-surface-raised prose-th:px-3 prose-th:py-2 prose-th:text-ink prose-td:px-3 prose-td:text-ink-soft ${className}`}
    >
      <ReactMarkdown remarkPlugins={REMARK} components={components}>
        {children}
      </ReactMarkdown>
    </article>
  );
}

export default memo(Markdown);
