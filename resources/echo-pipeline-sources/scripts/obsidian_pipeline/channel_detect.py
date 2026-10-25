"""channel_detect.py — 渠道识别层。

给一个 URL 或一段文本，返回对应的 SourceType（复用 schema.py 已有枚举）。
识别规则基于 URL 域名/路径特征，纯静态匹配，不做网络请求。

2026-06-16 补丁：支持「句子+URL」输入（从文本中提取第一个 http/https URL）。
"""

from __future__ import annotations

import re
from dataclasses import dataclass
from typing import Optional, Tuple
from urllib.parse import urlparse

# SourceType 的字符串值（复用 schema.py 定义）
WECHAT_ARTICLE = "wechat_article"
GITHUB = "github"
WEBPAGE = "webpage"
FEISHU_DOC = "feishu_doc"
XHS_PRODUCT = "xhs_product"
MANUAL = "manual"
UNKNOWN = "unknown"

# X/Twitter 映射到 webpage（SourceType 枚举没有 twitter 独立值）
# channel_tools.py 也没有 twitter channel；X 内容通过 webpage 路径处理

# ---------------------------------------------------------------------------
# 识别规则（按优先级，高→低）
# ---------------------------------------------------------------------------

# 公众号：mp.weixin.qq.com 域名
_WECHAT_PATTERNS: list[re.Pattern] = [
    re.compile(r"^https?://mp\.weixin\.qq\.com/", re.IGNORECASE),
    re.compile(r"^https?://weixin\.qq\.com/", re.IGNORECASE),
]

# GitHub：github.com 或 raw.githubusercontent.com
_GITHUB_PATTERNS: list[re.Pattern] = [
    re.compile(r"^https?://github\.com/", re.IGNORECASE),
    re.compile(r"^https?://raw\.githubusercontent\.com/", re.IGNORECASE),
    re.compile(r"^https?://gist\.github\.com/", re.IGNORECASE),
]

# 飞书文档：feishu.cn 或 larksuite.com
_FEISHU_PATTERNS: list[re.Pattern] = [
    re.compile(r"^https?://[a-z0-9-]+\.feishu\.cn/", re.IGNORECASE),
    re.compile(r"^https?://[a-z0-9-]+\.larksuite\.com/", re.IGNORECASE),
]

# 小红书商品：商品详情页 / 店铺商品域名
_XHS_PRODUCT_PATTERNS: list[re.Pattern] = [
    re.compile(r"^https?://(?:www\.)?xiaohongshu\.com/goods-detail/", re.IGNORECASE),
    re.compile(r"^https?://(?:shop|store)\.xiaohongshu\.com/", re.IGNORECASE),
]

# X / Twitter（归为 webpage，独立识别只用于元数据标注）
_TWITTER_PATTERNS: list[re.Pattern] = [
    re.compile(r"^https?://(www\.)?(twitter|x)\.com/", re.IGNORECASE),
]

_XHS_PRODUCT_TEXT_RE = re.compile(r"(商品调研|小红书.{0,8}商品)", re.IGNORECASE)


@dataclass
class ChannelDetectResult:
    """渠道识别结果。"""
    source_type: str           # SourceType 字符串值
    is_url: bool               # 输入是否为 URL
    canonical_url: Optional[str]  # 规范化后的 URL（有则填）
    extracted_url: Optional[str] = None  # 从句子中提取出的 URL（与 canonical_url 可能不同）
    notes: str = ""            # 附加说明（如"X/Twitter → webpage"）


# 用于从句子中提取 http/https URL 的正则
# 支持 URL 后面跟中文标点（「。」「，」「：」「；」「！」「？」「」「」等）或空格结束
_EMBEDDED_URL_RE = re.compile(
    r'https?://[^\s　-〿！-／：-＠［-｀｛-･—–…、。《-』一-鿿]{3,}',
    re.IGNORECASE,
)

# 中文标点（全角）和常见行尾标点，用于截断 URL 末尾被误带入的字符
_TRAILING_JUNK_RE = re.compile(r'[。，、；：！？「」『』【】《》〈〉…—～·\)\]\}]+$')


def _extract_url_from_text(text: str) -> Optional[str]:
    """从一段文本中提取第一个 http/https URL。

    处理 URL 后面紧跟中文标点的场景（如「...文章：https://xxx.com。」）。
    返回提取并截断后的 URL，无 URL 时返回 None。
    """
    match = _EMBEDDED_URL_RE.search(text)
    if not match:
        return None
    url = match.group(0)
    # 二次截断：去掉末尾混入的标点或括号
    url = _TRAILING_JUNK_RE.sub("", url)
    return url if url else None


