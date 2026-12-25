"use client";

import { useEffect, useRef, useState } from "react";
import { Check, Copy } from "lucide-react";
import { toast } from "@/lib/toast";

interface CopyButtonProps {
  text: string;
  /** What gets copied, for the accessible name: "Copy index.html". */
  label: string;
  size?: number;
  className?: string;
}

export default function CopyButton({ text, label, size = 14, className = "icon-btn" }: CopyButtonProps) {
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout>>();
  useEffect(() => () => clearTimeout(timer.current), []);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      // Blocked by the browser, or the page is not served over https.
      toast("Your browser blocked copying. Select the text and copy it by hand.", "error");
      return;
    }
    setCopied(true);
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setCopied(false), 1500);
  };

  return (
    <button type="button" onClick={() => void copy()} disabled={!text} aria-label={`Copy ${label}`} title={`Copy ${label}`} className={className}>
      {copied ? <Check size={size} aria-hidden /> : <Copy size={size} aria-hidden />}
      <span role="status" className="sr-only">
        {copied ? "Copied" : ""}
      </span>
    </button>
  );
}
