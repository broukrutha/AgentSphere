// The files of a workspace: what the user added and what the agents wrote.
import type { WorkspaceEntry } from "@/lib/types";
import type { ArtifactFile } from "@/lib/inferFilename";

// Extensions we know are safe to read as text. Anything else (and not a
// text/* or +json/+xml type) is listed but not read: file.text() on a large
// binary can hang the tab.
const TEXT_EXTENSIONS = [
  ".txt", ".md", ".markdown", ".csv", ".tsv", ".json", ".jsonl",
  ".py", ".js", ".jsx", ".ts", ".tsx", ".mjs", ".cjs",
  ".html", ".htm", ".css", ".scss", ".less",
  ".yml", ".yaml", ".xml", ".toml", ".ini", ".env",
  ".sh", ".bash", ".sql", ".log", ".java", ".c", ".cpp", ".h", ".cs", ".rs", ".go", ".rb", ".php", ".vue", ".svelte",
];

// File contents travel with every prompt, so their combined size is capped:
// past this the models' context windows overflow.
export const MAX_FILE_CONTEXT_CHARS = 300_000;

export function isTextFile(file: { name: string; type: string }): boolean {
  const type = file.type.toLowerCase();
  if (type.startsWith("text/")) return true;
  if (type === "application/json" || type.endsWith("+json")) return true;
  if (type === "application/xml" || type.endsWith("+xml")) return true;
  const name = file.name.toLowerCase();
  if (/^\.env\./.test(name)) return true;
  return TEXT_EXTENSIONS.some((ext) => name.endsWith(ext));
}

const newId = () => `file_${crypto.randomUUID()}`;

// A text file that fits the character budget cannot exceed this many UTF-8 bytes.
const MAX_FILE_BYTES = 4 * MAX_FILE_CONTEXT_CHARS;
const sensitive = (name: string) => /^(?:\.env(?:\..*)?|\.npmrc|id_rsa|credentials\.json)$|\.(?:pem|key)$/i.test(name);

export async function readFiles(files: File[]): Promise<WorkspaceEntry[]> {
  const entries: WorkspaceEntry[] = [];
  // Read sequentially so a large selection does not start every read at once.
  for (const file of files) {
    const entry: WorkspaceEntry = {
      id: newId(), name: file.name, path: file.webkitRelativePath || file.name,
      kind: "file", size: file.size, excluded: sensitive(file.name),
    };
    if (!isTextFile(file)) entry.unavailable = "Unsupported file type";
    else if (file.size > MAX_FILE_BYTES) entry.unavailable = "Too large to read";
    else {
      try {
        const content = await file.text();
        if (content.includes("\0")) entry.unavailable = "Contains binary data";
        else if (content.length === 0) entry.unavailable = "Empty file";
        else entry.content = content;
      } catch {
        entry.unavailable = "Could not read file";
      }
    }
    entries.push(entry);
  }
  return entries;
}

/** Adding a file again replaces the earlier copy instead of listing it twice. */
export function addEntries(current: WorkspaceEntry[], added: WorkspaceEntry[]): WorkspaceEntry[] {
  const byPath = new Map(current.map((entry) => [entry.path, entry]));
  for (const entry of added) {
    const previous = byPath.get(entry.path);
    byPath.set(entry.path, previous?.excluded ? { ...entry, excluded: true } : entry);
  }
  return Array.from(byPath.values());
}

/** Keep uploads and only the latest generated result. Match by full path. */
export function addGenerated(current: WorkspaceEntry[], generated: ArtifactFile[]): WorkspaceEntry[] {
  const previous = new Map(current.map((entry) => [entry.path, entry]));
  const byPath = new Map(current.filter((entry) => !entry.generated).map((entry) => [entry.path, entry]));
  for (const file of generated) {
    const name = file.path.split("/").pop() || file.path;
    const existing = previous.get(file.path);
    byPath.set(file.path, {
      id: existing?.id ?? newId(),
      name,
      path: file.path,
      kind: "file",
      size: new Blob([file.content]).size,
      content: file.content,
      generated: true,
      excluded: existing?.excluded ?? sensitive(name),
    });
  }
  return Array.from(byPath.values());
}

/** Count the exact payload, including headers, before enabling Run. */
export function fileSelection(entries: WorkspaceEntry[]) {
  const selected = entries.filter((entry) => entry.content && !entry.excluded);
  const chars = selected.reduce((total, entry, i) =>
    total + fileHeader(entry).length + entry.content!.length + (i ? 2 : 0), 0);
  return { count: selected.length, chars, overLimit: chars > MAX_FILE_CONTEXT_CHARS };
}

const fileHeader = (entry: WorkspaceEntry) => `--- ${entry.path || entry.name} ---\n`;

/** Never silently drop part of an attachment or cut a Unicode character. */
export function fileContextOf(entries: WorkspaceEntry[]): string {
  if (fileSelection(entries).overLimit) throw new RangeError("Choose fewer files before running.");
  return entries.filter((entry) => entry.content && !entry.excluded)
    .map((entry) => fileHeader(entry) + entry.content).join("\n\n");
}
