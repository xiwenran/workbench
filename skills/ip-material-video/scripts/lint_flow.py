#!/usr/bin/env python3
"""
高定动效剧本 0 Token 静态自动质检脚本（lint_flow.py）
职责边界：负责纯静态 JSON 规则与本地素材尺寸检查；运行态越界与小人碰撞由 stills_sheet.py（window.__inspect）签发。

强制拦截以下 11 类常见视觉与节奏毛病：
  1. 相邻两拍重复使用同一种切页转场（消灭雷同糊脸切页）
  2. zoom-through 高潮穿镜超过 1 次，或其余切页超过防套路红线
  3. 相邻两拍重复使用同一内置拍型 kind（防模板连撞），或单一内置拍型超过全片防套娃上限
  4. 3:4 竖屏下 16:9 类横图使用 media-zoom + contain 缩成小邮票（支持位图 Pillow ＋ SVG viewBox 分流解析）
  5. 单屏结构重心超上限（left-anchor<=3 / flow-relay<=3 / metric-tick<=2 / spotlight-list<=5）
  6. 镜头时长机械均分（缺少快慢反差）或单镜超过 10 秒死镜
  7. 单拍 > 6.5 秒却缺少多段推进的纯静态拍（crop-callout 须配 >=2 段 focusSteps；left-anchor/flow-relay/spotlight-list 须配 >=2 条 at 时间卡点；其余静态拍须拆镜至 <= 6.5 秒）
  8. 皮肤未在已注册皮肤清单内（支持现役苹果风与大众视觉皮肤）
  9. 有字幕模式下，底部字幕与画面文案重合度 >= 60% 却未设 hide_sub: true（支持 --fix）
 10. 零圆角小胶囊、零渐变、零实线框线与自定义 HTML 冗余备注硬拦截（读取 skins.json craftTokens 唯一真源）
 11. 正式全片去重后的独立本地图片数不足（默认 >= 3，纯观点片可显式加 --allow-text-heavy）
 12. 可选跨片开头防撞检查（传 --recent-dir 扫描最近 3 条已成片 plan.json，拦截连续重复开头或锁死前 3 镜转场）

用法：
  python3 lint_flow.py --plan plan.json [--fix]
"""
import argparse
import json
import math
import re
import shutil
import subprocess
import sys
import xml.etree.ElementTree as ET
from collections import Counter
from html.parser import HTMLParser
from pathlib import Path
from urllib.parse import unquote

from PIL import Image

SKILL_DIR = Path(__file__).resolve().parent.parent
SKINS_JSON_PATH = SKILL_DIR / "assets" / "skins" / "skins.json"


def load_valid_skins() -> set[str]:
    if SKINS_JSON_PATH.exists():
        try:
            raw = json.loads(SKINS_JSON_PATH.read_text(encoding="utf-8"))
            skins = raw.get("skins") or {}
            if skins:
                return set(skins.keys())
        except (OSError, ValueError):
            pass
    return {
        "bright-blue",
        "warm-cream",
        "alert-red",
        "soft-violet",
        "coral-pop",
        "mono-minimal",
        "cyber-bento",
    }


def load_craft_tokens() -> dict:
    if SKINS_JSON_PATH.exists():
        try:
            data = json.loads(SKINS_JSON_PATH.read_text(encoding="utf-8"))
            ct = data.get("craftTokens")
            if isinstance(ct, dict):
                return ct
        except (OSError, ValueError):
            pass
    return {}


def load_valid_gradient_presets() -> set[str]:
    skins_json = Path(__file__).resolve().parent.parent / "assets" / "skins" / "skins.json"
    if skins_json.exists():
        try:
            data = json.loads(skins_json.read_text(encoding="utf-8"))
            ct = data.get("craftTokens") or {}
            if ct.get("allowGradientsInStage") is False:
                return set()
            gp = data.get("gradientPresets") or {}
            if isinstance(gp, dict) and gp:
                return set(gp.keys())
        except (OSError, ValueError):
            pass
    return set()


CRAFT_TOKENS = load_craft_tokens()
VALID_SKINS = load_valid_skins()
VALID_GRADIENT_PRESETS = load_valid_gradient_presets()
VALID_ASPECTS = {"3:4", "16:9"}
VALID_TITLE_ANIMS = {"mask-rise", "chunk-pop", "type-cursor", "highlight-sweep", "slam-scale", "none"}
SYNC_REQUIRED_TITLE_ANIMS = {"chunk-pop", "type-cursor", "slam-scale"}
VALID_ENTER_ANIMS = {"spring-pop", "mask-unveil", "stamp-slam", "stroke-grow"}
VALID_TRANSITIONS = {
    "cut",
    "dissolve",
    "ribbon-slide",
    "iris-open",
    "mask-wipe",
    "morph-carry",
    "camera-pan",
    "zoom-through",
}
EXEMPT_REPEAT_TRANSITIONS = {"cut", "dissolve", "camera-pan"}
PRIMARY_MEDIA_KINDS = {"video-clip", "crop-callout", "spotlight-focus", "media-zoom"}
BUILTIN_KINDS = {
    # 原有 13 个兼容拍型
    "inline-switch",
    "media-zoom",
    "multi-media",
    "split-compare",
    "metric-tick",
    "ui-press",
    "flow-relay",
    "media-hero",
    "crop-callout",
    "left-anchor",
    "spotlight-list",
    "before-after",
    "seal",
    # A 池（新开头）
    "prop-pain-card",
    "spotlight-focus",
    "hero-stage",
    "phone-float-hero",
    "big-stat-hook",
    "watermark-opener",
    "dual-shot-hook",
    "soundwave-opener",
    # B 池（新章节）
    "keynote-pause",
    "chapter-num-left",
    "keyword-zoom",
    "divider-verdict",
    "question-flip",
    "contrast-beat",
    "band-contrast",
    # C 池（新正文与官网镜头）
    "bento-showcase",
    "cyber-dashboard",
    "steps-split",
    "metrics-matrix",
    "annotate-doc",
    "cards-rail",
    "pitfall-compare",
    "video-clip",
    # D 池（新收尾）
    "checklist-close",
    "verdict-stamp",
    "outcome-gallery",
    "gain-summary",
    "cheatsheet-card",
    "minimal-signoff",
    # E 池（拟物微交互）
    "social-proof-counter",
    "terminal-command",
    "code-debug-card",
    "notebook-shield",
    "phone-switches",
    "curve-thermostat",
}
VALID_SUBTITLE_STYLES = {"classic", "soft", "cinema"}
VALID_CARD_ELEVATIONS = {"default", "paper"}
VALID_NARRATIVE_ARCS = {"cold_proof", "myth_teardown", "one_take_flow", "data_benchmark", "chapter_essay"}

COVER_DOMAINS_LINT: dict[str, str] = {
    "poster-bleed": "D_POSTER",
    "split-poster": "D_POSTER",
    "typo-giant": "D_POSTER",
    "phone-float": "D_DEVICE",
    "shot-stamp": "D_DEVICE",
    "compare-bento": "D_CARD",
    "metric-shot": "D_CARD",
    "bento-grid": "D_CARD",
}

KIND_TO_FAMILY: dict[str, str] = {
    # F1 纵向列表/堆叠族（极易引起表单感，严禁相邻连排且全片占比 <=25%）
    "left-anchor": "F1_STACK_LIST",
    "flow-relay": "F1_STACK_LIST",
    "spotlight-list": "F1_STACK_LIST",
    "cards-rail": "F1_STACK_LIST",
    "checklist-close": "F1_STACK_LIST",
    "cheatsheet-card": "F1_STACK_LIST",
    "notebook-shield": "F1_STACK_LIST",
    # F2 Bento 数据与对称/非对称对照族
    "bento-showcase": "F2_BENTO_DATA",
    "metrics-matrix": "F2_BENTO_DATA",
    "metric-tick": "F2_BENTO_DATA",
    "big-stat-hook": "F2_BENTO_DATA",
    "gain-summary": "F2_BENTO_DATA",
    "pitfall-compare": "F2_BENTO_DATA",
    "split-compare": "F2_BENTO_DATA",
    "before-after": "F2_BENTO_DATA",
    "prop-pain-card": "F2_BENTO_DATA",
    "social-proof-counter": "F2_BENTO_DATA",
    "phone-switches": "F2_BENTO_DATA",
    "curve-thermostat": "F2_BENTO_DATA",
    "watermark-opener": "F2_BENTO_DATA",
    # F3 暗窗/代码/文档批注族
    "terminal-command": "F3_DARK_WINDOW",
    "code-debug-card": "F3_DARK_WINDOW",
    "cyber-dashboard": "F3_DARK_WINDOW",
    "ui-press": "F3_DARK_WINDOW",
    "annotate-doc": "F3_DARK_WINDOW",
    # F4 真媒舞台族（开启 bleed:true 时自动升格归入 F5_FULLBLEED_IMPACT）
    "video-clip": "F4_MEDIA_STAGE",
    "crop-callout": "F4_MEDIA_STAGE",
    "media-zoom": "F4_MEDIA_STAGE",
    "multi-media": "F4_MEDIA_STAGE",
    "hero-stage": "F4_MEDIA_STAGE",
    "spotlight-focus": "F4_MEDIA_STAGE",
    "dual-shot-hook": "F4_MEDIA_STAGE",
    "phone-float-hero": "F4_MEDIA_STAGE",
    "steps-split": "F4_MEDIA_STAGE",
    "outcome-gallery": "F4_MEDIA_STAGE",
    # F5 满幅破框与明暗冲击洗盘族
    "band-contrast": "F5_FULLBLEED_IMPACT",
    "contrast-beat": "F5_FULLBLEED_IMPACT",
    "soundwave-opener": "F5_FULLBLEED_IMPACT",
    "media-hero": "F5_FULLBLEED_IMPACT",
    # F6 发布会留白呼吸/落章族
    "keynote-pause": "F6_BREATH_PAUSE",
    "chapter-num-left": "F6_BREATH_PAUSE",
    "keyword-zoom": "F6_BREATH_PAUSE",
    "divider-verdict": "F6_BREATH_PAUSE",
    "question-flip": "F6_BREATH_PAUSE",
    "verdict-stamp": "F6_BREATH_PAUSE",
    "minimal-signoff": "F6_BREATH_PAUSE",
    "inline-switch": "F6_BREATH_PAUSE",
    "seal": "F6_BREATH_PAUSE",
}

DECOR_EXEMPT_KINDS = {
    "video-clip", "crop-callout", "media-zoom", "multi-media", "media-hero",
    "hero-stage", "spotlight-focus", "dual-shot-hook", "phone-float-hero", "custom",
    "band-contrast", "keynote-pause", "chapter-num-left", "keyword-zoom",
    "divider-verdict", "question-flip", "contrast-beat",
    "checklist-close", "verdict-stamp", "outcome-gallery",
    "gain-summary", "cheatsheet-card", "minimal-signoff",
}


