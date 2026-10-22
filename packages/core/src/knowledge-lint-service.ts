import fs from "node:fs/promises";
import { constants } from "node:fs";
import path from "node:path";
import os from "node:os";
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import { KnowledgeLibraryError, type KnowledgeLibrary } from "./knowledge-library.js";

export const LINT_SOURCE_HASHES: Record<string, string> = {
  "lint.py": "3e8e44d1a1ac65dbe4a39c657698a776e32946047cd1c0bf20a6450eecd12440",
  "graph.py": "25cbcd4965cc2e41c1a05cfc9a32808ac4ef2151386423c690410d26a610ec58",
  "health.py": "ac5097ecf420962aa7906ff8ddc35295d02d256f30aa53f3e7e578a057c54cfe",
  "community.py": "76cc4fcdf8051e90a09a97eb1d5a6bea2dc60a143dae1c800fe24fce099aebd7",
  "signals.py": "852715a20a16cacea5ad9ce0ad69d31f07f36efc80d6f195ab2c548d681228a5",
  "report.py": "a1cd20a662280b8d538287827a45ae46f99688e33d7e5f3522f2b312c3e1a996",
  "fm_compat.py": "65c1cfbcc5a735132c6dcb9405dc3a1f23edbc59126d45a0b1779e20f4fee375",
  "nx_compat.py": "a888b39d4a05dd7ada5199aa663f4bb7db42cddb3efe86a1ede2cc4b85037b06"
};
export const LINT_LIMITS = { documents: 100, bytes: 4 * 1024 * 1024, directories: 100, outputBytes: 2 * 1024 * 1024, timeoutMs: 15000 };
type Document = { path: string; content: string; modifiedAt: string };
export interface LintSummary {
  file_count: number; link_count: number; community_count: number;
  suggestions: { page_a: string; page_b: string; score: number; reasons: string[]; title_a?: string; title_b?: string }[];
  zero_backlinks: { path: string; title: string }[];
  loose_communities: { members: string[]; [key: string]: unknown }[];
  health_issues: { path: string; type: string; detail: string }[];
}
export interface KnowledgeLintResult {
  scope: string[]; documentsRead: number; bytesRead: number; truncated: boolean; notices: string[];
  sourceVersion: string; summary: LintSummary; markdown: string;
}
type Payload = { sources: Record<string, string>; documents: Document[]; today: string };
type Runner = (payload: Payload) => Promise<unknown>;
const fail = (message: string, code: string): never => { throw new KnowledgeLibraryError(message, code, 500); };

// 固定适配代码；原检查模块来自已核验源码，正文仅经 JSON stdin 传入。
export const LINT_ADAPTER = String.raw`
import sys,json,types
from datetime import date,datetime
from pathlib import PurePosixPath
if sys.version_info < (3,10): raise RuntimeError("Python 3.10+ required")
data=json.load(sys.stdin)
for name in ["fm_compat","nx_compat","graph","signals","community","health","report"]:
    module=types.ModuleType(name)
    sys.modules[name]=module
    exec(compile(data["sources"][name+".py"], "verified-source/"+name+".py", "exec"),module.__dict__)
import graph,signals,community,health,report
class MemoryPath:
    def __init__(self,rel,modified):
        self.rel=PurePosixPath(rel)
        self.modified=datetime.fromisoformat(modified.replace("Z","+00:00")).timestamp()
    def stat(self): return types.SimpleNamespace(st_mtime=self.modified)
    def __str__(self): return str(self.rel)
pages={}
for item in data["documents"]:
    rel=item["path"]
    post=graph.load_post(item["content"])
    p=PurePosixPath(rel)
    pages[rel]=graph.Page(MemoryPath(rel,item["modifiedAt"]),rel,str(p.with_suffix("")),str(post.metadata.get("title") or p.stem),dict(post.metadata),post.content,item["content"],graph.extract_wikilinks(post.content))
graph.load_pages=lambda unused: pages
g,pages=graph.build_graph(None)
today=date.fromisoformat(data["today"])
c=community.analyze_communities(g,pages)
summary=dict(vault_path="本次授权范围子图",file_count=g.number_of_nodes(),link_count=g.number_of_edges(),community_count=c["community_count"],suggestions=signals.suggest_links(g,pages,top_n=20),zero_backlinks=c["zero_backlinks"],loose_communities=c["loose_communities"],health_issues=health.analyze_health(pages,today=today))
print(json.dumps(dict(summary=summary,markdown=report.render_report(summary,generated_on=today,output_path="仅内存预览，未保存")),ensure_ascii=False,allow_nan=False))
`;

