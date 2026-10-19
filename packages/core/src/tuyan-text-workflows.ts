import MarkdownIt from "markdown-it";

export const MAX_WEBPAGE_BYTES = 10 * 1024 * 1024;

export function assertWebUrl(value: string): URL {
  let url: URL;
  try { url = new URL(value); } catch { throw new Error("请输入有效的网页地址"); }
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) {
    throw new Error("网页地址只支持不含登录信息的 HTTP 或 HTTPS 链接");
  }
  return url;
}

export async function fetchWebpageText(value: string): Promise<string> {
  let url = assertWebUrl(value);
  const signal = AbortSignal.timeout(30_000);
  for (let redirects = 0; redirects <= 5; redirects += 1) {
    const response = await fetch(url, { redirect: "manual", signal, headers: {
      "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/124.0.0.0 Safari/537.36"
    } });
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      await response.body?.cancel();
      const location = response.headers.get("location");
      if (!location || redirects === 5) throw new Error("网页重定向失败或次数过多");
      url = assertWebUrl(new URL(location, url).href);
      continue;
    }
    if (!response.ok) { await response.body?.cancel(); throw new Error(`Failed to fetch URL: ${response.status}`); }
    if (Number(response.headers.get("content-length")) > MAX_WEBPAGE_BYTES) {
      await response.body?.cancel(); throw new Error("网页内容超过 10 MiB 大小限制");
    }
    if (!response.body) throw new Error("网页未返回正文");
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let bytes = 0;
    try {
      for (;;) {
        const item = await reader.read();
        if (item.done) break;
        bytes += item.value.byteLength;
        if (bytes > MAX_WEBPAGE_BYTES) { await reader.cancel(); throw new Error("网页内容超过 10 MiB 大小限制"); }
        chunks.push(item.value);
      }
    } finally { reader.releaseLock(); }
    return Buffer.concat(chunks).toString("utf8");
  }
  throw new Error("网页重定向次数过多");
}

/** 用户输入中的 HTML 作为文字显示；Markdown 链接沿用解析器的协议检查。 */
export function renderSafeHtml(markdown: string): string {
  const body = markdown.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, "");
  const renderer = new MarkdownIt({ html: false, linkify: true, breaks: true });
  const title = (body.match(/^#{1,6}\s+(.+)$/m)?.[1]?.trim() || "工作台文稿")
    .replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;").replaceAll("'", "&#39;");
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}</title>
<style>
* { box-sizing: border-box; }
body { margin: 0; color: #24292f; background: #f6f7f8; font: 17px/1.8 system-ui, -apple-system, "Segoe UI", sans-serif; }
main { max-width: 860px; margin: 32px auto; padding: 40px; background: #fff; overflow-wrap: anywhere; }
h1, h2, h3, h4, h5, h6 { line-height: 1.35; margin: 1.5em 0 .65em; }
h1 { margin-top: 0; font-size: 2em; } h2 { font-size: 1.5em; } h3 { font-size: 1.2em; }
p, ul, ol, blockquote, pre, table { margin: 1em 0; }
a { color: #087f47; text-underline-offset: .15em; }
img { max-width: 100%; height: auto; }
blockquote { margin-left: 0; padding: .25em 1em; border-left: 4px solid #c8d7cf; color: #52615a; }
code { padding: .15em .35em; border-radius: 4px; background: #f1f3f5; font-family: ui-monospace, SFMono-Regular, Consolas, monospace; font-size: .9em; }
pre { padding: 16px; border-radius: 6px; background: #f1f3f5; overflow-x: auto; }
pre code { padding: 0; background: transparent; overflow-wrap: normal; }
table { border-collapse: collapse; display: block; max-width: 100%; overflow-x: auto; }
th, td { padding: 8px 12px; border: 1px solid #d8dee4; text-align: left; }
th { background: #f6f8fa; } hr { border: 0; border-top: 1px solid #d8dee4; margin: 2em 0; }
@media (max-width: 600px) { body { font-size: 16px; } main { margin: 0; padding: 24px 18px; } }
@media print { body { background: #fff; } main { margin: 0; max-width: none; padding: 0; } }
</style>
</head>
<body><main>
${renderer.render(body)}</main></body>
</html>
`;
}

export function assertYoutubeUrl(value: string): void {
  let url: URL;
  try { url = new URL(value); } catch { throw new Error("请输入有效的 YouTube 视频地址"); }
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password ||
    !["youtube.com", "www.youtube.com", "m.youtube.com", "youtu.be", "www.youtu.be"].includes(url.hostname.toLowerCase())) {
    throw new Error("字幕工具只支持 YouTube 视频地址");
  }
}