def load_skins_meta_map() -> dict[str, dict]:
    if SKINS_JSON_PATH.exists():
        try:
            raw = json.loads(SKINS_JSON_PATH.read_text(encoding="utf-8"))
            return dict(raw.get("skins") or {})
        except (OSError, ValueError):
            pass
    return {}


SKINS_META_MAP = load_skins_meta_map()


def resolve_project_root(plan_path: Path) -> Path:
    rp = plan_path.resolve()
    if rp.name.startswith(".stage-plan-") or rp.parent.name == "video":
        return rp.parent.parent
    return rp.parent


def parse_brief_frontmatter(brief_path: Path | None) -> dict[str, str]:
    if brief_path is None or not brief_path.is_file():
        return {}
    meta: dict[str, str] = {}
    lines = brief_path.read_text(encoding="utf-8-sig").splitlines()
    if not lines or lines[0].rstrip() != "---":
        return meta
    end = next((i for i in range(1, len(lines)) if lines[i].rstrip() == "---"), None)
    if end is None:
        return meta
    for line in lines[1:end]:
        m = re.match(r"^([a-zA-Z0-9_]+)\s*:\s*([^#]+?)\s*(?:#.*)?$", line)
        if m:
            meta[m.group(1)] = m.group(2).strip().strip("\"'")
    return meta


def resolve_beat_family(beat: dict, base_skin_mode: str) -> str:
    kind = str(beat.get("kind") or "seal")
    if beat.get("bleed") or beat.get("cinemaStage") or beat.get("fullStage"):
        return "F5_FULLBLEED_IMPACT"
    b_theme = str(beat.get("theme") or "").strip()
    if (b_theme == "dark" and base_skin_mode == "light") or (b_theme == "light" and base_skin_mode == "dark"):
        return "F5_FULLBLEED_IMPACT"
    if kind == "custom":
        return "F_CUSTOM"
    return KIND_TO_FAMILY.get(kind, "F2_BENTO_DATA")


def resolve_title_dock(beat: dict) -> str:
    kind = str(beat.get("kind") or "seal")
    if beat.get("titleDock") in ("top", "bottom", "overlay-bottom", "none"):
        val = str(beat["titleDock"])
        return "top-left" if val == "top" else val
    if beat.get("bleed") or beat.get("cinemaStage"):
        return "overlay-bottom"
    if kind in (
        "band-contrast", "keynote-pause", "keyword-zoom", "divider-verdict",
        "question-flip", "contrast-beat", "inline-switch", "media-hero",
        "soundwave-opener", "verdict-stamp", "minimal-signoff", "custom",
    ):
        return "center-or-free"
    if kind in ("crop-callout", "media-zoom", "multi-media"):
        return "bottom"
    has_t = bool((isinstance(beat.get("titleLines"), list) and beat.get("titleLines")) or str(beat.get("title") or "").strip())
    return "top-left" if has_t else "none"


def is_closeup_beat(beat: dict) -> bool:
    kind = str(beat.get("kind") or "")
    if kind in ("crop-callout", "keyword-zoom", "big-stat-hook"):
        return True
    if kind == "spotlight-focus" and (beat.get("lens") or beat.get("circle")):
        return True
    if kind == "video-clip":
        if beat.get("focusRect") or beat.get("camera") or float(beat.get("zoomTo") or 1.0) >= 1.35:
            return True
    return False
# 仅单主句纯大字章节/停顿拍允许省略同句底部字幕（不含多条带 band-contrast 与任何图文/录屏/列表内容拍）
FULLSCREEN_HEADLINE_KINDS = {
    "keynote-pause",
    "chapter-num-left",
    "keyword-zoom",
    "divider-verdict",
    "question-flip",
    "contrast-beat",
}
SUBTITLE_OVERLAP_THRESHOLD = 0.65
MAX_HIDE_SUB_RATIO = 0.20

FORBIDDEN_CTA_PATTERNS = (
    "评论区说说",
    "评论区告诉我",
    "评论区打出来",
    "评论区聊聊",
    "评论区留下",
    "欢迎在评论区",
)


def visual_line_width(text: str) -> float:
    w = 0.0
    for ch in (text or "").strip():
        if ord(ch) < 128:
            w += 0.58 if ch.isalnum() else 0.35
        else:
            w += 1.0
    return w


def norm(text: str) -> str:
    return re.sub(r"[\s\W_]+", "", text or "", flags=re.UNICODE).lower()


def overlap_ratio(sub: str, texts: list[str]) -> float:
    """连续双字词块（2-gram）/完整子串重合度：防单字散落误杀长 subline，同时零除零安全。"""
    ns = norm(sub)
    if not ns:
        return 0.0
    sub_bgs = [ns[i : i + 2] for i in range(len(ns) - 1)] if len(ns) >= 4 else None
    best = 0.0
    for item in texts:
        nt = norm(item)
        if not nt:
            continue
        if ns in nt:
            return 1.0
        if sub_bgs is None:
            continue
        if len(nt) < 2:
            continue
        nt_bgs = {nt[i : i + 2] for i in range(len(nt) - 1)}
        hits = sum(1 for bg in sub_bgs if bg in nt_bgs)
        best = max(best, hits / len(sub_bgs))
    return best


def collect_beat_texts(beat: dict) -> list[str]:
    fields = [
        "title", "prefix", "beforeWord", "afterWord", "subline", "desc",
        "resultLeft", "lead", "kicker", "calloutLabel", "callout",
        "footerText", "takeaway", "sheetTitle", "command", "actionText",
        "topText", "bottomText", "keyword", "question", "answer",
    ]
    out = [str(beat[f]) for f in fields if beat.get(f)]
    if isinstance(beat.get("titleLines"), list):
        out.extend(str(x) for x in beat["titleLines"] if x)
    for side in ("left", "right", "before", "after", "post", "fix", "notification", "control", "shield", "props"):
        block = beat.get(side)
        if isinstance(block, dict):
            for k in ("title", "desc", "label", "quote", "text", "result", "body", "errorTitle", "errorDesc", "realTitle", "verdict"):
                if block.get(k):
                    out.append(str(block[k]))
    for band in beat.get("bands") or []:
        if isinstance(band, dict):
            for k in ("text", "sub"):
                if band.get(k):
                    out.append(str(band[k]))
    for card in beat.get("cards") or []:
        if isinstance(card, dict):
            for k in ("title", "desc"):
                if card.get(k):
                    out.append(str(card[k]))
    for sw in beat.get("switches") or []:
        if isinstance(sw, dict) and sw.get("label"):
            out.append(str(sw["label"]))
    for step in beat.get("steps") or []:
        if isinstance(step, dict):
            for k in ("title", "desc"):
                if step.get(k):
                    out.append(str(step[k]))
    for pt in beat.get("points") or []:
        if isinstance(pt, dict):
            for k in ("label", "title", "text", "desc"):
                if pt.get(k):
                    out.append(str(pt[k]))
    for it in beat.get("items") or []:
        if isinstance(it, dict):
            for k in ("title", "desc"):
                if it.get(k):
                    out.append(str(it[k]))
    for m in beat.get("metrics") or []:
        if isinstance(m, dict) and m.get("label"):
            out.append(str(m["label"]))
    for fs in beat.get("focusSteps") or []:
        if isinstance(fs, dict) and fs.get("calloutLabel"):
            out.append(str(fs["calloutLabel"]))
    return out


class ImageRefs(HTMLParser):
    def __init__(self):
        super().__init__()
        self.sources = []

    def handle_starttag(self, tag, attrs):
        if tag == "img":
            src = dict(attrs).get("src")
            if src and src.strip():
                self.sources.append(src.strip())


def collect_media_refs(beat: dict) -> list[str]:
    refs: list[str] = []
    if beat.get("kind") == "video-clip":
        raw_v = beat.get("video")
        if isinstance(raw_v, str) and raw_v.strip():
            refs.append(raw_v.strip().split("#t=", 1)[0].strip())
        return refs
    for k in ("media", "src", "image", "images", "img", "poster", "hero", "left", "right", "shots", "cards", "steps"):
        v = beat.get(k)
        if isinstance(v, str) and v.strip():
            refs.append(v.strip())
        elif isinstance(v, list):
            for item in v:
                if isinstance(item, str) and item.strip():
                    refs.append(item.strip())
                elif isinstance(item, dict):
                    for sk in ("src", "media", "image", "img"):
                        sv = item.get(sk)
                        if isinstance(sv, str) and sv.strip():
                            refs.append(sv.strip())
        elif isinstance(v, dict):
            for sk in ("src", "media", "image", "img"):
                sv = v.get(sk)
                if isinstance(sv, str) and sv.strip():
                    refs.append(sv.strip())
    html = beat.get("html")
    if isinstance(html, str) and html:
        parser = ImageRefs()
        parser.feed(html)
        parser.close()
        refs.extend(parser.sources)
    return refs


def resolve_local_ref(raw_ref: str, plan_dir: Path) -> Path | None:
    if raw_ref.startswith(("data:image/", "http://", "https://")):
        return None
    clean_ref = unquote(raw_ref[7:]) if raw_ref.startswith("file://") else raw_ref
    p = Path(clean_ref)
    if not p.is_absolute():
        p = (plan_dir / p).resolve()
    return p


def _parse_svg_len(val: str | None) -> float | None:
    if not val:
        return None
    m = re.match(r"^\s*([0-9]+(?:\.[0-9]+)?)\s*(?:px|pt|mm|cm|in)?\s*$", str(val))
    return float(m.group(1)) if m else None


def _find_ffprobe() -> str | None:
    for cand in (
        "/Applications/工作台.app/Contents/Resources/app/resources/bin/ffprobe",
        "/Applications/工作台.app/Contents/Resources/bin/ffprobe",
    ):
        if Path(cand).is_file():
            return cand
    return shutil.which("ffprobe")


def probe_video_file(path: Path) -> tuple[str, float, float, float]:
    """用 ffprobe 校验本地视频文件的解码状态、宽、高与总秒数。"""
    ffprobe = _find_ffprobe()
    if ffprobe is None:
        return ("ok" if path.stat().st_size > 0 else "zero_size"), 1920.0, 1080.0, 9999.0
    try:
        res = subprocess.run(
            [
                ffprobe, "-v", "error",
                "-select_streams", "v:0",
                "-show_entries", "stream=width,height:format=duration",
                "-of", "json",
                str(path),
            ],
            capture_output=True,
            text=True,
            timeout=10,
            check=True,
        )
        info = json.loads(res.stdout or "{}")
        streams = info.get("streams") or []
        if not streams:
            return "corrupt", 0.0, 0.0, 0.0
        w = float(streams[0].get("width") or 0)
        h = float(streams[0].get("height") or 0)
        dur = float((info.get("format") or {}).get("duration") or 0)
        if w <= 0 or h <= 0:
            return "zero_size", 0.0, 0.0, 0.0
        return "ok", w, h, dur
    except Exception:
        return "corrupt", 0.0, 0.0, 0.0


