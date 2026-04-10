/**
 * X (Twitter) 帖子导入
 *
 * 使用 Twitter oEmbed API（免费，无需认证）提取单条推文内容。
 * oEmbed 端点：https://publish.twitter.com/oembed?url=<tweet_url>
 *
 * 支持格式：
 * - https://twitter.com/user/status/123
 * - https://x.com/user/status/123
 * - https://t.co/xxx（短链，会被 oEmbed 解析）
 */

export interface XImportResult {
  /** 作者名 */
  author: string;
  /** 原始链接 */
  url: string;
  /** 推文正文（纯文本，已去除 HTML） */
  text: string;
}

/** 粗略验证是否为 X/Twitter 帖子 URL */
export function isXPostUrl(url: string): boolean {
  return /^https?:\/\/(www\.)?(twitter|x)\.com\/.+\/status\/\d+/.test(url.trim());
}

/** 从 oEmbed HTML 中提取纯文本 */
function stripHtml(html: string): string {
  return html
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<p[^>]*>/gi, "\n")
    .replace(/<\/p>/gi, "\n")
    .replace(/<a[^>]*>(.*?)<\/a>/gi, "$1")
    .replace(/<[^>]+>/g, "")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export async function extractXPost(
  url: string,
  fetchFn: (url: string) => Promise<string>
): Promise<XImportResult> {
  const oEmbedUrl = `https://publish.twitter.com/oembed?url=${encodeURIComponent(url)}&omit_script=true`;

  let body: string;
  try {
    body = await fetchFn(oEmbedUrl);
  } catch (err) {
    throw new Error(
      `无法访问 X 帖子（可能需要网络代理）：${err instanceof Error ? err.message : String(err)}`
    );
  }

  let data: { html?: string; author_name?: string; url?: string };
  try {
    data = JSON.parse(body) as typeof data;
  } catch {
    throw new Error("X oEmbed API 返回格式异常，请检查链接是否正确。");
  }

  if (!data.html) {
    throw new Error("未能获取帖子内容，请确认链接为公开帖子。");
  }

  // oEmbed HTML 是一个 <blockquote>，里面第一个 <p> 是正文
  const blockquoteMatch = /<blockquote[^>]*>([\s\S]*?)<\/blockquote>/i.exec(data.html);
  const innerHtml = blockquoteMatch ? blockquoteMatch[1]! : data.html;

  // 去掉末尾的作者 / 日期行（通常是最后一个 <a> 标签）
  const cleanedHtml = innerHtml
    .replace(/&mdash;[^<]*<a[^>]*>[^<]*<\/a>/gi, "")
    .replace(/— <a[^>]*>[^<]*<\/a>/gi, "");

  const text = stripHtml(cleanedHtml);

  return {
    author: data.author_name ?? "",
    url: data.url ?? url,
    text
  };
}
