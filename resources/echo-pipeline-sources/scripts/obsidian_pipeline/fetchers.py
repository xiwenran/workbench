"""fetchers.py — 抓取层（含失败降级）。

设计原则
--------
1. 依赖注入：所有真实网络调用通过 FetchBackend 协议传入；测试时传 MockBackend，
   生产时传 RealBackend。不把 pytest 绑死到真实网络。
2. 降级优先：抓不到正文时，不抛异常，而是产出合法的 StandardSourceObject
   （fetch_state=fetch-failed/raw-link/manual-note）。
3. 不重建 schema：StandardSourceObject / FetchState / SourceType 全部从 schema.py 导入。

当前能力边界
-----------
公众号（wechat_article）：
  - 候选链路：WebFetch → curl（HTTP GET）
  - mp.weixin.qq.com 公开链接可尝试直接抓，成功率中等；
    需要微信客户端登录态的私信链接无法自动抓取，一律降级为 raw-link/manual-note。
  - **不宣称完整自动支持**：抓取依赖公开可访问性，无法绕过微信 OAuth。

普通网页（webpage）：
  - WebFetch → curl，JS 渲染页面降级为 raw-link。

GitHub（github）：
  - raw.githubusercontent.com 直接 GET，私有 repo 降级为 raw-link。

X/Twitter（source_type=webpage，notes 标注）：
  - 三级 fallback 链（无需登录态）：
    1. FxEmbed API（api.fxtwitter.com）→ 结构化 JSON，首选
    2. X Syndication API（cdn.syndication.twimg.com）→ 官方内部 CDN，次选
    3. oEmbed（publish.x.com/oembed）→ HTML 解析，兜底
    4. manual-note 降级（全部失败时）
"""

from __future__ import annotations

import hashlib
import json
import re
import urllib.parse
from dataclasses import dataclass, field
from datetime import datetime, timezone
from typing import Optional, Protocol

from scripts.obsidian_router.schema import StandardSourceObject

# ---------------------------------------------------------------------------
# FetchBackend 协议（依赖注入点）
# ---------------------------------------------------------------------------


class FetchBackend(Protocol):
    """抓取后端协议。测试时用 MockBackend；生产时用 RealBackend。"""

    def get(self, url: str, timeout: int = 15) -> "FetchResponse":
        """HTTP GET，返回 FetchResponse。失败时返回 status_code != 200 的对象。"""
        ...


@dataclass
class FetchResponse:
    status_code: int
    text: str           # 响应正文（HTML/文本/空）
    content_type: str = ""
    error_message: str = ""  # 非空时表示网络层异常


# ---------------------------------------------------------------------------
# RealBackend（生产用；依赖标准库，不引入第三方）
# ---------------------------------------------------------------------------


class RealBackend:
    """用标准库 urllib 做真实 HTTP GET。"""

    def get(self, url: str, timeout: int = 15) -> FetchResponse:
        import urllib.request
        import urllib.error

        headers = {
            "User-Agent": (
                "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) "
                "AppleWebKit/537.36 (KHTML, like Gecko) "
                "Chrome/124.0.0.0 Safari/537.36"
            ),
            "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
        }
        req = urllib.request.Request(url, headers=headers)
        try:
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                charset = _extract_charset(resp.headers.get("Content-Type", "")) or "utf-8"
                try:
                    text = resp.read().decode(charset, errors="replace")
                except Exception:
                    text = resp.read().decode("utf-8", errors="replace")
                return FetchResponse(
                    status_code=resp.status,
                    text=text,
                    content_type=resp.headers.get("Content-Type", ""),
                )
        except urllib.error.HTTPError as exc:
            return FetchResponse(
                status_code=exc.code,
                text="",
                error_message=str(exc),
            )
        except Exception as exc:
            return FetchResponse(
                status_code=0,
                text="",
                error_message=str(exc),
            )


# ---------------------------------------------------------------------------
# MockBackend（测试用）
# ---------------------------------------------------------------------------


class MockBackend:
    """可预设 URL → FetchResponse 映射的测试后端。"""

    def __init__(self, responses: dict[str, FetchResponse]):
        self._responses = responses

    def get(self, url: str, timeout: int = 15) -> FetchResponse:
        if url in self._responses:
            return self._responses[url]
        # 默认返回 404
        return FetchResponse(status_code=404, text="", error_message="mock: url not found")