def probe_media_dimensions(path: Path) -> tuple[str, float, float]:
    """返回解码状态与尺寸；仅无固有尺寸的合法 SVG 留给浏览器核验。"""
    if path.suffix.lower() in (".mp4", ".mov", ".webm", ".mkv", ".m4v"):
        st, w, h, _ = probe_video_file(path)
        return st, w, h
    if path.suffix.lower() == ".svg":
        try:
            root = ET.parse(path).getroot()
            if root.tag not in ("svg", "{http://www.w3.org/2000/svg}svg"):
                return "corrupt", 0, 0
            sizes = [root.get(key) for key in ("width", "height")]
            if any(v and re.fullmatch(r"[+-]?(?:0+(?:\.0*)?|\.0+)(?:%|[a-z]+)?", v.strip(), re.I) for v in sizes):
                return "zero_size", 0, 0
            vb = root.attrib.get("viewBox") or root.attrib.get("viewbox")
            if vb is not None:
                x, y, w, h = map(float, re.split(r"[\s,]+", vb.strip()))
                if not all(map(math.isfinite, (x, y, w, h))) or min(w, h) < 0:
                    return "corrupt", 0, 0
                return ("ok" if min(w, h) > 0 else "zero_size"), w, h
            if sizes == [None, None]:
                return "no_size", 0, 0
            w, h = map(_parse_svg_len, sizes)
            if w and h and all(map(math.isfinite, (w, h))):
                return "ok", w, h
        except (ET.ParseError, ValueError, OSError):
            pass
        return "corrupt", 0, 0
    try:
        with Image.open(path) as im:
            im.load()
            w, h = im.size
            return ("ok" if min(w, h) > 0 else "zero_size"), w, h
    except (OSError, ValueError, SyntaxError, Image.DecompressionBombError):
        return "corrupt", 0, 0


def resolve_title_lines(beat: dict) -> list[str]:
    """与 keynote_stage.js:renderTitleLines 完全同口径的标题行提取（兼容无换行单行 title）。"""
    tl = beat.get("titleLines")
    if isinstance(tl, list):
        return [str(x).strip() for x in tl if str(x or "").strip()]
    raw_title = str(beat.get("title") or "")
    return [x.strip() for x in raw_title.split("\n") if x.strip()]


def _norm_sync_text(text: str) -> str:
    return re.sub(r"[\s，。！？：；、,.!?:;\"'“”‘’（）()\[\]【】《》—…\-]+", "", str(text or "")).lower()


def _is_line_synced_with_trigger(title_line: str, trigger_text: str) -> bool:
    """核对同步轨标题行与 lineTrigger 存在真实同文关联（包含关系或字符重合度 >= 50%）。"""
    nt = _norm_sync_text(title_line)
    nw = _norm_sync_text(trigger_text)
    if not nt or not nw:
        return False
    if nw in nt or nt in nw:
        return True
    shorter, longer = (nw, nt) if len(nw) <= len(nt) else (nt, nw)
    hits = sum(1 for ch in shorter if ch in longer)
    return (hits / max(1, len(shorter))) >= 0.50


def beat_headline_text(beat: dict) -> str:
    """提取单拍主视觉标题/结论文本，用于相邻拍近义复读拦截。"""
    parts: list[str] = []
    if isinstance(beat.get("titleLines"), list):
        parts.extend(str(x) for x in beat["titleLines"] if x)
    for k in ("title", "keyword", "question", "answer", "topText", "bottomText"):
        if beat.get(k):
            parts.append(str(beat[k]))
    props = beat.get("props")
    if isinstance(props, dict):
        for k in ("titleLine1", "titleLine2"):
            if props.get(k):
                parts.append(str(props[k]))
    for band in beat.get("bands") or []:
        if isinstance(band, dict) and band.get("text"):
            parts.append(str(band["text"]))
    return norm("".join(parts))


def bigram_overlap(a: str, b: str) -> float:
    if len(a) < 6 or len(b) < 6:
        return 0.0
    ga = {a[i : i + 2] for i in range(len(a) - 1)}
    gb = {b[i : i + 2] for i in range(len(b) - 1)}
    if not ga or not gb:
        return 0.0
    return len(ga & gb) / min(len(ga), len(gb))


