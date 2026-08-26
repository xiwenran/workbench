/**
 * YouTube 字幕提取
 *
 * 不依赖外部 CLI 工具，直接解析 YouTube 视频页面内嵌的 ytInitialPlayerResponse，
 * 找到字幕 track 地址后抓取 timedtext XML，转换为纯文本。
 *
 * 优先选中文字幕（zh/zh-Hans），其次英文，再退到首个可用 track。
 */

interface TimedTextEvent {
  segs?: Array<{ utf8?: string }>;
}

interface CaptionTrack {
  baseUrl: string;
  languageCode: string;
  kind?: string;
}

export interface YoutubeTranscriptResult {
  text: string;
  languageCode: string;
  videoId: string;
  title: string;
}

function extractVideoId(url: string): string | null {
  const patterns = [
    /[?&]v=([a-zA-Z0-9_-]{11})/,
    /youtu\.be\/([a-zA-Z0-9_-]{11})/,
    /\/shorts\/([a-zA-Z0-9_-]{11})/,
    /\/embed\/([a-zA-Z0-9_-]{11})/,
  ];
  for (const pat of patterns) {
    const m = url.match(pat);
    if (m?.[1]) return m[1];
  }
  return null;
}

function pickBestTrack(tracks: CaptionTrack[]): CaptionTrack | null {
  // 优先 ASR（自动字幕）之外的人工字幕
  const manual = tracks.filter((t) => t.kind !== "asr");
  const pool = manual.length > 0 ? manual : tracks;

  const pref = ["zh", "zh-Hans", "zh-TW", "en", "en-US", "en-GB"];
  for (const lang of pref) {
    const found = pool.find((t) => t.languageCode === lang || t.languageCode.startsWith(lang));
    if (found) return found;
  }
  return pool[0] ?? null;
}

function parseTimedTextXml(xml: string): string {
  // YouTube timedtext 格式：<text start="..." dur="...">内容</text>
  const matches = [...xml.matchAll(/<text[^>]*>([\s\S]*?)<\/text>/g)];
  const lines = matches.map((m) => {
    // 解码 HTML 实体
    return (m[1] ?? "")
      .replace(/&#39;/g, "'")
      .replace(/&amp;/g, "&")
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">")
      .replace(/&quot;/g, '"')
      .replace(/\n/g, " ")
      .trim();
  });
  // 去重相邻重复行（YouTube 字幕经常滚动重复）
  const deduped: string[] = [];
  for (const line of lines) {
    if (!line) continue;
    if (deduped.at(-1) === line) continue;
    deduped.push(line);
  }
  return deduped.join("\n");
}

function parseTimedTextJson3(json: string): string {
  // json3 格式：{ events: [{ segs: [{ utf8: "..." }] }] }
  const data = JSON.parse(json) as { events?: TimedTextEvent[] };
  const lines = (data.events ?? []).flatMap((ev) =>
    (ev.segs ?? []).map((s) => (s.utf8 ?? "").replace(/\n/g, " ").trim())
  );
  const deduped: string[] = [];
  for (const line of lines) {
    if (!line || line === "\n") continue;
    if (deduped.at(-1) === line) continue;
    deduped.push(line);
  }
  return deduped.join("\n");
}

export async function extractYoutubeTranscript(
  url: string,
  fetchFn: (url: string) => Promise<string>
): Promise<YoutubeTranscriptResult> {
  const videoId = extractVideoId(url);
  if (!videoId) {
    throw new Error("无法识别 YouTube 视频地址，请检查链接格式。");
  }

  // 拉取视频页面 HTML
  const html = await fetchFn(`https://www.youtube.com/watch?v=${videoId}`);

  // 提取 ytInitialPlayerResponse JSON
  const jsonMatch = html.match(/ytInitialPlayerResponse\s*=\s*(\{.+?\});(?:\s*(?:var|const|let)\s+\w|<\/script>)/s);
  if (!jsonMatch?.[1]) {
    throw new Error("无法解析视频信息，YouTube 页面结构可能已更新。");
  }

  // 只解析需要的字段，避免解析整个超大 JSON
  let playerResponse: {
    videoDetails?: { title?: string };
    captions?: {
      playerCaptionsTracklistRenderer?: {
        captionTracks?: CaptionTrack[];
      };
    };
  };

  try {
    playerResponse = JSON.parse(jsonMatch[1]);
  } catch {
    throw new Error("无法解析视频数据 JSON。");
  }

  const title = playerResponse.videoDetails?.title ?? "";
  const captionTracks =
    playerResponse.captions?.playerCaptionsTracklistRenderer?.captionTracks ?? [];

  if (captionTracks.length === 0) {
    throw new Error("该视频没有可用字幕。请尝试有字幕的视频，或手动粘贴内容。");
  }

  const track = pickBestTrack(captionTracks);
  if (!track) {
    throw new Error("找不到合适的字幕轨道。");
  }

  // 优先用 json3 格式，更稳定
  const trackUrl = track.baseUrl.includes("fmt=")
    ? track.baseUrl
    : `${track.baseUrl}&fmt=json3`;

  let transcriptText: string;
  try {
    const rawJson = await fetchFn(trackUrl);
    transcriptText = parseTimedTextJson3(rawJson);
  } catch {
    // 回退到 XML 格式
    const rawXml = await fetchFn(track.baseUrl);
    transcriptText = parseTimedTextXml(rawXml);
  }

  if (!transcriptText.trim()) {
    // YouTube 侧限制：字幕轨存在、请求返回 200，但 body 为空——需要 POT token 等鉴权参数
    // 才能取到真实字幕，第三方直接抓取已被封。这不是本地网络或代码问题。
    throw new Error(
      "YouTube 已限制第三方直接获取字幕（接口返回空内容）。建议先用 yt-dlp 等工具把字幕下载到本地，再用「粘贴文本」或「本地文件」导入。"
    );
  }

  return {
    text: transcriptText,
    languageCode: track.languageCode,
    videoId,
    title,
  };
}