# ---------------------------------------------------------------------------
# 内容提取辅助
# ---------------------------------------------------------------------------

# 公众号正文常见容器 id/class（HTML 特征匹配，不引入 bs4）
_WECHAT_CONTENT_PATTERNS: list[re.Pattern] = [
    re.compile(r'id=["\']js_content["\'][^>]*>([\s\S]*?)</div>', re.IGNORECASE),
    re.compile(r'class=["\'][^"\']*rich_media_content[^"\']*["\'][^>]*>([\s\S]*?)</div>', re.IGNORECASE),
]

_WECHAT_TITLE_PATTERNS: list[re.Pattern] = [
    re.compile(r'<h1[^>]*class=["\'][^"\']*rich_media_title[^"\']*["\'][^>]*>([\s\S]*?)</h1>', re.IGNORECASE),
    re.compile(r'<meta\s+property=["\']og:title["\'][^>]*content=["\']([^"\']+)["\']', re.IGNORECASE),
    re.compile(r'<title>([^<]+)</title>', re.IGNORECASE),
]

_WECHAT_AUTHOR_PATTERNS: list[re.Pattern] = [
    re.compile(r'id=["\']js_name["\'][^>]*>([\s\S]*?)</a>', re.IGNORECASE),
    re.compile(r'var\s+nickname\s*=\s*["\']([^"\']+)["\']', re.IGNORECASE),
]

_GENERIC_TITLE_PATTERNS: list[re.Pattern] = [
    re.compile(r'<meta\s+property=["\']og:title["\'][^>]*content=["\']([^"\']+)["\']', re.IGNORECASE),
    re.compile(r'<h1[^>]*>([^<]+)</h1>', re.IGNORECASE),
    re.compile(r'<title>([^<]+)</title>', re.IGNORECASE),
]

_GITHUB_README_PATTERN = re.compile(
    r'<article[^>]*class=["\'][^"\']*markdown-body[^"\']*["\'][^>]*>([\s\S]*?)</article>',
    re.IGNORECASE,
)


def _strip_tags(html: str) -> str:
    """简单移除 HTML 标签，保留文本内容。"""
    text = re.sub(r"<[^>]+>", " ", html)
    text = re.sub(r"&nbsp;", " ", text)
    text = re.sub(r"&amp;", "&", text)
    text = re.sub(r"&lt;", "<", text)
    text = re.sub(r"&gt;", ">", text)
    text = re.sub(r"&#\d+;", "", text)
    text = re.sub(r"\s+", " ", text).strip()
    return text


def _extract_by_patterns(html: str, patterns: list[re.Pattern]) -> Optional[str]:
    for pat in patterns:
        m = pat.search(html)
        if m:
            raw = m.group(1) if m.lastindex and m.lastindex >= 1 else ""
            return _strip_tags(raw).strip() or None
    return None


def _sha256(text: str) -> str:
    return "sha256:" + hashlib.sha256(text.encode("utf-8")).hexdigest()


def _now_iso() -> str:
    return datetime.now(tz=timezone.utc).isoformat()


def _extract_charset(content_type: str) -> Optional[str]:
    m = re.search(r"charset=([^\s;]+)", content_type, re.IGNORECASE)
    return m.group(1) if m else None


def _is_meaningful_content(text: str, min_chars: int = 100) -> bool:
    """判断提取的文本是否有实质内容（排除空壳 HTML）。"""
    return bool(text) and len(text.strip()) >= min_chars


# ---------------------------------------------------------------------------
# 各渠道抓取函数
# ---------------------------------------------------------------------------