def main() -> int:
    ap = argparse.ArgumentParser(description="高定动效剧本 JSON 渲染前 0 Token 静态自动预检")
    ap.add_argument("--plan", required=True, help="剧本 JSON 路径")
    ap.add_argument("--fix", action="store_true", help="自动为高重合度字幕补上 hide_sub: true")
    ap.add_argument("--max-shot-sec", type=float, default=10.0, help="单拍最大允许时长（秒）")
    ap.add_argument("--max-static-sec", type=float, default=4.5, help="无多段推进的纯静态拍最大允许时长（秒，默认 4.5）")
    ap.add_argument("--max-list-static-sec", type=float, default=3.2, help="多条目列表拍无逐项 at/triggerWord 的最大静态时长（秒，默认 3.2）")
    ap.add_argument("--max-pause-sec", type=float, default=2.5, help="停顿/章隔拍（keynote-pause/divider-verdict/keyword-zoom）最大时长（秒，默认 2.5）")
    ap.add_argument("--min-media", type=int, default=3, help="正式全片去重后的最少独立本地图片素材数（默认 3）")
    ap.add_argument("--is-sample", action="store_true", help="短样模式（豁免全片独立素材数下限检查）")
    ap.add_argument("--allow-text-heavy", action="store_true", help="纯观点/数据片显式放行，豁免独立本地图片数下限")
    ap.add_argument("--has-audio", action="store_true", help="显式声明本片含旁白音频（防止配音前空 subtitles 绕过双轨门禁）")
    ap.add_argument("--words", default=None, help="可选：本机 mlx_whisper 校对后的 words.json 路径，启用防字中切镜（MID-WORD）硬校验")
    ap.add_argument("--recent-dir", action="append", default=[], help="可选：最近成片所在目录（可多次传入）")
    ap.add_argument("--ledger", default=None, help="可选：跨期视觉指纹账本 style-ledger.json 路径")
    ap.add_argument("--brief", default=None, help="可选：本片导演分镜单 brief.md 路径（读取 drive_mode / narrative_arc）")
    ap.add_argument("--allow-cover-domain-repeat", action="store_true", help="显式确认跨期同品牌家族封面构图域复用")
    ap.add_argument("--no-recent-check", action="store_true", help="显式关闭跨期视觉账本与同级目录防连撞检查")
    args = ap.parse_args()

    plan_path = Path(args.plan)
    project_root = resolve_project_root(plan_path)
    project_id = project_root.name
    data = json.loads(plan_path.read_text(encoding="utf-8"))
    errors: list[str] = []
    warnings: list[str] = []
    fixed = 0

    skin = data.get("skin")
    if not skin or skin not in VALID_SKINS:
        errors.append(f"必须显式声明顶层皮肤 skin，当前 '{skin}' 无效，仅支持 {len(VALID_SKINS)} 套现役皮肤 {sorted(VALID_SKINS)}")
    skin_meta = SKINS_META_MAP.get(str(skin or ""), {})
    cur_archetype = str(skin_meta.get("archetype") or "bento-soft")
    cur_skin_mode = str(skin_meta.get("mode") or "light")

    aspect = data.get("aspect", "3:4")
    if aspect not in VALID_ASPECTS:
        errors.append(f"画幅 '{aspect}' 无效，仅支持 {sorted(VALID_ASPECTS)}")

    sub_style = data.get("subtitleStyle")
    if sub_style is not None and sub_style not in VALID_SUBTITLE_STYLES:
        errors.append(f"顶层 subtitleStyle '{sub_style}' 无效，仅支持 {sorted(VALID_SUBTITLE_STYLES)}")

    card_elev = data.get("cardElevation")
    if card_elev is not None and card_elev not in VALID_CARD_ELEVATIONS:
        errors.append(f"顶层 cardElevation '{card_elev}' 无效，仅支持 {sorted(VALID_CARD_ELEVATIONS)}")

    grad_preset = data.get("gradientPreset")
    if grad_preset is not None and grad_preset not in VALID_GRADIENT_PRESETS:
        errors.append(f"顶层 gradientPreset '{grad_preset}' 无效，仅支持 {sorted(VALID_GRADIENT_PRESETS)}")
    elif grad_preset is not None and skin_meta.get("highlightStyle") == "solid-tape":
        warnings.append(
            f"当前皮肤 '{skin}' 属于 editorial-sharp 母型（highlightStyle='solid-tape' 实心反白贴条），显式传入的 gradientPreset='{grad_preset}' 将被忽略以防彩虹串味"
        )

    beats = data.get("beats") or []
    kind_counter: Counter[str] = Counter()
    unique_bitmap_media: set[str] = set()
    unique_svg_media: set[str] = set()
    beats_with_media = 0
    brief_p = Path(args.brief).expanduser().resolve() if args.brief else (project_root / "brief.md")
    brief_meta = parse_brief_frontmatter(brief_p if brief_p.is_file() else None)
    cur_drive_mode = str(data.get("driveMode") or brief_meta.get("drive_mode") or ("narrative_voice" if data.get("subtitles") else "unknown")).strip()
    cur_narrative_arc = str(data.get("narrativeArc") or brief_meta.get("narrative_arc") or "unknown").strip()
    if cur_narrative_arc not in ("unknown", "") and cur_narrative_arc not in VALID_NARRATIVE_ARCS:
        errors.append(f"narrative_arc '{cur_narrative_arc}' 非法，仅支持 {sorted(VALID_NARRATIVE_ARCS)}")

    if len(beats) < 2:
        errors.append("beats 至少需要 2 拍才能校验切页与节奏")
    else:
        durations: list[float] = []
        tr_counter: Counter[str] = Counter()
        prev_end = None
        prev_tr = None
        prev_kind = None
        prev_custom_tag = None

        for idx, b in enumerate(beats):
            bid = b.get("id") or f"beat-{idx+1}"
            kind = b.get("kind") or "seal"
            kind_counter[kind] += 1
            if kind != "custom" and kind not in BUILTIN_KINDS:
                errors.append(f"[{bid}] 未知内置拍型 '{kind}'（硬阻断：严禁静默降级为默认 seal，请核对 shot-cheatsheet.md）")

            s = float(b.get("start", -1))
            e = float(b.get("end", -1))
            if s < 0 or e <= s:
                errors.append(f"[{bid}] 起止时间无效（start={s}, end={e}）")
                continue
            if prev_end is not None and abs(s - prev_end) > 0.05:
                warnings.append(f"[{bid}] 与上一拍时间未无缝衔接（gap={s - prev_end:+.2f}s）")
            prev_end = e
            dur = e - s
            durations.append(dur)
            is_continuous_long_beat = (
                kind in ("custom", "video-clip")
                or (kind == "crop-callout" and isinstance(b.get("focusSteps"), list) and len(b["focusSteps"]) >= 2)
            )
            eff_max_shot = max(args.max_shot_sec, 22.0) if is_continuous_long_beat else args.max_shot_sec
            if dur > eff_max_shot:
                errors.append(f"[{bid}] 单拍时长 {dur:.2f}s 超过上限 {eff_max_shot}s")

            # 长静态拍多段推进校验（> max_static_sec 且无多段推进直接拦截）
            def _valid_rect(rect: object) -> bool:
                if not isinstance(rect, dict):
                    return False
                try:
                    w_v, h_v = float(rect.get("w", 0)), float(rect.get("h", 0))
                    return math.isfinite(w_v) and math.isfinite(h_v) and w_v > 0 and h_v > 0
                except (TypeError, ValueError):
                    return False

            if kind == "custom" and b.get("pageFile"):
                page_ref = str(b.get("pageFile") or "").strip()
                p_page = resolve_local_ref(page_ref, plan_path.parent)
                if p_page is None or not p_page.is_file():
                    errors.append(f"[{bid}] custom 引用的独立单镜 pageFile 不存在：{page_ref}")
                else:
                    src_txt = p_page.read_text(encoding="utf-8", errors="replace")
                    for bad_api in ("Math.random(", "Date.now(", "setInterval(", "requestAnimationFrame("):
                        if bad_api in src_txt:
                            errors.append(
                                f"[{bid}] pageFile '{p_page.name}' 含有非确定性调用 '{bad_api}'（违背 frame(t) 确定性渲染铁律，请改用基于时间 t 的纯函数计算）"
                            )
                    # 基于唯一真源 skins.json -> craftTokens 扫描自定义 HTML/CSS 反网页味禁令
                    no_comments = re.sub(r"<!--[\s\S]*?-->|/\*[\s\S]*?\*/", "", src_txt)
                    style_and_html = re.sub(r"<script[^>]*>[\s\S]*?</script>", "", no_comments, flags=re.IGNORECASE)
                    if CRAFT_TOKENS.get("allowGradientsInStage") is False:
                        if re.search(r"(?:linear|radial|conic)-gradient\s*\(", no_comments, flags=re.IGNORECASE):
                            errors.append(
                                f"[{bid}] pageFile '{p_page.name}' 含有 CSS 渐变（*-gradient），违反纯色极净契约，请改用干净纯色"
                            )
                    if CRAFT_TOKENS.get("allowPillBadges") is False:
                        if re.search(r"border-radius\s*:\s*999\d*px", no_comments, flags=re.IGNORECASE):
                            errors.append(
                                f"[{bid}] pageFile '{p_page.name}' 含有 999px 药丸胶囊（border-radius: 999px），违反零胶囊契约，请直接用纯排印字"
                            )
                    if CRAFT_TOKENS.get("allowSolidBordersInCustom") is False:
                        if re.search(r"border(?:-(?:top|right|bottom|left))?\s*:[^;{}'\"\n]*\bsolid\b", no_comments, flags=re.IGNORECASE):
                            errors.append(
                                f"[{bid}] pageFile '{p_page.name}' 含有 solid 实线描边框，违反纯净无框契约，请靠体量与纯色留白分层"
                            )
                        if re.search(r"<(?:line|polyline)\b|<path\b[^>]*\bstroke\s*=", style_and_html, flags=re.IGNORECASE):
                            errors.append(
                                f"[{bid}] pageFile '{p_page.name}' 含有 SVG 实线线条/流程图连线，请改用 ctx.mg 空间分裂/裁切运动关系表达"
                            )
                    max_chars = int(CRAFT_TOKENS.get("maxCustomVisibleChars") or 0)
                    if max_chars > 0:
                        vis_only = re.sub(r"<style[^>]*>[\s\S]*?</style>", " ", style_and_html, flags=re.IGNORECASE)
                        vis_only = re.sub(r"<[^>]+>", " ", vis_only)
                        cjk_cnt = len(re.findall(r"[\u4e00-\u9fff]", vis_only))
                        en_words = len(re.findall(r"[A-Za-z0-9_./+-]{2,}", vis_only))
                        unit_cnt = cjk_cnt + en_words
                        if unit_cnt > max_chars:
                            errors.append(
                                f"[{bid}] pageFile '{p_page.name}' 可见文字量过重（{unit_cnt} 词/字 > 上限 {max_chars}），严禁堆叠第三层解释性碎备注，请删至核心主词"
                            )
                    if not b.get("html"):
                        parser = ImageRefs()
                        parser.feed(src_txt)
                        parser.close()
                        css_urls = [
                            m.group(2).strip()
                            for s_blk in re.findall(r"<style[^>]*>([\s\S]*?)</style>", src_txt, flags=re.IGNORECASE)
                            for m in re.finditer(r"""url\(\s*(['"]?)([^'")]+)\1\s*\)""", s_blk, flags=re.IGNORECASE)
                            if m.group(2).strip() and not m.group(2).strip().startswith(("data:", "http://", "https://", "file://", "#"))
                        ]
                        for sub_img in [*parser.sources, *css_urls]:
                            resolved_sub = resolve_local_ref(sub_img, p_page.parent)
                            if resolved_sub is not None:
                                b.setdefault("_pageFileMedia", []).append(str(resolved_sub))

            if kind == "video-clip":
                raw_v = b.get("video")
                if not isinstance(raw_v, str) or not raw_v.strip():
                    errors.append(f"[{bid}] video-clip 必须提供非空字符串字段 video（支持 path.mp4#t=in,out）")
                else:
                    frag_in, frag_out = None, None
                    base_v = raw_v.strip()
                    if "#t=" in base_v:
                        base_v, frag = base_v.split("#t=", 1)
                        parts = [x.strip() for x in frag.split("&", 1)[0].split(",")]
                        try:
                            if parts and parts[0]:
                                frag_in = float(parts[0])
                            if len(parts) >= 2 and parts[1]:
                                frag_out = float(parts[1])
                        except ValueError:
                            errors.append(f"[{bid}] video-clip '#t=' 时间片段格式非法：{raw_v}")
                    c_in = float(b["clipIn"]) if b.get("clipIn") is not None else (frag_in if frag_in is not None else 0.0)
                    speed_v = float(b.get("speed") or 1.0)
                    if speed_v <= 0 or speed_v > 10.0:
                        errors.append(f"[{bid}] video-clip speed={speed_v} 超出合法区间 (0, 10]")
                    c_out = float(b["clipOut"]) if b.get("clipOut") is not None else (frag_out if frag_out is not None else c_in + dur * max(0.1, speed_v))
                    if c_in < 0 or c_out <= c_in:
                        errors.append(f"[{bid}] video-clip 截取区间非法（clipIn={c_in}, clipOut={c_out}）")
                    vp = resolve_local_ref(base_v.strip(), plan_path.parent)
                    if vp is not None and vp.is_file():
                        vst, _, _, vdur = probe_video_file(vp)
                        if vst == "ok" and vdur > 0 and c_out > vdur + 0.30:
                            errors.append(
                                f"[{bid}] video-clip 截取终点 clipOut={c_out:.2f}s 超过原片 '{vp.name}' 总时长 {vdur:.2f}s"
                            )

            def _entry_raw_at(entry: dict):
                return entry.get("_resolvedLocalAt") if entry.get("_resolvedLocalAt") is not None else entry.get("at")

            def _entry_has_tw(entry: dict) -> bool:
                tw = entry.get("triggerWord")
                return isinstance(tw, str) and bool(norm(tw))

            if kind == "crop-callout" and b.get("focusSteps") is not None:
                fsteps = b.get("focusSteps")
                if not isinstance(fsteps, list) or not fsteps:
                    errors.append(f"[{bid}] focusSteps 必须为非空数组")
                else:
                    prev_at = -1.0
                    for fsi, fs in enumerate(fsteps):
                        if not isinstance(fs, dict):
                            errors.append(f"[{bid}] focusSteps[{fsi}] 必须为对象")
                            continue
                        raw_at = _entry_raw_at(fs)
                        if raw_at is None:
                            if not _entry_has_tw(fs):
                                errors.append(f"[{bid}] focusSteps[{fsi}] 缺少数值字段 at（或非空 triggerWord）")
                        else:
                            try:
                                fs_at = float(raw_at)
                            except (TypeError, ValueError):
                                errors.append(f"[{bid}] focusSteps[{fsi}].at 非法：{raw_at}")
                                continue
                            if fs_at < 0 or fs_at >= dur:
                                errors.append(f"[{bid}] focusSteps[{fsi}].at={fs_at:.2f}s 超出镜内时长 [0, {dur:.2f}s)")
                            if fs_at < prev_at:
                                errors.append(f"[{bid}] focusSteps[{fsi}].at={fs_at:.2f}s 未按升序排列")
                            prev_at = fs_at
                        if not _valid_rect(fs.get("focusRect") or b.get("focusRect")):
                            errors.append(f"[{bid}] focusSteps[{fsi}] 缺少有效 focusRect（须含正数 w/h）")

            at_field_by_kind = {
                "left-anchor": "points",
                "flow-relay": "steps",
                "spotlight-list": "items",
                "steps-split": "steps",
                "cards-rail": "cards",
            }
            interactive_kinds = {
                "social-proof-counter",
                "terminal-command",
                "code-debug-card",
                "notebook-shield",
                "phone-switches",
                "curve-thermostat",
                "media-zoom",
                "soundwave-opener",
            }
            pause_kinds = {"keynote-pause", "divider-verdict", "keyword-zoom"}
            if kind in pause_kinds and dur > args.max_pause_sec:
                errors.append(
                    f"[{bid}] 节奏停顿拍 '{kind}' 时长 {dur:.2f}s > {args.max_pause_sec}s（呼吸停顿拍过长会造成 PPT 死定格，请压缩至 <= {args.max_pause_sec}s）"
                )
            if kind in at_field_by_kind:
                entries = b.get(at_field_by_kind[kind]) or []
                explicit_ats: list[float] = []
                pending_tws: list[str] = []
                for ei, entry in enumerate(entries):
                    if not isinstance(entry, dict):
                        continue
                    raw_at = _entry_raw_at(entry)
                    if raw_at is not None:
                        try:
                            ev_at = float(raw_at)
                        except (TypeError, ValueError):
                            errors.append(f"[{bid}] {at_field_by_kind[kind]}[{ei}].at 非法：{raw_at}")
                            continue
                        if ev_at < 0 or ev_at >= dur:
                            errors.append(f"[{bid}] {at_field_by_kind[kind]}[{ei}].at={ev_at:.2f}s 超出镜内时长 [0, {dur:.2f}s)")
                        explicit_ats.append(ev_at)
                    elif _entry_has_tw(entry):
                        pending_tws.append(norm(str(entry["triggerWord"])))
                list_thresh = args.max_list_static_sec if len(entries) >= 2 else args.max_static_sec
                if dur > list_thresh:
                    has_compiled_span = len(explicit_ats) >= 2 and (max(explicit_ats) - min(explicit_ats)) >= 0.9
                    has_authoring_tw = len(pending_tws) >= 1 and (len(explicit_ats) + len(set(pending_tws))) >= 2
                    if not (has_compiled_span or has_authoring_tw):
                        errors.append(
                            f"[{bid}] {kind} 时长 {dur:.2f}s > {list_thresh:.1f}s 且缺少逐条时间卡点（治落稳死寂：须为至少 2 条 {at_field_by_kind[kind]} 填 at 秒数且跨度 >= 0.9s，或配独立 triggerWord）"
                        )
            elif kind == "crop-callout":
                if dur > args.max_static_sec:
                    fsteps = b.get("focusSteps") or []
                    valid_ats = []
                    pending_tws = []
                    for fs in fsteps if isinstance(fsteps, list) else []:
                        if not isinstance(fs, dict):
                            continue
                        raw_at = _entry_raw_at(fs)
                        if raw_at is not None:
                            try:
                                valid_ats.append(float(raw_at))
                            except (TypeError, ValueError):
                                pass
                        elif _entry_has_tw(fs):
                            pending_tws.append(norm(str(fs["triggerWord"])))
                    has_compiled_span = len(valid_ats) >= 2 and (max(valid_ats) - min(valid_ats)) >= 1.2
                    has_authoring_tw = len(pending_tws) >= 1 and (len(valid_ats) + len(set(pending_tws))) >= 2
                    if not (has_compiled_span or has_authoring_tw):
                        errors.append(
                            f"[{bid}] crop-callout 时长 {dur:.2f}s > {args.max_static_sec}s 且无多焦区接力（须配 >= 2 段 focusSteps 且跨度 >= 1.2s，或配独立 triggerWord）"
                        )
            elif kind == "video-clip":
                pass
            elif kind in interactive_kinds:
                if dur > 6.5:
                    errors.append(
                        f"[{bid}] 交互/微推拍 '{kind}' 时长 {dur:.2f}s > 6.5s，请拆镜保持画面节奏"
                    )
            elif kind != "custom" and kind not in pause_kinds and dur > args.max_static_sec:
                anno_ats: list[float] = []
                anno_tws: list[str] = []
                for a in (b.get("annotations") or []):
                    if not isinstance(a, dict):
                        continue
                    raw_at = _entry_raw_at(a)
                    if raw_at is not None:
                        try:
                            anno_ats.append(float(raw_at))
                        except (TypeError, ValueError):
                            pass
                    elif _entry_has_tw(a):
                        anno_tws.append(norm(str(a["triggerWord"])))
                has_anno_span = len(anno_ats) >= 2 and (max(anno_ats) - min(anno_ats)) >= 1.2
                has_anno_tw = len(anno_tws) >= 1 and (len(anno_ats) + len(set(anno_tws))) >= 2
                has_anno_prog = (has_anno_span or has_anno_tw) and dur <= 6.5
                if not has_anno_prog:
                    errors.append(
                        f"[{bid}] 静态/单阶段拍型 '{kind}' 时长 {dur:.2f}s > {args.max_static_sec}s 无多段推进，请拆镜至 <= {args.max_static_sec}s 或加 >=2 段 annotations / 改用交互拍"
                    )

            # 相邻切页与相邻拍型防重（豁免电影自然硬切 cut/dissolve/camera-pan 与真机主力摄影轨）
            if idx > 0:
                tr = b.get("transition") or b.get("carry")
                if tr not in VALID_TRANSITIONS:
                    errors.append(f"[{bid}] 缺少有效自然切页 transition（允许：{sorted(VALID_TRANSITIONS)}）")
                else:
                    if prev_tr is not None and tr == prev_tr and tr not in EXEMPT_REPEAT_TRANSITIONS:
                        errors.append(f"[{bid}] 与上一拍连续重复使用了同一种花式遮罩切页 '{tr}'，请改用 cut / dissolve 自然硬切或轮换切页")
                    tr_counter[tr] += 1
                    prev_tr = tr

                if prev_kind is not None and kind == prev_kind and kind not in PRIMARY_MEDIA_KINDS:
                    if kind != "custom":
                        errors.append(f"[{bid}] 与上一拍连续重复使用同一装饰/表单拍型 '{kind}'，请改用真机摄影轨（video-clip / crop-callout）或独立 custom HTML 画布")
                    else:
                        curr_tag = b.get("layoutTag") or b.get("snippet") or b.get("pageFile")
                        if curr_tag and prev_custom_tag and curr_tag == prev_custom_tag:
                            errors.append(f"[{bid}] 与上一拍连续 custom 声明了相同的 layoutTag='{curr_tag}'，请切换版式结构")
                        elif not curr_tag:
                            warnings.append(f"[{bid}] 连续 custom 拍建议填写不同的 layoutTag 以便校验版式多样性")

            prev_kind = kind
            prev_custom_tag = (b.get("layoutTag") or b.get("snippet") or b.get("pageFile")) if kind == "custom" else None

            # 单屏结构重心 <=3 原则校验
            if kind == "flow-relay" and len(b.get("steps") or []) > 3:
                errors.append(f"[{bid}] flow-relay 步骤超过 3 组（违反 3 原则），请拆镜或改用 spotlight-list 逐条聚焦")
            if kind == "left-anchor" and len(b.get("points") or []) > 3:
                errors.append(f"[{bid}] left-anchor 要点超过 3 组（违反 3 原则），请精简至 3 条以内")
            if kind == "metric-tick" and len(b.get("metrics") or []) > 2:
                errors.append(f"[{bid}] metric-tick 同屏指标超过 2 组，请拆镜保留大数字冲击力")
            if kind == "spotlight-list" and len(b.get("items") or []) > 5:
                errors.append(f"[{bid}] spotlight-list 条目超过 5 条，手机竖屏阅读压力过大，请拆页")
            if kind == "phone-switches" and len(b.get("switches") or []) > 3:
                errors.append(f"[{bid}] phone-switches 开关超过 3 组（违反 3 原则），请精简至 3 组以内")
            if kind == "code-debug-card" and len(b.get("lines") or []) > 6:
                errors.append(f"[{bid}] code-debug-card 代码超过 6 行，竖屏字号会过密，请精简至 6 行以内")
            if b.get("cardElevation") is not None and b.get("cardElevation") not in VALID_CARD_ELEVATIONS:
                errors.append(f"[{bid}] cardElevation '{b.get('cardElevation')}' 无效，仅支持 {sorted(VALID_CARD_ELEVATIONS)}")
            if b.get("subtitleStyle") is not None and b.get("subtitleStyle") not in VALID_SUBTITLE_STYLES:
                errors.append(f"[{bid}] subtitleStyle '{b.get('subtitleStyle')}' 无效，仅支持 {sorted(VALID_SUBTITLE_STYLES)}")
            if b.get("gradientPreset") is not None and b.get("gradientPreset") not in VALID_GRADIENT_PRESETS:
                errors.append(f"[{bid}] gradientPreset '{b.get('gradientPreset')}' 无效，仅支持 {sorted(VALID_GRADIENT_PRESETS)}")
            if b.get("skin") is not None and b.get("skin") not in VALID_SKINS:
                errors.append(f"[{bid}] skin '{b.get('skin')}' 无效，仅支持 {len(VALID_SKINS)} 套现役皮肤 {sorted(VALID_SKINS)}")
            if b.get("titleAnim") is not None and b.get("titleAnim") not in VALID_TITLE_ANIMS:
                errors.append(f"[{bid}] titleAnim '{b.get('titleAnim')}' 无效，仅支持 {sorted(VALID_TITLE_ANIMS)}")
            if b.get("enterAnim") is not None and b.get("enterAnim") not in VALID_ENTER_ANIMS:
                errors.append(f"[{bid}] enterAnim '{b.get('enterAnim')}' 无效，仅支持 {sorted(VALID_ENTER_ANIMS)}")

        if len(durations) >= 3:
            ratio = max(durations) / max(0.01, min(durations))
            if ratio < 1.45:
                errors.append(
                    f"镜头时长过于均匀（最长 {max(durations):.2f}s / 最短 {min(durations):.2f}s = {ratio:.2f}x < 1.45x），易像 PPT 节拍器"
                )

        if tr_counter.get("zoom-through", 0) > 1:
            errors.append(f"高潮穿镜 'zoom-through' 使用了 {tr_counter['zoom-through']} 次（全片限用 1 次，防滥用）")
        total_transitions = max(0, len(beats) - 1)
        max_per_tr = max(2, math.ceil(total_transitions / 4))
        for tr_name, cnt in tr_counter.items():
            if tr_name != "zoom-through" and tr_name not in EXEMPT_REPEAT_TRANSITIONS and cnt > max_per_tr:
                errors.append(f"花式遮罩切页 '{tr_name}' 使用了 {cnt} 次（超过当前片长防套路红线 {max_per_tr} 次，常规跨句请改用 cut / dissolve）")

        # 单一非媒体装饰拍型全片防套娃上限（真机摄影轨与自由 HTML custom 画布不设配额上限）
        if len(beats) >= 6:
            max_per_kind = max(2, math.ceil(len(beats) / 4))
            for k_name, k_cnt in kind_counter.items():
                if k_name != "custom" and k_name not in PRIMARY_MEDIA_KINDS and k_cnt > max_per_kind:
                    errors.append(
                        f"装饰/卡片拍型 '{k_name}' 全片出现了 {k_cnt} 次（超过 {len(beats)} 拍视频防套娃上限 {max_per_kind} 次），请优先改用真机摄影轨或自由 custom HTML 画布"
                    )

        # 零圆角小胶囊硬拦截（读取 craftTokens.allowPillBadges 唯一真源）
        badge_beats: list[str] = []
        for idx, b in enumerate(beats):
            bid = b.get("id") or f"beat-{idx+1}"
            has_pills = bool(b.get("pills"))
            has_cmp_tag = any(
                isinstance(b.get(side), dict) and b[side].get("tag")
                for side in ("left", "right")
            )
            if has_cmp_tag:
                errors.append(f"[{bid}] 对比卡内不应堆叠重复总结小胶囊 tag，标题与正文已说透请直接留白")
            if has_pills or has_cmp_tag:
                badge_beats.append(bid)
        max_pill_beats = 0 if CRAFT_TOKENS.get("allowPillBadges") is False else 1
        if len(badge_beats) > max_pill_beats:
            errors.append(f"圆角小胶囊标签已禁用（命中拍：{', '.join(badge_beats)}），请移除 pills/tag 改用纯排印字")

        # 相邻两拍近义文案复读硬拦截（防为躲时长红线硬拆 a/b 近义卡片）
        chapter_intro_kinds = {"chapter-num-left", "keynote-pause", "contrast-beat", "question-flip"}
        for idx in range(1, len(beats)):
            prev_b, curr_b = beats[idx - 1], beats[idx]
            prev_id = prev_b.get("id") or f"beat-{idx}"
            curr_id = curr_b.get("id") or f"beat-{idx + 1}"
            h_prev = beat_headline_text(prev_b)
            h_curr = beat_headline_text(curr_b)
            ov = bigram_overlap(h_prev, h_curr)
            prev_is_intro = (prev_b.get("kind") or "") in chapter_intro_kinds and (curr_b.get("kind") or "") not in chapter_intro_kinds
            thresh = 0.55 if prev_is_intro else 0.40
            if ov >= thresh:
                errors.append(
                    f"[{prev_id} -> {curr_id}] 相邻两拍主文案重合度过高（bigram={ov:.0%} >= {thresh:.0%}），疑似同义复读拆镜；"
                    "请合并为单拍配合多段推进（at/focusSteps/annotations）或改写为不同信息层"
                )

        # 去重独立本地图片素材校验 + 3:4 横图邮票拦截 + 相邻撞图硬拦截 + 复用/占比警告
        def _media_view_sig(beat_obj: dict) -> str:
            k = str(beat_obj.get("kind") or "")
            if k == "video-clip":
                v_raw = str(beat_obj.get("video") or "")
                has_slice = ("#t=" in v_raw) or (beat_obj.get("clipIn") is not None) or (beat_obj.get("clipOut") is not None) or bool(beat_obj.get("focusRect")) or bool(beat_obj.get("camera"))
                return json.dumps([v_raw, beat_obj.get("clipIn"), beat_obj.get("clipOut"), beat_obj.get("focusRect"), beat_obj.get("camera")], sort_keys=True, ensure_ascii=False) if has_slice else ""
            if k in ("crop-callout", "spotlight-focus"):
                vals = [beat_obj.get("focusRect"), beat_obj.get("focusSteps"), beat_obj.get("lens"), beat_obj.get("circle")]
                return json.dumps(vals, sort_keys=True, ensure_ascii=False) if any(x is not None for x in vals) else ""
            return ""

        media_beat_hits: dict[str, list[str]] = {}
        prev_beat_media: set[str] = set()
        prev_media_bid = ""
        prev_media_sig = ""
        beats_with_media = 0
        for idx, b in enumerate(beats):
            bid = b.get("id") or f"beat-{idx+1}"
            kind = b.get("kind") or ""
            curr_beat_media: set[str] = set()
            extra_page_media = list(b.get("_pageFileMedia") or [])
            for raw_ref in [*collect_media_refs(b), *extra_page_media]:
                if raw_ref.startswith("data:image/"):
                    errors.append(f"[{bid}] 禁止图片 Base64 内联，请改为本地文件路径")
                    continue
                p = resolve_local_ref(raw_ref, plan_path.parent)
                if p is None:
                    continue
                if p.suffix.lower() == ".gif":
                    errors.append(f"[{bid}] 本地 GIF 请抽取确定静帧 PNG，或用 FFmpeg 原生拼装动图段：{p.name}")
                    continue
                if not p.exists():
                    errors.append(f"[{bid}] 引用的本地素材不存在：{p}")
                    continue
                status, w, h = probe_media_dimensions(p)
                if status in ("zero_size", "corrupt"):
                    errors.append(f"[{bid}] 素材损坏或零尺寸（{status}）：{p.name}")
                    continue
                p_key = str(p)
                curr_beat_media.add(p_key)
                if p.suffix.lower() == ".svg":
                    unique_svg_media.add(p_key)
                else:
                    unique_bitmap_media.add(p_key)
                if status == "no_size":
                    warnings.append(f"[{bid}] SVG 未声明尺寸，须在舞台核验解码：{p.name}")
                    continue

                if aspect == "3:4" and kind == "media-zoom" and b.get("imageFit") == "contain":
                    ar = w / max(1.0, h)
                    if ar > 1.35:
                        errors.append(
                            f"[{bid}] 3:4 竖屏下横图 '{p.name}'（{int(w)}x{int(h)}, 宽高比 {ar:.2f}:1）使用 media-zoom + contain 会缩成居中邮票字迹不清；请改用 crop-callout 聚焦裁切或 imageFit='cover'"
                        )
            curr_media_sig = _media_view_sig(b)
            if curr_beat_media:
                beats_with_media += 1
                overlap_imgs = sorted(Path(x).name for x in (prev_beat_media & curr_beat_media))
                same_view = (not curr_media_sig) or (not prev_media_sig) or (curr_media_sig == prev_media_sig)
                if idx > 0 and overlap_imgs and same_view:
                    errors.append(
                        f"[{prev_media_bid} -> {bid}] 相邻两拍连续撞用同一素材 {overlap_imgs}，请更换画面、显式声明不同时间切片/focusRect 或合并进同一拍推进"
                    )
                for mk in curr_beat_media:
                    media_beat_hits.setdefault(mk, []).append(bid)
            prev_beat_media = curr_beat_media
            prev_media_bid = bid
            prev_media_sig = curr_media_sig

        for mk, hit_bids in media_beat_hits.items():
            if len(hit_bids) > 2:
                warnings.append(
                    f"素材 '{Path(mk).name}' 全片出现了 {len(hit_bids)} 次（{', '.join(hit_bids)}），建议单图最多复用 2 次（首尾呼应），其余换用未使用的实机图或裁切图"
                )

        unique_total = len(unique_bitmap_media) + len(unique_svg_media)
        total_dur = float(data.get("duration") or (beats[-1].get("end", 0) if beats else 0))

        # 片内空间构图族熵、顶左标题防焊死、景别跨度与 custom 变量检查
        families = [resolve_beat_family(b, cur_skin_mode) for b in beats]
        docks = [resolve_title_dock(b) for b in beats]

        for idx in range(1, len(beats)):
            if families[idx] == "F1_STACK_LIST" and families[idx - 1] == "F1_STACK_LIST":
                b_prev = beats[idx - 1].get("id") or f"beat-{idx}"
                b_curr = beats[idx].get("id") or f"beat-{idx + 1}"
                errors.append(
                    f"[{b_prev} -> {b_curr}] 纵向列表构图族 F1_STACK_LIST 严禁相邻连排（{beats[idx - 1].get('kind')} -> {beats[idx].get('kind')}），请穿插真媒/Bento/暗窗或无框洗盘拍"
                )
        for idx in range(2, len(beats)):
            f0, f1, f2 = families[idx - 2], families[idx - 1], families[idx]
            if f0 == f1 == f2 and f0 not in ("F4_MEDIA_STAGE", "F5_FULLBLEED_IMPACT", "F_CUSTOM"):
                ids3 = [beats[j].get("id") or f"beat-{j + 1}" for j in (idx - 2, idx - 1, idx)]
                errors.append(f"[{ ' -> '.join(ids3) }] 同一空间构图族 '{f0}' 连续 3 连击，易产生 PPT 表单疲劳，请插入异构拍型")

        top_left_streak = 0
        for idx, dk in enumerate(docks):
            if dk == "top-left":
                top_left_streak += 1
                if top_left_streak >= 4 and not args.is_sample:
                    ids4 = [beats[j].get("id") or f"beat-{j + 1}" for j in range(idx - 3, idx + 1)]
                    errors.append(
                        f"[{ ' -> '.join(ids4) }] 连续 {top_left_streak} 拍全部停留在顶左双行标题母版（视线锚点焊死）；"
                        "请给带图/切片拍设置 titleDock='bottom' / 'overlay-bottom' / bleed:true，或穿插居中洗盘章"
                    )
            else:
                top_left_streak = 0

        if len(beats) >= 8 and not args.is_sample:
            f1_cnt = sum(1 for f in families if f == "F1_STACK_LIST")
            if f1_cnt / len(beats) > 0.25:
                errors.append(
                    f"全片 F1_STACK_LIST 纵向列表拍过多（{f1_cnt}/{len(beats)} = {f1_cnt / len(beats):.0%} > 25% 上限），请改用真机图、Bento 对比或独立画布"
                )

        if len(beats) >= 10 and not args.is_sample and not args.allow_text_heavy:
            distinct_fams = set(families)
            dual_track_cnt = sum(
                1 for i, b in enumerate(beats)
                if b.get("kind") == "custom" or families[i] in ("F4_MEDIA_STAGE", "F5_FULLBLEED_IMPACT")
            )
            dual_track_dominant = (dual_track_cnt / max(1, len(beats))) >= 0.65
            min_fams_req = 2 if dual_track_dominant else 4
            if len(distinct_fams) < min_fams_req:
                errors.append(f"全片仅覆盖 {len(distinct_fams)} 种空间构图族 {sorted(distinct_fams)}（要求 >= {min_fams_req} 种），构图过于单一")
            wash_cnt = sum(
                1 for i, b in enumerate(beats)
                if families[i] == "F5_FULLBLEED_IMPACT"
                or (b.get("kind") == "bento-showcase" and b.get("darkHero") is not False and cur_skin_mode == "light")
            )
            if wash_cnt < 1:
                errors.append(f"全片明暗反差/无框破边洗盘拍仅 {wash_cnt} 处（>=10 拍要求 >= 1 处，如 bleed:true / band-contrast / contrast-beat / darkHero）")
            cu_cnt = sum(1 for b in beats if is_closeup_beat(b))
            if cu_cnt < 2:
                errors.append(f"全片 CU/ECU 大特写镜头仅 {cu_cnt} 处（>=10 拍要求 >= 2 处，如 crop-callout / spotlight-focus(lens) / video-clip(focusRect|camera) / keyword-zoom）")

        for b in beats:
            if b.get("kind") == "custom" and b.get("pageFile"):
                pf = resolve_local_ref(str(b["pageFile"]), plan_path.parent)
                if pf and pf.is_file():
                    pf_txt = pf.read_text(encoding="utf-8", errors="ignore")
                    if "var(--sk-" not in pf_txt:
                        warnings.append(f"[{b.get('id')}] custom pageFile '{pf.name}' 未使用 var(--sk-*) 舞台皮肤令牌，换母型时易产生硬编码色差")

        assets_dir = project_root / "assets"
        has_project_mp4 = assets_dir.is_dir() and any(
            p.is_file() and p.suffix.lower() in (".mp4", ".mov", ".webm", ".mkv", ".m4v")
            for p in assets_dir.iterdir()
        )
        vclip_beats_cnt = sum(1 for b in beats if b.get("kind") == "video-clip")
        climax_cnt = sum(
            1 for b in beats
            if b.get("kind") == "custom"
            or b.get("bleed")
            or (b.get("kind") == "crop-callout" and isinstance(b.get("focusSteps"), list) and len(b["focusSteps"]) >= 2)
            or (b.get("kind") == "video-clip" and isinstance(b.get("camera"), list) and len(b["camera"]) >= 2)
        )

        if not args.is_sample and not args.allow_text_heavy and total_dur >= 30.0:
            if has_project_mp4 and vclip_beats_cnt == 0:
                errors.append(
                    f"工程 {assets_dir} 下已存在原片视频素材，但全片 video-clip 拍数为 0（严禁采了官方/真机原片却闲置不用）"
                )
            if climax_cnt == 0:
                errors.append(
                    "正式片缺少高潮视觉锤：全片既无 kind='custom'（144 动效画布/隐喻道具）也无 bleed:true 满屏破框真媒拍，禁止 100% 拿常规框内卡片拼盘"
                )
            if unique_total < args.min_media and vclip_beats_cnt == 0:
                errors.append(
                    f"全片仅引用了 {unique_total} 张去重后的真实本地素材（低于要求 {args.min_media} 张），"
                    "请先从官网/文档/真机补齐高清素材后再渲染；若确为纯观点/纯数据拆解片，请显式加 --allow-text-heavy 放行"
                )
            elif beats:
                media_ratio = beats_with_media / len(beats)
                req_ratio = 0.50 if cur_drive_mode in ("kinetic_visual", "action_flow") else 0.35
                if media_ratio < req_ratio:
                    errors.append(
                        f"全片含真图/原片镜头占比不达标（{beats_with_media}/{len(beats)} = {media_ratio:.0%} < {req_ratio:.0%} 硬下限，当前模式 '{cur_drive_mode}'）；"
                        "请将纯文字装饰卡片替换为 video-clip / crop-callout / spotlight-focus / hero-stage 真媒镜头"
                    )

    # 跨片多维冷却防撞校验（优先读取 style-ledger.json 唯一账本，无账本时回退扫活跃区已成片并排除 _archive 与自身）
    recent_scanned_count: int | None = None
    ledger_status_tag = ""
    ledger_path: Path | None = None
    if not args.no_recent_check:
        if args.ledger:
            cand_lp = Path(args.ledger).expanduser().resolve()
            if cand_lp.is_file():
                ledger_path = cand_lp
        elif args.recent_dir:
            for rd in args.recent_dir:
                cand_lp = Path(rd).expanduser().resolve() / "style-ledger.json"
                if cand_lp.is_file():
                    ledger_path = cand_lp
                    break
        else:
            cand_lp = project_root.parent / "style-ledger.json"
            if cand_lp.is_file():
                ledger_path = cand_lp

    cur_cover_layout: str | None = None
    cur_cover_domain: str | None = None
    cov_json_p = project_root / "cover.json"
    if cov_json_p.is_file():
        try:
            cov_obj = json.loads(cov_json_p.read_text(encoding="utf-8"))
            cur_cover_layout = str(cov_obj.get("layout") or "phone-float").strip()
            cur_cover_domain = COVER_DOMAINS_LINT.get(cur_cover_layout, "D_DEVICE")
        except (OSError, ValueError):
            pass

    if not args.no_recent_check and beats and (ledger_path is not None or args.recent_dir):
        cur_b0_kind = str(beats[0].get("kind") or "seal")
        cur_skin = str(data.get("skin") or "").strip()
        cur_tr3 = [str(b.get("transition") or "none") for b in beats[:3]]
        cur_used_chnum = any(b.get("kind") == "chapter-num-left" for b in beats)
        cur_ace_decor = {str(b.get("kind") or "seal") for b in beats} - DECOR_EXEMPT_KINDS

        recent_entries: list[dict] = []
        if ledger_path is not None:
            try:
                lraw = json.loads(ledger_path.read_text(encoding="utf-8"))
                all_ents = [
                    e for e in (lraw.get("entries") or [])
                    if isinstance(e, dict)
                    and str(e.get("projectId") or "") != project_id
                    and str(e.get("aspect") or "3:4") == aspect
                ]
                recent_entries = list(reversed(all_ents[-3:]))  # index 0 = 最近 1 期
                ledger_status_tag = f"账本已核{len(recent_entries)}期"
            except (OSError, ValueError):
                recent_entries = []

        if not recent_entries and args.recent_dir:
            ledger_status_tag = "账本:uninitialized"
            recent_plans: list[tuple[float, Path]] = []
            for rd in args.recent_dir:
                rdp = Path(rd).expanduser().resolve()
                if not rdp.exists():
                    continue
                for p in rdp.rglob("plan*.json"):
                    if "_archive" in p.parts or p.name.startswith("."):
                        continue
                    p_root = resolve_project_root(p)
                    if p_root == project_root:
                        continue
                    try:
                        recent_plans.append((p.stat().st_mtime, p))
                    except OSError:
                        continue
            recent_plans.sort(key=lambda x: x[0], reverse=True)
            seen_projects: set[str] = set()
            for _, rp in recent_plans:
                p_root = resolve_project_root(rp)
                label = p_root.name
                if label in seen_projects:
                    continue
                seen_projects.add(label)
                if len(seen_projects) > 3:
                    break
                try:
                    rdata = json.loads(rp.read_text(encoding="utf-8"))
                    if str(rdata.get("aspect") or "3:4") != aspect:
                        continue
                    rbeats = rdata.get("beats") or []
                    if not rbeats:
                        continue
                    rskin = str(rdata.get("skin") or "").strip()
                    r_meta = SKINS_META_MAP.get(rskin, {})
                    r_cov_layout = None
                    if (p_root / "cover.json").is_file():
                        r_cov_layout = str(json.loads((p_root / "cover.json").read_text(encoding="utf-8")).get("layout") or "")
                    recent_entries.append({
                        "projectId": label,
                        "skin": rskin,
                        "archetype": str(r_meta.get("archetype") or ("dark-tech" if rskin == "apple-dark" else "bento-soft")),
                        "coverLayout": r_cov_layout,
                        "coverDomain": COVER_DOMAINS_LINT.get(r_cov_layout or "", None) if r_cov_layout else None,
                        "narrativeArc": "chapter_essay" if any(x.get("kind") == "chapter-num-left" for x in rbeats) else "unknown",
                        "driveMode": "narrative_voice" if rdata.get("subtitles") else "action_flow",
                        "openerKind": str(rbeats[0].get("kind") or "seal"),
                        "transitionsHead3": [str(x.get("transition") or "none") for x in rbeats[:3]],
                        "usedChapterNumLeft": any(x.get("kind") == "chapter-num-left" for x in rbeats),
                        "aceDecorKinds": sorted({str(x.get("kind") or "seal") for x in rbeats} - DECOR_EXEMPT_KINDS),
                    })
                except (OSError, ValueError):
                    continue

        recent_scanned_count = len(recent_entries)
        if recent_entries:
            last = recent_entries[0]
            last_id = last.get("projectId")
            # 1. 品牌视觉家族（母型 / 主皮肤 / 封面）统一降为非阻断观察提示，保障账号统一品牌识别度
            if last.get("skin") == cur_skin:
                warnings.append(f"跨片皮肤观察：上一期 ({last_id}) 同样使用了皮肤 '{cur_skin}'（固定主皮肤属合法品牌统一；若需微调情绪可切换浅/暗同系场）")
            elif last.get("archetype") == cur_archetype:
                warnings.append(f"跨片母型观察：上一期 ({last_id}) 同样属于 '{cur_archetype}' 现代家族")

            # 2. 封面版式与构图域降为非阻断观察提示
            if cur_cover_layout and last.get("coverLayout"):
                if cur_cover_layout == last.get("coverLayout"):
                    warnings.append(
                        f"跨期封面观察：上一期 ({last_id}) 同样使用 cover.layout='{cur_cover_layout}'（同家族固定版式放行）"
                    )
                elif not args.allow_cover_domain_repeat and cur_cover_domain and last.get("coverDomain") == cur_cover_domain:
                    warnings.append(
                        f"跨期封面构图域观察：上一期 ({last_id}) 同属 '{cur_cover_domain}'"
                    )

            # 3. 叙事弧线改为提示，但 01/02/03 编号讲义八股（chapter-num-left）与无图凑数装饰卡雷同继续硬阻断
            if cur_narrative_arc not in ("unknown", "") and last.get("narrativeArc") not in ("unknown", "", None):
                if cur_narrative_arc == last.get("narrativeArc"):
                    warnings.append(
                        f"跨期叙事弧线提示：上一期 ({last_id}) 同样采用 narrative_arc='{cur_narrative_arc}'"
                    )
            if cur_used_chnum and last.get("usedChapterNumLeft"):
                errors.append(
                    f"跨期分章八股拦截：上一期 ({last_id}) 已使用 'chapter-num-left'（01/02/03 大序号分章），本期严禁连续使用编号讲义分章（请改用 band-contrast / contrast-beat / 真机破框直切）"
                )

            # 4. A/C/E 池无图装饰组件拍高重合继续硬拦截（防止偷懒塞假表单组件）
            last_decor = set(last.get("aceDecorKinds") or [])
            overlap_decor = sorted(cur_ace_decor & last_decor)
            if not args.is_sample and len(overlap_decor) >= 3:
                errors.append(
                    f"跨期装饰组件高度重合：本片与上一期 ({last_id}) 重复使用了 {len(overlap_decor)} 种无图装饰组件拍 {overlap_decor}（上限 < 3 种）；"
                    "请替换为真实截图/原片切片（video-clip / crop-callout）或独立 custom 动效画布"
                )

            # 5. 仅硬拦老旧 inline-switch 连撞；真机拍开场放行
            seen_b0_same = [e.get("projectId") for e in recent_entries if cur_b0_kind != "custom" and e.get("openerKind") == cur_b0_kind]
            seen_tr3_same = [e.get("projectId") for e in recent_entries if len(cur_tr3) >= 3 and list(e.get("transitionsHead3") or []) == cur_tr3]
            if cur_b0_kind == "inline-switch" and seen_b0_same:
                errors.append(f"跨片开头撞脸：第 1 镜再次使用老旧 'inline-switch'，与最近成片 {seen_b0_same} 重复")
            elif last.get("openerKind") == cur_b0_kind and cur_b0_kind not in ("custom", *PRIMARY_MEDIA_KINDS):
                warnings.append(f"跨片开头提示：第 1 镜 '{cur_b0_kind}' 与上一期 ({last_id}) 相同，建议优先用真机画面或 custom 开场")
            if len(seen_tr3_same) >= 1:
                warnings.append(f"跨片转场趋同：前 3 镜转场 {cur_tr3} 与近期 {seen_tr3_same} 完全一致，建议打散第 2/3 镜切页")
            if (
                len(recent_entries) >= 2
                and all(e.get("driveMode") == "narrative_voice" for e in recent_entries[:2])
                and cur_drive_mode == "narrative_voice"
                and has_project_mp4
            ):
                warnings.append("跨期驱动模式提醒：已连续 2 期采用全程 narrative_voice 且本工程含真机视频，强烈建议改用 action_flow 少人声实操流或开启 --montage 快剪")

    has_audio_mode = bool(
        getattr(args, "has_audio", False)
        or data.get("audio")
        or data.get("narration")
        or data.get("subtitles")
        or ((data.get("avatar") or {}).get("env"))
    )

    # 零眉标、两行上短下长、同步轨双校验与去 AI 互动尾句静态校验
    for idx, b in enumerate(beats):
        bid = b.get("id") or f"beat-{idx+1}"
        if b.get("eyebrow"):
            errors.append(f"[{bid}] 禁止使用眉标小字字段 eyebrow（主标题上方严禁叠眉标）")
        if b.get("progressLabel"):
            errors.append(f"[{bid}] 禁止使用主标题上方章节眉标字段 progressLabel（零 01 / xxx 眉标；进度请改用标题下方圆点 stepIndex/totalSteps）")
        t_lines = resolve_title_lines(b)
        if len(t_lines) == 2:
            w1, w2 = visual_line_width(t_lines[0]), visual_line_width(t_lines[1])
            if w1 >= w2 + 0.4:
                warnings.append(
                    f"[{bid}] 两行主标题疑似违背「上短下长」（第1行 '{t_lines[0]}' 宽 {w1:.1f} >= 第2行 '{t_lines[1]}' 宽 {w2:.1f}），请调短上行"
                )
        t_anim = b.get("titleAnim")
        if t_anim in SYNC_REQUIRED_TITLE_ANIMS and has_audio_mode and not b.get("allowUnsyncedTitle"):
            lt = b.get("lineTriggers")
            if not t_lines:
                errors.append(f"[{bid}] 使用强时间流字效 titleAnim='{t_anim}' 但该拍无标题文本")
            elif not isinstance(lt, list) or len(lt) != len(t_lines):
                errors.append(
                    f"[{bid}] 有旁白模式下 titleAnim='{t_anim}' 必须声明与标题行数({len(t_lines)})等长的 lineTriggers"
                    f"（提炼型页眉请用默认 mask-rise，无旁白纯配乐片可设 allowUnsyncedTitle: true）"
                )
            else:
                for li, (line_txt, trig_txt) in enumerate(zip(t_lines, lt)):
                    if not isinstance(trig_txt, str) or not trig_txt.strip():
                        errors.append(f"[{bid}] lineTriggers[{li}] 必须为非空字符串")
                    elif not _is_line_synced_with_trigger(line_txt, trig_txt):
                        errors.append(
                            f"[{bid}] 同步轨标题与人声不同文：第 {li+1} 行 '{line_txt}' 与 lineTriggers[{li}]='{trig_txt}'"
                            f" 无包含关系且重合度不足 50%（提炼型页眉请改用 mask-rise + highlightTrigger）"
                        )
        if idx == len(beats) - 1:
            tail_text = " ".join(collect_beat_texts(b))
            for pat in FORBIDDEN_CTA_PATTERNS:
                if pat in tail_text:
                    errors.append(f"[{bid}] 尾镜包含被禁用的 AI 互动套路 '{pat}'，请干脆收束")

    # 字幕查重与全片隐藏比例红线（无旁白/空字幕模式自动跳过）
    subtitles = data.get("subtitles") or []
    for si, sub in enumerate(subtitles):
        if not isinstance(sub, dict):
            continue
        mid = (float(sub.get("start", 0)) + float(sub.get("end", 0))) / 2.0
        owner = next((b for b in beats if float(b["start"]) <= mid <= float(b["end"])), None)
        if sub.get("hide_sub"):
            continue
        if not owner:
            continue
        owner_kind = str(owner.get("kind") or "")
        ratio = overlap_ratio(sub.get("text", ""), collect_beat_texts(owner))
        if ratio >= SUBTITLE_OVERLAP_THRESHOLD:
            if owner_kind in FULLSCREEN_HEADLINE_KINDS:
                if args.fix:
                    sub["hide_sub"] = True
                    fixed += 1
                else:
                    errors.append(
                        f"字幕 #{si+1} '{sub.get('text')}' 与纯大字拍 [{owner.get('id')}] ({owner_kind}) 重合度 {ratio:.0%} >= {SUBTITLE_OVERLAP_THRESHOLD:.0%}，"
                        f"应设 hide_sub: true（纯大字拍可加 --fix 自动修）"
                    )
            else:
                errors.append(
                    f"字幕 #{si+1} '{sub.get('text')}' 与内容拍 [{owner.get('id')}] ({owner_kind}) 画面文案连续词块重合度 {ratio:.0%} >= {SUBTITLE_OVERLAP_THRESHOLD:.0%}："
                    f"请将画面标题/subline/卡片文案提炼为互补短锚点（禁止隐藏正片内容拍字幕逃避查重）"
                )

    if subtitles:
        total_subs = len(subtitles)
        hidden_subs = sum(1 for s in subtitles if isinstance(s, dict) and s.get("hide_sub"))
        max_hidden_allowed = 1 if total_subs < 5 else math.floor(total_subs * MAX_HIDE_SUB_RATIO)
        if hidden_subs > max_hidden_allowed:
            errors.append(
                f"全片 {total_subs} 条字幕中有 {hidden_subs} 条 ({hidden_subs / total_subs:.0%}) 被设为 hide_sub: true"
                f"（超过 {MAX_HIDE_SUB_RATIO:.0%} 硬上限，最多允许 {max_hidden_allowed} 条），会导致成片字幕断档闪烁；"
                f"请恢复正片内容拍字幕并将画面文案提炼为互补短词"
            )
        if not args.is_sample and total_dur >= 30.0:
            voiced_dur = sum(
                max(0.0, float(s.get("end", 0)) - float(s.get("start", 0)))
                for s in subtitles if isinstance(s, dict)
            )
            voiced_ratio = voiced_dur / max(1.0, total_dur)
            if voiced_ratio > 0.985:
                warnings.append(
                    f"人声占空比极满（{voiced_ratio:.1%} > 98.5%），建议确认句间是否留有自然标点换气"
                )

    # 防字中切镜（MID-WORD）硬门禁：切镜点严禁劈在人声字词发音正中间
    if getattr(args, "words", None):
        wp = Path(args.words).expanduser().resolve()
        if not wp.is_file():
            errors.append(f"传入的 --words 词表文件不存在：{wp}")
        else:
            scripts_dir = str(Path(__file__).resolve().parent)
            if scripts_dir not in sys.path:
                sys.path.insert(0, scripts_dir)
            from build_video import load_word_tokens  # type: ignore

            try:
                wtoks = load_word_tokens(wp)
            except Exception as exc:
                errors.append(f"解析 --words 词表失败：{exc}")
                wtoks = []
            if wtoks and len(beats) >= 2:
                for idx in range(1, len(beats)):
                    b = beats[idx]
                    if b.get("allowMidWordCut") is True:
                        continue
                    bid = b.get("id") or f"beat-{idx + 1}"
                    cut_t = float(b.get("start", 0.0))
                    if args.is_sample and cut_t >= total_dur - 0.02:
                        continue
                    hit_w = next(
                        (
                            w for w in wtoks
                            if (w["end"] - w["start"]) >= 0.075
                            and (w["start"] + 0.035) < cut_t < (w["end"] - 0.035)
                        ),
                        None,
                    )
                    if hit_w is not None:
                        errors.append(
                            f"[{bid}] 切镜时间 {cut_t:.2f}s 劈在发音词 '{hit_w['text']}' ({hit_w['start']:.2f}s–{hit_w['end']:.2f}s) 正中间"
                            f"（造成吞字与声画顿挫）；请将切点对齐到句末气口（如 <= {hit_w['start']:.2f}s 或 >= {hit_w['end']:.2f}s）"
                        )

    # 音效派生与共用硬门禁（与 build_video 混音前共用同一 validate_sfx_events）
    sfx_receipt_str = "音效：未派生"
    if beats:
        scripts_dir = str(Path(__file__).resolve().parent)
        if scripts_dir not in sys.path:
            sys.path.insert(0, scripts_dir)
        from build_video import derive_sfx_events  # type: ignore
        from sfx_mixer import validate_sfx_events  # type: ignore

        plan_dur = float(data.get("duration") or (beats[-1].get("end") or 15.0))
        derived_sfx = derive_sfx_events(data, plan_dur)
        sfx_errs, sfx_warns = validate_sfx_events(
            derived_sfx,
            plan=data,
            base_dir=plan_path.parent,
            require_custom_files=True,
        )
        errors.extend(sfx_errs)
        warnings.extend(sfx_warns)
        prof_id = (derived_sfx.get("sfxProfile") or {}).get("id") or "default"
        ev_cnt = len(derived_sfx.get("events") or [])
        sfx_receipt_str = f"音效：{prof_id}({ev_cnt}条)"

    # 写盘前严判 errors：有任意违规或隐藏占比超标时坚决不写脏原 plan.json
    if fixed > 0 and not errors:
        plan_path.write_text(json.dumps(data, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        print(f"已自动为 {fixed} 条纯大字拍高重合字幕补充 hide_sub: true")

    for w in warnings:
        print(f"⚠ {w}")

    if errors:
        print(f"❌ 静态质检未通过（{len(errors)} 项问题，有效素材：位图 {len(unique_bitmap_media)} / SVG {len(unique_svg_media)}）：", file=sys.stderr)
        for err in errors:
            print(f"  - {err}", file=sys.stderr)
        return 1

    av = data.get("avatar") or {}
    if av.get("enabled"):
        segs = av.get("segments") or []
        vis_sec = sum(max(0.0, float(x.get("end", 0)) - float(x.get("start", 0))) for x in segs if x.get("visible"))
        tot = max(0.1, float(data.get("duration") or (beats[-1].get("end", 1) if beats else 1)))
        av_str = f"开启({vis_sec / tot:.0%})"
    else:
        av_str = "关闭"
    mode_str = f"有字幕({len(subtitles)}条)" if subtitles else "无旁白纯视觉"
    distinct_kinds = len(kind_counter)
    recent_str = f"｜{ledger_status_tag or f'跨片已扫 {recent_scanned_count} 份'}" if recent_scanned_count is not None else ""
    media_pct_str = f"{beats_with_media}/{len(beats)}({beats_with_media / len(beats):.0%})" if beats else "0/0"
    print(
        f"✅ 静态质检通过｜母型：{cur_archetype}({skin})｜扫描 {len(beats)} 拍（独立拍型 {distinct_kinds} 种 / 真媒拍 {media_pct_str}）｜"
        f"去重素材 {len(unique_bitmap_media) + len(unique_svg_media)} 张（位图 {len(unique_bitmap_media)} / SVG {len(unique_svg_media)}）｜"
        f"小人：{av_str}｜{mode_str}｜{sfx_receipt_str}{recent_str}｜0 静检违规"
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
