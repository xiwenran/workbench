import { TruncatedText } from "./ConversationTimeline.js";

type DirectoryEntry = { name: string; kind: "file" | "directory" };
type DirectoryPreview = { entries: DirectoryEntry[]; total: number; imageOnly: boolean };

export type FilePreview =
  | { path: string; kind: "loading" }
  | { path: string; kind: "error"; message: string }
  | { path: string; kind: "image"; url: string }
  | { path: string; kind: "text"; content: string }
  | { path: string; kind: "directory"; directory: DirectoryPreview };

export function readFilePreview(path: string, value: unknown): FilePreview {
  const data = value && typeof value === "object" ? value as Record<string, unknown> : {};
  const imageOnly = !Array.isArray(data.entries);
  const items = imageOnly ? data.images : data.entries;
  if (Array.isArray(items)) {
    const entries = items.flatMap((item: unknown): DirectoryEntry[] => {
      if (!item || typeof item !== "object") return [];
      const { name, kind } = item as Record<string, unknown>;
      if (typeof name !== "string" || !name || name.startsWith(".") || /[\\/\x00-\x1f\x7f]/.test(name)) return [];
      if (imageOnly) return [{ name, kind: "file" }];
      return kind === "file" || kind === "directory" ? [{ name, kind }] : [];
    });
    const total = imageOnly ? data.total : data.entryTotal;
    return { path, kind: "directory", directory: {
      entries, total: typeof total === "number" && Number.isSafeInteger(total) ? Math.max(total, entries.length) : entries.length, imageOnly
    } };
  }
  if (typeof data.content !== "string" || data.truncated) {
    return { path, kind: "error", message: "文件未完整读取，请在本机查看。" };
  }
  return { path, kind: "text", content: data.content };
}

export function ConversationFilePreview({ file, open, imageFailed }: {
  file: FilePreview;
  open: (path: string) => void;
  imageFailed: () => void;
}) {
  const name = file.path.split(/[\\/]/).filter(Boolean).at(-1) ?? file.path;
  return <section aria-label={file.kind === "directory" ? "文件夹预览" : "文件预览"}>
    <strong>{name}</strong>
    {file.kind === "loading" && <p role="status">正在读取文件…</p>}
    {file.kind === "error" && <p role="alert">{file.message}</p>}
    {file.kind === "image" && <img src={file.url} alt={name} onError={imageFailed} />}
    {file.kind === "text" && (/\.(?:md|markdown)$/i.test(name)
      ? <TruncatedText key={file.path} value={file.content} prose onFileLink={open} />
      : <pre className="conversation__file-preview">{file.content}</pre>)}
    {file.kind === "directory" && <div className="conversation__prose">
      <p>文件夹 · {file.directory.total} {file.directory.imageOnly ? "张可预览图片" : "项"}</p>
      {file.directory.total > file.directory.entries.length && <p>显示前 {file.directory.entries.length} 项。</p>}
      {file.directory.entries.length === 0 ? <p>{file.directory.imageOnly ? "文件夹内没有可预览图片。" : "此文件夹为空。"}</p> :
        <ul>{file.directory.entries.map(entry => {
          const folder = entry.kind === "directory";
          const previewable = folder || /\.(?:md|markdown|txt|csv|tsv|log|json|ya?ml|png|jpe?g|webp|gif)$/i.test(entry.name);
          return <li key={entry.name}>{folder && <span>文件夹 · </span>}{previewable
            ? <button type="button" className="conversation__file-link" onClick={() => open(`${file.path.replace(/[\\/]+$/, "")}/${entry.name}`)}>{entry.name}</button>
            : entry.name}</li>;
        })}</ul>}
    </div>}
  </section>;
}