def _fetch_wechat(
    url: str,
    backend: FetchBackend,
    intent_type: Optional[str],
) -> StandardSourceObject:
    """公众号抓取。候选链路：HTTP GET（单次）。

    能力边界：
    - 公开的 mp.weixin.qq.com 链接可尝试抓取，成功率取决于服务端响应
    - 需要微信登录态的私信链接：一律降级 raw-link（needs_human=True）
    - 图片防盗链：文字内容仍可提取，图片将缺失（已知限制）
    """
    resp = backend.get(url)

    obj = StandardSourceObject(
        intent_type=intent_type,
        source_type="wechat_article",
        source_locator=url,
        canonical_url=url,
        raw_level="raw-lite",
        captured_at=_now_iso(),
        language="zh",
    )

    if resp.status_code != 200 or not resp.text:
        obj.fetch_state = "fetch-failed"
        return obj

    html = resp.text

    # 检测是否被重定向到微信下载页（需登录）
    if "weixin.qq.com/r/" in html or "wx-login" in html or "weixin_loading" in html:
        obj.fetch_state = "raw-link"
        return obj

    title = _extract_by_patterns(html, _WECHAT_TITLE_PATTERNS)
    author = _extract_by_patterns(html, _WECHAT_AUTHOR_PATTERNS)

    # 尝试提取正文
    content = _extract_by_patterns(html, _WECHAT_CONTENT_PATTERNS)
    if not content:
        # 宽松回退：抓 <body> 内文本
        body_m = re.search(r"<body[^>]*>([\s\S]*?)</body>", html, re.IGNORECASE)
        if body_m:
            content = _strip_tags(body_m.group(1))

    if _is_meaningful_content(content or ""):
        obj.fetch_state = "fetched-text"
        obj.title = title
        obj.author = author
        obj.content_markdown = content
        obj.content_excerpt = (content or "")[:300]
        obj.content_hash = _sha256(content or "")
    else:
        # 抓到 HTML 但无法提取有效正文 → fetch-failed
        obj.fetch_state = "fetch-failed"
        obj.title = title  # 至少保留标题

    return obj


def _fetch_webpage(
    url: str,
    backend: FetchBackend,
    intent_type: Optional[str],
    source_type: str = "webpage",
) -> StandardSourceObject:
    """普通网页抓取。"""
    resp = backend.get(url)

    obj = StandardSourceObject(
        intent_type=intent_type,
        source_type=source_type,
        source_locator=url,
        canonical_url=url,
        raw_level="raw-lite",
        captured_at=_now_iso(),
        language="zh",
    )

    if resp.status_code != 200 or not resp.text:
        obj.fetch_state = "fetch-failed"
        return obj

    html = resp.text
    title = _extract_by_patterns(html, _GENERIC_TITLE_PATTERNS)

    # 尝试提取正文
    body_m = re.search(r"<body[^>]*>([\s\S]*?)</body>", html, re.IGNORECASE)
    if body_m:
        content = _strip_tags(body_m.group(1))
    else:
        content = _strip_tags(html)

    if _is_meaningful_content(content or ""):
        obj.fetch_state = "fetched-text"
        obj.title = title
        obj.content_markdown = content
        obj.content_excerpt = (content or "")[:300]
        obj.content_hash = _sha256(content or "")
    else:
        obj.fetch_state = "fetch-failed"
        obj.title = title

    return obj


def _fetch_github(
    url: str,
    backend: FetchBackend,
    intent_type: Optional[str],
) -> StandardSourceObject:
    """GitHub 抓取。对 github.com 页面 URL，尝试转换为 raw.githubusercontent.com。"""
    obj = StandardSourceObject(
        intent_type=intent_type,
        source_type="github",
        source_locator=url,
        canonical_url=url,
        raw_level="raw-lite",
        captured_at=_now_iso(),
        language="zh",
    )

    # 尝试将 github.com/user/repo/blob/branch/path 转为 raw URL
    raw_url = _github_to_raw_url(url)
    fetch_url = raw_url if raw_url else url

    resp = backend.get(fetch_url)

    if resp.status_code in (401, 403, 404):
        # 私有 repo 或不存在
        obj.fetch_state = "fetch-failed"
        return obj

    if resp.status_code != 200 or not resp.text:
        obj.fetch_state = "fetch-failed"
        return obj

    text = resp.text

    # 如果是 raw 文本/markdown，直接用
    if raw_url:
        obj.fetch_state = "fetched-text"
        obj.content_markdown = text
        obj.content_excerpt = text[:300]
        obj.content_hash = _sha256(text)
        # 从 URL 推断标题
        path_parts = fetch_url.rstrip("/").split("/")
        obj.title = path_parts[-1] if path_parts else url
        return obj

    # 普通 github.com 页面：提取 README markdown body
    content = _extract_by_patterns(text, [_GITHUB_README_PATTERN])
    if not content:
        content = _strip_tags(text)

    if _is_meaningful_content(content or ""):
        obj.fetch_state = "fetched-text"
        title = _extract_by_patterns(text, _GENERIC_TITLE_PATTERNS)
        obj.title = title
        obj.content_markdown = content
        obj.content_excerpt = (content or "")[:300]
        obj.content_hash = _sha256(content or "")
    else:
        obj.fetch_state = "fetch-failed"

    return obj