export async function runLintPython(payload: Payload, candidates = process.platform === "win32" ? [
  ...["Python313", "Python312", "Python311", "Python310"].map((version) => path.join(os.homedir(), "AppData", "Local", "Programs", "Python", version, "python.exe")),
  "C:\\Windows\\py.exe"
] : ["/opt/homebrew/bin/python3", "/usr/local/bin/python3", "/usr/bin/python3"]): Promise<unknown> {
  for (const executable of candidates) {
    const result = await new Promise<{ missing?: boolean; value?: unknown }>((resolve, reject) => {
      const child = spawn(executable, [...(path.basename(executable) === "py.exe" ? ["-3"] : []), "-I", "-S", "-B", "-c", LINT_ADAPTER], { stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
      let output = ""; let bytes = 0; let finished = false; const decoder = new StringDecoder("utf8");
      const end = (error?: Error, value?: unknown, missing = false) => { if (finished) return; finished = true; clearTimeout(timer); error ? reject(error) : resolve({ value, missing }); };
      const timer = setTimeout(() => { child.kill(); end(new KnowledgeLibraryError("巡检超时，请缩小允许目录", "LINT_TIMEOUT", 500)); }, LINT_LIMITS.timeoutMs);
      child.on("error", (error: NodeJS.ErrnoException) => error.code === "ENOENT" ? end(undefined, undefined, true) : end(new KnowledgeLibraryError("无法启动巡检 Python", "PYTHON_FAILED", 500)));
      child.stdout.on("data", (chunk: Buffer) => { bytes += chunk.length; if (bytes > LINT_LIMITS.outputBytes) { child.kill(); end(new KnowledgeLibraryError("巡检输出超过上限", "LINT_OUTPUT_LIMIT", 500)); } else output += decoder.write(chunk); });
      // 错误内容可能含正文，不回传或保存 stderr。
      child.stderr.on("data", (chunk: Buffer) => { bytes += chunk.length; if (bytes > LINT_LIMITS.outputBytes) { child.kill(); end(new KnowledgeLibraryError("巡检输出超过上限", "LINT_OUTPUT_LIMIT", 500)); } });
      child.stdin.on("error", () => undefined);
      child.on("close", (code) => {
        if (code !== 0) return end(new KnowledgeLibraryError("原检查执行失败，请检查 Python 3.10+ 与文档格式", "LINT_EXECUTION_FAILED", 500));
        try { end(undefined, JSON.parse(output + decoder.end())); } catch { end(new KnowledgeLibraryError("巡检返回无效 JSON", "LINT_INVALID_RESPONSE", 500)); }
      });
      child.stdin.end(JSON.stringify(payload));
    });
    if (!result.missing) return result.value;
  }
  return fail("未找到 Python 3.10+，请先配置本机 Python；未自动安装", "PYTHON_MISSING");
}

export class KnowledgeLintService {
  constructor(private library: KnowledgeLibrary, private options: { sourceDirectory?: string; runner?: Runner; assertResources?: () => Promise<void> } = {}) {}
  async run(): Promise<KnowledgeLintResult> {
    await this.options.assertResources?.();
    const status = await this.library.status();
    if (!status.connection || !status.connection.enabled || !status.health.ok) throw new KnowledgeLibraryError(status.health.error || "知识库未启用", "LINT_NOT_CONNECTED", 403);
    const connection = status.connection;
    const scope = [...connection.allowedDirectories];
    const queue = scope.filter((dir, i) => !scope.some((other, n) => i !== n && (other === "." || dir.startsWith(other + "/"))));
    const documents: Document[] = []; const seen = new Set<string>(); const notices: string[] = [];
    let bytesRead = 0; let directories = 0; let truncated = false;
    outer: while (queue.length) {
      if (++directories > LINT_LIMITS.directories) { truncated = true; notices.push("达到 100 个目录预算"); break; }
      const directory = queue.shift()!;
      let list;
      try { list = await this.library.list(directory, connection); }
      catch (error) { if (error instanceof KnowledgeLibraryError && error.code === "PATH_UNREADABLE") { truncated = true; notices.push(`目录读取失败：${directory}`); continue; } throw error; }
      if (list.truncated) { truncated = true; notices.push(`目录列表截断：${directory}`); }
      for (const entry of list.entries) {
        if (entry.type === "directory") { queue.push(entry.path); continue; }
        if (seen.has(entry.path)) continue;
        if (documents.length >= LINT_LIMITS.documents) { truncated = true; notices.push("达到 100 篇预算"); break outer; }
        let document;
        try { document = await this.library.read(entry.path, connection); }
        catch (error) { if (error instanceof KnowledgeLibraryError && ["FILE_TOO_LARGE", "PATH_UNREADABLE", "PATH_MISSING"].includes(error.code)) { truncated = true; notices.push(`文档读取失败：${entry.path}（${error.code}）`); continue; } throw error; }
        const bytes = Buffer.byteLength(document.content);
        if (bytesRead + bytes > LINT_LIMITS.bytes) { truncated = true; notices.push("达到累计 4 MiB 正文预算"); break outer; }
        if (!Number.isFinite(Date.parse(document.modifiedAt))) return fail("文档修改时间无效", "LINT_INVALID_DOCUMENT");
        documents.push({ path: document.path, content: document.content, modifiedAt: document.modifiedAt }); seen.add(entry.path); bytesRead += bytes;
      }
    }
    if (!documents.length) throw new KnowledgeLibraryError("本次范围没有可巡检文档，不能据此判断知识库健康", "LINT_EMPTY_SCOPE", 400);
    const sources: Record<string, string> = {};
    const directory = this.options.sourceDirectory || path.join(os.homedir(), "Echo", "scripts", "obsidian_lint");
    for (const [name, hash] of Object.entries(LINT_SOURCE_HASHES)) {
      const target = path.join(directory, name);
      try {
        if (await fs.realpath(directory) !== directory || await fs.realpath(target) !== target) return fail("巡检来源必须为真实普通文件", "LINT_SOURCE_INVALID");
        const handle = await fs.open(target, constants.O_RDONLY | constants.O_NOFOLLOW);
        try { const stat = await handle.stat(); if (!stat.isFile() || stat.size > 65536) return fail("巡检来源类型无效", "LINT_SOURCE_INVALID");
          const buffer = Buffer.alloc(65537); let total = 0;
          while (total < buffer.length) { const { bytesRead } = await handle.read(buffer, total, buffer.length - total, null); if (!bytesRead) break; total += bytesRead; }
          if (total > 65536) return fail("巡检来源超过大小上限", "LINT_SOURCE_INVALID");
          const content = buffer.subarray(0, total); if (createHash("sha256").update(content).digest("hex") !== hash) return fail("巡检来源版本已变化，需要重新适配核验", "LINT_SOURCE_CHANGED"); sources[name] = content.toString("utf8");
        } finally { await handle.close(); }
      } catch (error) { if (error instanceof KnowledgeLibraryError) throw error; return fail("巡检原检查源码不可读取，尚未安装来源副本", "LINT_SOURCE_MISSING"); }
    }
    await this.library.assertConnection(connection);
    const output = await (this.options.runner || runLintPython)({ sources, documents, today: new Date().toISOString().slice(0, 10) });
    await this.library.assertConnection(connection);
    if (!output || typeof output !== "object") return fail("巡检返回结构无效", "LINT_INVALID_RESPONSE");
    const { summary, markdown } = output as { summary: LintSummary; markdown: string };
    const inScope = (value: unknown) => typeof value === "string" && seen.has(value);
    if (!summary || typeof markdown !== "string" || Buffer.byteLength(markdown) > LINT_LIMITS.outputBytes || summary.file_count !== documents.length || !Number.isInteger(summary.link_count) || summary.link_count < 0 || summary.link_count > documents.length * (documents.length - 1) || !Number.isInteger(summary.community_count) || summary.community_count < 0 || summary.community_count > documents.length || ![summary.suggestions, summary.zero_backlinks, summary.loose_communities, summary.health_issues].every(Array.isArray) ||
      !summary.suggestions.every((item) => item && inScope(item.page_a) && inScope(item.page_b) && Number.isFinite(item.score) && Array.isArray(item.reasons) && item.reasons.every((reason) => typeof reason === "string")) ||
      !summary.zero_backlinks.every((item) => item && inScope(item.path) && typeof item.title === "string") ||
      !summary.loose_communities.every((item) => item && Array.isArray(item.members) && item.members.every(inScope)) ||
      !summary.health_issues.every((item) => item && inScope(item.path) && typeof item.type === "string" && typeof item.detail === "string")) return fail("巡检返回结构无效", "LINT_INVALID_RESPONSE");
    return { scope, documentsRead: documents.length, bytesRead, truncated, notices, sourceVersion: createHash("sha256").update(JSON.stringify(LINT_SOURCE_HASHES)).digest("hex"), summary, markdown };
  }
}