def detect_channel(raw_input: str) -> ChannelDetectResult:
    """给一个 URL 或纯文本，返回渠道识别结果。

    识别顺序（优先级高→低）：
    1. 公众号（mp.weixin.qq.com）
    2. GitHub（github.com / raw.githubusercontent.com / gist）
    3. 飞书文档（feishu.cn / larksuite.com）
    4. X/Twitter（twitter.com / x.com）→ 归 webpage，notes 标注
    5. 普通网页（有合法 http/https scheme）
    6. 非 URL / 无法提取 URL → manual
    7. 无法识别 → unknown

    支持「一句话 + URL」形态：文本不是纯 URL 时，自动从中提取第一个
    http/https URL 来识别渠道并用于抓取；判定器（intake_judge）仍使用
    完整原始文本（含意图信号）。
    """
    stripped = raw_input.strip()
    has_xhs_product_hint = _looks_like_xhs_product_text(stripped)

    # 先判断整体是否是纯 URL
    is_pure_url = _looks_like_url(stripped)

    if not is_pure_url:
        # 尝试从句子中提取嵌入的 URL
        embedded = _extract_url_from_text(stripped)
        if embedded is None:
            if has_xhs_product_hint:
                return ChannelDetectResult(
                    source_type=XHS_PRODUCT,
                    is_url=False,
                    canonical_url=None,
                    notes="命中小红书商品/商品调研入口关键词",
                )
            # 完全没有 URL → 手动文本
            return ChannelDetectResult(
                source_type=MANUAL,
                is_url=False,
                canonical_url=None,
                notes="输入不含 URL scheme，视为手动文本",
            )
        # 有嵌入 URL → 用提取出的 URL 做渠道识别
        url = embedded
        extra_note = f"从句子中提取 URL：{url}"
        if _count_urls(stripped) > 1:
            extra_note += "（输入含多个 URL，取第一个）"
    else:
        url = stripped
        embedded = None
        extra_note = ""

    # 规范化：补充 scheme
    if not url.startswith(("http://", "https://")):
        url = "https://" + url

    canonical = _normalize_url(url)

    for pattern in _WECHAT_PATTERNS:
        if pattern.match(url):
            return ChannelDetectResult(
                source_type=WECHAT_ARTICLE,
                is_url=True,
                canonical_url=canonical,
                extracted_url=embedded,
                notes=extra_note,
            )

    for pattern in _GITHUB_PATTERNS:
        if pattern.match(url):
            return ChannelDetectResult(
                source_type=GITHUB,
                is_url=True,
                canonical_url=canonical,
                extracted_url=embedded,
                notes=extra_note,
            )

    for pattern in _FEISHU_PATTERNS:
        if pattern.match(url):
            return ChannelDetectResult(
                source_type=FEISHU_DOC,
                is_url=True,
                canonical_url=canonical,
                extracted_url=embedded,
                notes=extra_note,
            )

    for pattern in _XHS_PRODUCT_PATTERNS:
        if pattern.match(url):
            return ChannelDetectResult(
                source_type=XHS_PRODUCT,
                is_url=True,
                canonical_url=canonical,
                extracted_url=embedded,
                notes=extra_note,
            )

    for pattern in _TWITTER_PATTERNS:
        if pattern.match(url):
            twitter_note = "X/Twitter URL → source_type=webpage；抓取依赖登录态，通常降级为 raw-link"
            combined_note = f"{extra_note}；{twitter_note}" if extra_note else twitter_note
            return ChannelDetectResult(
                source_type=WEBPAGE,
                is_url=True,
                canonical_url=canonical,
                extracted_url=embedded,
                notes=combined_note,
            )

    if has_xhs_product_hint:
        product_note = "命中小红书商品/商品调研入口关键词"
        combined_note = f"{extra_note}；{product_note}" if extra_note else product_note
        return ChannelDetectResult(
            source_type=XHS_PRODUCT,
            is_url=bool(url),
            canonical_url=canonical,
            extracted_url=embedded,
            notes=combined_note,
        )

    # 普通可访问网页
    parsed = urlparse(url)
    if parsed.scheme in ("http", "https") and parsed.netloc:
        return ChannelDetectResult(
            source_type=WEBPAGE,
            is_url=True,
            canonical_url=canonical,
            extracted_url=embedded,
            notes=extra_note,
        )

    return ChannelDetectResult(
        source_type=UNKNOWN,
        is_url=True,
        canonical_url=canonical,
        extracted_url=embedded,
        notes=("URL scheme 不可识别或域名缺失" + (f"；{extra_note}" if extra_note else "")),
    )


# ---------------------------------------------------------------------------
# 内部辅助
# ---------------------------------------------------------------------------

_URL_RE = re.compile(
    r"^(https?://|www\.)[^\s]{3,}",
    re.IGNORECASE,
)

# 用于统计文本中 URL 数量
_COUNT_URL_RE = re.compile(r'https?://', re.IGNORECASE)


def _looks_like_url(text: str) -> bool:
    """粗判：是否像一个 URL（有 scheme 或 www 前缀，且不含换行）。"""
    if "\n" in text or len(text) > 2048:
        return False
    return bool(_URL_RE.match(text.strip()))


def _count_urls(text: str) -> int:
    """统计文本中 http/https URL 的数量。"""
    return len(_COUNT_URL_RE.findall(text))


def _looks_like_xhs_product_text(text: str) -> bool:
    """识别「小红书商品 / 商品调研」入口词。"""
    return bool(_XHS_PRODUCT_TEXT_RE.search(text))


def _normalize_url(url: str) -> str:
    """移除末尾 # fragment；不修改 query params。"""
    parsed = urlparse(url)
    normalized = parsed._replace(fragment="")
    return normalized.geturl()