def _github_to_raw_url(url: str) -> Optional[str]:
    """将 github.com/.../blob/... URL 转换为 raw.githubusercontent.com URL。"""
    pattern = re.compile(
        r"https?://github\.com/([^/]+)/([^/]+)/blob/([^/]+)/(.+)",
        re.IGNORECASE,
    )
    m = pattern.match(url)
    if m:
        user, repo, branch, path = m.group(1), m.group(2), m.group(3), m.group(4)
        return f"https://raw.githubusercontent.com/{user}/{repo}/{branch}/{path}"
    return None


# ---------------------------------------------------------------------------
# X/Twitter 抓取（三级 fallback 链）
# ---------------------------------------------------------------------------

_TWITTER_URL_PATTERN = re.compile(
    r"https?://(?:www\.)?(?:twitter\.com|x\.com)/[^/]+/status/(\d+)",
    re.IGNORECASE,
)

# oEmbed 正文提取：<p lang="..." dir="...">TEXT</p>
_OEMBED_TEXT_PATTERN = re.compile(
    r'<p[^>]*lang=["\'][^"\']*["\'][^>]*>([\s\S]*?)</p>',
    re.IGNORECASE,
)
# oEmbed 时间提取：<a href="...">March 21, 2006</a>（最后一个 <a>）
_OEMBED_DATE_PATTERN = re.compile(
    r'<a\s[^>]*href=["\']https://[^"\']*twitter\.com[^"\']*["\'][^>]*>([^<]+)</a>',
    re.IGNORECASE,
)


def _extract_tweet_id(url: str) -> Optional[str]:
    """从 x.com 或 twitter.com URL 中提取 tweet id。"""
    m = _TWITTER_URL_PATTERN.search(url)
    return m.group(1) if m else None


def _is_twitter_url(url: str) -> bool:
    return bool(_TWITTER_URL_PATTERN.search(url))


