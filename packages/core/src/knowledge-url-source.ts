import { createHash } from "node:crypto";
import { parseHTML } from "linkedom";
import { htmlToMarkdown } from "./content-workflows.js";
import { publicUrl, readPublic, type HttpDocument } from "./social-research/http.js";
import { KNOWLEDGE_INTAKE_LIMITS, type KnowledgeUrlSource } from "./knowledge-intake-types.js";

/** Public, unauthenticated source data only. The host selects this reader, never the model. */
export async function readKnowledgeUrlSource(originalUrl: string, read: (url: string) => Promise<HttpDocument> = readPublic, now = Date.now): Promise<KnowledgeUrlSource> {
  const url = publicUrl(originalUrl).href;
  const document = await read(url);
  const finalUrl = publicUrl(document.url).href;
  if (Buffer.byteLength(document.body) > 3 * 1024 * 1024) throw new Error("来源响应超过 3 MiB 限制");
  const type = document.contentType.split(";")[0]!.trim().toLowerCase();
  let title: string | null = null;
  let body: string;
  if (["text/html", "application/xhtml+xml"].includes(type)) {
    const { document: html } = parseHTML(document.body);
    const content = html.querySelector("article, main, #js_content") ?? html.body;
    if (/(?:^|\/)(?:login|signin|sign-in|auth)(?:\/|$)/i.test(new URL(finalUrl).pathname) || html.querySelector('input[type="password"]') || /(?:登录后(?:查看|阅读)|请先登录|sign in to (?:continue|read)|log in to (?:continue|read))/i.test(content.textContent ?? "")) throw new Error("来源需要登录或验证，请提供可公开访问的正文");
    title = html.querySelector("title")?.textContent?.trim() || html.querySelector("h1")?.textContent?.trim() || null;
    for (const node of html.querySelectorAll("head, script, style, noscript, nav, header, footer, form")) node.remove();
    body = htmlToMarkdown(html.toString());
  } else if (["text/plain", "text/markdown"].includes(type)) {
    body = document.body.trim();
  } else throw new Error(`来源格式无法作为公开正文读取：${type || "缺少 Content-Type"}`);
  if (!body.replace(/[^\p{L}\p{N}]/gu, "").trim() || body.replace(/[^\p{L}\p{N}]/gu, "").length < 20) throw new Error("来源没有可用正文，请粘贴完整资料");
  if (Buffer.byteLength(body) > KNOWLEDGE_INTAKE_LIMITS.contextBytes) throw new Error("来源正文超过 128 KiB 限制");
  return { kind: "public_url", originalUrl, finalUrl, retrievedAt: new Date(now()).toISOString(), title, body, sha256: createHash("sha256").update(body).digest("hex"), responseSha256: createHash("sha256").update(document.body).digest("hex"), missingFields: title ? [] : ["title"] };
}
