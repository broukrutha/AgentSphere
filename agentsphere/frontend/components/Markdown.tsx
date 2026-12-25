"use client";

import { isValidElement, memo, type ReactNode } from "react";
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

const SAFE_DATA_IMAGE_RE = /^data:image\/(?:png|jpe?g|gif|webp|avif|svg\+xml)[;,]/i;
const LANG_RE = /language-([\w+#.-]+)/;

// Tables, task lists, strikethrough and bare links, as research reports use them.
const REMARK = [remarkGfm];

function extractText(node: ReactNode): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(extractText).join("");
  if (isValidElement<{ children?: ReactNode }>(node)) return extractText(node.props.children);
  return "";
}

function safeUrlTransform(url: string, key: string): string {
  const trimmed = url.trim();
  if (!trimmed) return "";
  if (key === "src" && SAFE_DATA_IMAGE_RE.test(trimmed)) return trimmed;
  if (key === "href" && trimmed.startsWith("#")) return trimmed;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === "http:" || parsed.protocol === "https:") {
      return parsed.toString();
    }
  } catch {
    return "";
  }
  return "";
}

const components: Components = {
  pre({ children }) {
    if (isValidElement<{ className?: string }>(children) && LANG_RE.test(children.props.className || "")) {
      return <>{children}</>;
    }
    return (
      <pre
        tabIndex={0}
        className="my-3 overflow-x-auto rounded-lg border border-[#232834] bg-[#0F1218] p-3 font-mono text-[12.5px] leading-relaxed text-gray-100 [&>code]:border-0 [&>code]:bg-transparent [&>code]:p-0 [&>code]:font-normal [&>code]:text-inherit"
      >
        {children}
      </pre>
    );
  },
  code({ className, children, ...props }) {
    const match = LANG_RE.exec(className || "");
    if (match) {
      // tabIndex: wide code scrolls sideways, so keyboard users can reach it.
      return (
        <SyntaxHighlighter
          style={vscDarkPlus}
          language={match[1]}
          PreTag="div"
          customStyle={CODE_STYLE}
          tabIndex={0}
        >
          {String(children).replace(/\n$/, "")}
        </SyntaxHighlighter>
      );
    }
    const raw = extractText(children);
    if (raw.includes("\n")) {
      return (
        <code className="block whitespace-pre bg-transparent p-0 font-mono text-[12.5px] text-inherit" {...props}>
          {raw.replace(/\n$/, "")}
        </code>
      );
    }
    return (
      <code
        className="rounded border border-gray-200 bg-gray-100 px-1.5 py-0.5 text-[12px] font-medium text-purple-700"
        {...props}
      >
        {children}
      </code>
    );
  },
  table({ children }) {
    return (
      <div className="my-3 overflow-x-auto rounded-lg border border-border/70">
        <table className="m-0 w-full text-[12px]">{children}</table>
      </div>
    );
  },
  img({ src, alt, title }) {
    const srcStr = typeof src === "string" ? src : "";
    if (SAFE_DATA_IMAGE_RE.test(srcStr)) {
      return (
        // <img> never executes scripts inside data: SVGs; next/image cannot optimize data URLs.
        // eslint-disable-next-line @next/next/no-img-element
        <img src={srcStr} alt={alt ?? ""} title={title} className="max-w-full rounded-lg border border-border" />
      );
    }
    if (srcStr && /^https?:\/\//i.test(srcStr)) {
      return (
        <a
          href={srcStr}
          target="_blank"
          rel="noopener noreferrer"
          className="inline-flex items-center gap-1 rounded border border-border bg-white/80 px-2 py-0.5 text-[11.5px] text-purple-700 hover:bg-white"
        >
          <span>Image: {alt || srcStr}</span>
          <span className="sr-only"> (opens in new tab)</span>
        </a>
      );
    }
    return alt ? <span className="text-[11.5px] text-gray-600">[Image: {alt}]</span> : null;
  },
  // Citations and sources open beside the workspace, never in place of it.
  a({ href, children, title }) {
    if (!href) {
      return <span>{children}</span>;
    }
    if (href.startsWith("#")) {
      return (
        <a href={href} title={title}>
          {children}
        </a>
      );
    }
    const text = extractText(children).trim();
    const citation = /^\[\d+\]$/.test(text);
    return (
      <a
        href={href}
        title={title}
        target="_blank"
        rel="noopener noreferrer"
        className={citation ? "citation-link" : undefined}
      >
        {children}
        <span className="sr-only"> (opens in new tab)</span>
      </a>
    );
  },
};

/** Markdown the agents write, with highlighted code and safe external links. */
function Markdown({ children, className = "" }: { children: string; className?: string }) {
  return (
    <article
      className={`prose prose-sm max-w-none text-gray-800 prose-headings:font-semibold prose-headings:text-gray-900 prose-a:text-purple-700 prose-strong:text-gray-900 prose-code:text-purple-700 prose-code:before:content-none prose-code:after:content-none prose-pre:bg-transparent prose-pre:p-0 prose-table:text-[12px] prose-th:bg-white/50 prose-th:px-2 prose-td:px-2 ${className}`}
    >
      <ReactMarkdown remarkPlugins={REMARK} urlTransform={safeUrlTransform} components={components}>
        {children}
      </ReactMarkdown>
    </article>
  );
}

export default memo(Markdown);