def _fetch_twitter(
    url: str,
    backend: FetchBackend,
    intent_type: Optional[str],
) -> StandardSourceObject:
    """X/Twitter 无登录态抓取，三级 fallback 链：
    1. FxEmbed API（api.fxtwitter.com）
    2. X Syndication API（cdn.syndication.twimg.com）
    3. oEmbed（publish.x.com/oembed）
    4. manual-note 降级（全部失败）
    """
    obj = StandardSourceObject(
        intent_type=intent_type,
        source_type="webpage",          # 保持现有 channel_detect 约定
        source_locator=url,
        canonical_url=url,
        raw_level="raw-lite",
        captured_at=_now_iso(),
        language="en",
    )

    tweet_id = _extract_tweet_id(url)
    if not tweet_id:
        # URL 格式不匹配，不是推文详情页 → raw-link
        obj.fetch_state = "raw-link"
        return obj

    # ---- Step 1: FxEmbed API ----
    fxtwitter_url = f"https://api.fxtwitter.com/status/{tweet_id}"
    resp = backend.get(fxtwitter_url, timeout=15)
    if resp.status_code == 200 and resp.text:
        try:
            data = json.loads(resp.text)
            tweet = data.get("tweet") or data  # FxEmbed 把 tweet 放在 .tweet 键下
            text = tweet.get("text") or tweet.get("raw_text") or ""
            if text:
                author_obj = tweet.get("author") or {}
                author = author_obj.get("name") or author_obj.get("screen_name") or ""
                created_at = tweet.get("created_at") or ""
                obj.fetch_state = "fetched-text"
                obj.content_markdown = text
                obj.content_excerpt = text[:300]
                obj.content_hash = _sha256(text)
                obj.author = author or None
                obj.published_at = _normalize_twitter_date(created_at)
                obj.title = f"@{author_obj.get('screen_name', '')}：{text[:80]}" if author_obj.get("screen_name") else text[:80]
                return obj
        except (json.JSONDecodeError, KeyError, TypeError):
            pass  # fallthrough to Step 2

    # ---- Step 2: X Syndication API ----
    syndication_url = (
        f"https://cdn.syndication.twimg.com/tweet-result"
        f"?id={tweet_id}&token=echo_fallback"
    )
    resp = backend.get(syndication_url, timeout=15)
    if resp.status_code == 200 and resp.text:
        try:
            data = json.loads(resp.text)
            text = data.get("text") or data.get("full_text") or ""
            if text:
                user = data.get("user") or {}
                author = user.get("name") or user.get("screen_name") or ""
                created_at = data.get("created_at") or ""
                obj.fetch_state = "fetched-text"
                obj.content_markdown = text
                obj.content_excerpt = text[:300]
                obj.content_hash = _sha256(text)
                obj.author = author or None
                obj.published_at = _normalize_twitter_date(created_at)
                screen_name = user.get("screen_name", "")
                obj.title = f"@{screen_name}：{text[:80]}" if screen_name else text[:80]
                return obj
        except (json.JSONDecodeError, KeyError, TypeError):
            pass  # fallthrough to Step 3

    # ---- Step 3: oEmbed ----
    oembed_url = (
        "https://publish.x.com/oembed"
        f"?url={urllib.parse.quote(url, safe='')}"
    )
    resp = backend.get(oembed_url, timeout=15)
    if resp.status_code == 200 and resp.text:
        try:
            data = json.loads(resp.text)
            html = data.get("html") or ""
            author_name = data.get("author_name") or ""
            # 从 blockquote 里提取 <p> 正文
            text_m = _OEMBED_TEXT_PATTERN.search(html)
            text = _strip_tags(text_m.group(1)).strip() if text_m else ""
            if text:
                # 时间：取 HTML 里最后一个 <a> 文本（通常是日期）
                date_matches = _OEMBED_DATE_PATTERN.findall(html)
                date_str = date_matches[-1].strip() if date_matches else ""
                obj.fetch_state = "fetched-text"
                obj.content_markdown = text
                obj.content_excerpt = text[:300]
                obj.content_hash = _sha256(text)
                obj.author = author_name or None
                obj.published_at = date_str or None
                obj.title = f"{author_name}：{text[:80]}" if author_name else text[:80]
                return obj
        except (json.JSONDecodeError, KeyError, TypeError):
            pass  # fallthrough to Step 4

    # ---- Step 4: 全部失败，降级 fetch-failed（上层可再降为 manual-note）----
    obj.fetch_state = "fetch-failed"
    return obj


def _normalize_twitter_date(date_str: str) -> Optional[str]:
    """尝试将 Twitter 各格式时间规范化为 ISO 8601。
    FxEmbed 给 ISO 8601 / timestamp；Syndication 给 'Tue Mar 21 20:50:14 +0000 2006'。
    无法解析时原样返回（不影响 schema 合法性）。
    """
    if not date_str:
        return None
    # 已经是 ISO 8601（含 T 分隔符）
    if "T" in date_str or date_str.isdigit():
        return date_str
    # Twitter legacy format: "Tue Mar 21 20:50:14 +0000 2006"
    try:
        dt = datetime.strptime(date_str, "%a %b %d %H:%M:%S %z %Y")
        return dt.isoformat()
    except ValueError:
        return date_str


# ---------------------------------------------------------------------------
# 公共入口
# ---------------------------------------------------------------------------


@dataclass
class FetchResult:
    """抓取结果封装。"""
    source_object: StandardSourceObject
    fetch_attempted: bool           # 是否真正发起了网络请求
    fallback_used: bool = False     # 是否触发了降级
    notes: str = ""


def fetch(
    url: str,
    source_type: str,
    intent_type: Optional[str] = None,
    backend: Optional[FetchBackend] = None,
    manual_content: Optional[str] = None,
) -> FetchResult:
    """统一抓取入口。

    参数
    ----
    url          : 目标 URL（或空字符串，当 manual_content 提供时）
    source_type  : 来自 channel_detect.detect_channel() 的 SourceType 字符串
    intent_type  : 用户意图类型（可为 None，由上层注入）
    backend      : FetchBackend 实例（None → 使用 RealBackend）
    manual_content : 用户手动粘贴的正文；提供时跳过网络抓取

    返回
    ----
    FetchResult（source_object 必然合法，validate() 应返回空列表）
    """
    if backend is None:
        backend = RealBackend()

    # 手动粘贴正文模式（不发网络请求）
    if manual_content and manual_content.strip():
        obj = _make_manual_note(url, source_type, intent_type, manual_content)
        return FetchResult(
            source_object=obj,
            fetch_attempted=False,
            fallback_used=False,
            notes="manual_content 提供，跳过网络抓取",
        )

    # 无 URL 且无手动内容 → raw-link
    if not url or not url.strip():
        obj = StandardSourceObject(
            intent_type=intent_type,
            source_type=source_type if source_type else "unknown",
            source_locator="",
            fetch_state="raw-link",
            raw_level="raw-lite",
            captured_at=_now_iso(),
        )
        return FetchResult(
            source_object=obj,
            fetch_attempted=False,
            fallback_used=True,
            notes="无 URL，降级为 raw-link",
        )

    # 按渠道分发抓取
    if source_type == "wechat_article":
        obj = _fetch_wechat(url, backend, intent_type)
    elif source_type == "github":
        obj = _fetch_github(url, backend, intent_type)
    elif source_type in ("webpage", "feishu_doc", "unknown"):
        # X/Twitter URL 识别后走专用抓取链；其余走通用 webpage 逻辑
        if _is_twitter_url(url):
            obj = _fetch_twitter(url, backend, intent_type)
        else:
            # feishu_doc 公开链接走通用 webpage 逻辑；私有文档降级在后续处理
            obj = _fetch_webpage(url, backend, intent_type, source_type=source_type)
    else:
        # pdf/docx/pptx/video_transcript 等不在本任务范围内 → raw-link
        obj = StandardSourceObject(
            intent_type=intent_type,
            source_type=source_type,
            source_locator=url,
            canonical_url=url,
            fetch_state="raw-link",
            raw_level="raw-lite",
            captured_at=_now_iso(),
        )
        return FetchResult(
            source_object=obj,
            fetch_attempted=False,
            fallback_used=True,
            notes=f"source_type={source_type!r} 不在本层覆盖范围，降级为 raw-link",
        )

    fallback_used = obj.fetch_state in ("fetch-failed", "raw-link", "manual-note")
    return FetchResult(
        source_object=obj,
        fetch_attempted=True,
        fallback_used=fallback_used,
    )


def make_raw_link(
    url: str,
    source_type: str = "unknown",
    intent_type: Optional[str] = None,
) -> StandardSourceObject:
    """不抓取，直接产出 raw-link 状态的 StandardSourceObject（供外部直接调用）。"""
    return StandardSourceObject(
        intent_type=intent_type,
        source_type=source_type,
        source_locator=url,
        canonical_url=url if url else None,
        fetch_state="raw-link",
        raw_level="raw-lite",
        captured_at=_now_iso(),
    )


def apply_manual_note(
    obj: StandardSourceObject,
    manual_content: str,
) -> StandardSourceObject:
    """对一个已存在的 StandardSourceObject 追加手动正文，状态升级为 manual-note。

    用于「先产出 raw-link，后用户补充正文」的两步模式。
    """
    obj.fetch_state = "manual-note"
    if not (obj.source_locator or "").strip():
        obj.source_locator = _manual_source_locator("", obj.source_type or "unknown")
    obj.content_markdown = manual_content.strip()
    obj.content_excerpt = manual_content.strip()[:300]
    obj.content_hash = _sha256(manual_content.strip())
    return obj


# ---------------------------------------------------------------------------
# 内部辅助
# ---------------------------------------------------------------------------


def _make_manual_note(
    url: str,
    source_type: str,
    intent_type: Optional[str],
    manual_content: str,
) -> StandardSourceObject:
    obj = StandardSourceObject(
        intent_type=intent_type,
        source_type=source_type,
        source_locator=_manual_source_locator(url, source_type),
        canonical_url=url if url else None,
        fetch_state="manual-note",
        raw_level="raw-lite",
        captured_at=_now_iso(),
    )
    obj.content_markdown = manual_content.strip()
    obj.content_excerpt = manual_content.strip()[:300]
    obj.content_hash = _sha256(manual_content.strip())
    return obj


def _manual_source_locator(url: str, source_type: str) -> str:
    if url:
        return url
    if source_type == "xhs_product":
        return "manual:xhs_product_research"
    return ""
