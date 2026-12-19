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
 10. 圆角小胶囊跨镜重复泛滥（全片最多允许 1 镜带胶囊标签）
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


def load_valid_gradient_presets() -> set[str]:
    skins_json = Path(__file__).resolve().parent.parent / "assets" / "skins" / "skins.json"
    if skins_json.exists():
        try:
            data = json.loads(skins_json.read_text(encoding="utf-8"))
            gp = data.get("gradientPresets") or {}
            if isinstance(gp, dict) and gp:
                return set(gp.keys())
        except (OSError, ValueError):
            pass
    return {"high-energy", "vivid-chroma", "cool-breeze", "ultra-thin", "hey-siri", "beauty-shot", "focus-me"}


VALID_SKINS = load_valid_skins()
VALID_GRADIENT_PRESETS = load_valid_gradient_presets()
VALID_ASPECTS = {"3:4", "16:9"}
VALID_TITLE_ANIMS = {"mask-rise", "chunk-pop", "type-cursor", "highlight-sweep", "slam-scale", "none"}
SYNC_REQUIRED_TITLE_ANIMS = {"chunk-pop", "type-cursor", "slam-scale"}
VALID_ENTER_ANIMS = {"spring-pop", "mask-unveil", "stamp-slam", "stroke-grow"}
VALID_TRANSITIONS = {
    "ribbon-slide",
    "iris-open",
    "mask-wipe",
    "morph-carry",
    "camera-pan",
    "zoom-through",
}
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
VALID_SUBTITLE_STYLES = {"classic", "soft"}
VALID_CARD_ELEVATIONS = {"default", "paper"}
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
    ap.add_argument("--max-pause-sec", type=float, default=2.5, help="停顿/章隔拍（keynote-pause/divider-verdict/keyword-zoom）最大时长（秒，默认 2.5）")
    ap.add_argument("--min-media", type=int, default=3, help="正式全片去重后的最少独立本地图片素材数（默认 3）")
    ap.add_argument("--is-sample", action="store_true", help="短样模式（豁免全片独立素材数下限检查）")
    ap.add_argument("--allow-text-heavy", action="store_true", help="纯观点/数据片显式放行，豁免独立本地图片数下限")
    ap.add_argument("--has-audio", action="store_true", help="显式声明本片含旁白音频（防止配音前空 subtitles 绕过双轨门禁）")
    ap.add_argument("--recent-dir", action="append", default=[], help="可选：最近成片所在目录（可多次传入），扫描最近 3 份 plan.json 防止跨片撞开头")
    args = ap.parse_args()

    plan_path = Path(args.plan)
    data = json.loads(plan_path.read_text(encoding="utf-8"))
    errors: list[str] = []
    warnings: list[str] = []
    fixed = 0

    skin = data.get("skin")
    if not skin or skin not in VALID_SKINS:
        errors.append(f"必须显式声明顶层皮肤 skin，当前 '{skin}' 无效，仅支持 7 套现役皮肤 {sorted(VALID_SKINS)}")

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

    beats = data.get("beats") or []
    kind_counter: Counter[str] = Counter()
    unique_bitmap_media: set[str] = set()
    unique_svg_media: set[str] = set()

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
            if dur > args.max_shot_sec:
                errors.append(f"[{bid}] 单拍时长 {dur:.2f}s 超过上限 {args.max_shot_sec}s")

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
                if dur > args.max_static_sec:
                    has_compiled_span = len(explicit_ats) >= 2 and (max(explicit_ats) - min(explicit_ats)) >= 1.2
                    has_authoring_tw = len(pending_tws) >= 1 and (len(explicit_ats) + len(set(pending_tws))) >= 2
                    if not (has_compiled_span or has_authoring_tw):
                        errors.append(
                            f"[{bid}] {kind} 时长 {dur:.2f}s > {args.max_static_sec}s 且缺少逐条时间卡点（须为至少 2 条 {at_field_by_kind[kind]} 填 at 秒数且跨度 >= 1.2s，或配独立 triggerWord）"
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

            # 相邻切页与相邻拍型防重
            if idx > 0:
                tr = b.get("transition") or b.get("carry")
                if tr not in VALID_TRANSITIONS:
                    errors.append(f"[{bid}] 缺少有效自然切页 transition（允许：{sorted(VALID_TRANSITIONS)}）")
                else:
                    if prev_tr is not None and tr == prev_tr:
                        errors.append(f"[{bid}] 与上一拍连续重复使用了同一种切页 '{tr}'，必须轮换物理切入方式")
                    tr_counter[tr] += 1
                    prev_tr = tr

                if prev_kind is not None and kind == prev_kind:
                    if kind != "custom":
                        errors.append(f"[{bid}] 与上一拍连续重复使用同一内置拍型 '{kind}'，请轮换构图骨架（如改用 crop-callout / left-anchor / before-after / spotlight-list）")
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
                errors.append(f"[{bid}] skin '{b.get('skin')}' 无效，仅支持 7 套现役皮肤 {sorted(VALID_SKINS)}")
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
            if tr_name != "zoom-through" and cnt > max_per_tr:
                errors.append(f"切页 '{tr_name}' 使用了 {cnt} 次（超过当前片长防套路红线 {max_per_tr} 次）")

        # 单一内置拍型全片防套娃上限
        if len(beats) >= 6:
            max_per_kind = max(2, math.ceil(len(beats) / 4))
            for k_name, k_cnt in kind_counter.items():
                if k_name != "custom" and k_cnt > max_per_kind:
                    errors.append(
                        f"内置拍型 '{k_name}' 全片出现了 {k_cnt} 次（超过 {len(beats)} 拍视频防套娃上限 {max_per_kind} 次），请穿插其他拍型"
                    )

        # 反小胶囊/小标签重复泛滥检查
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
        if len(badge_beats) > 1:
            errors.append(f"全片有 {len(badge_beats)} 镜重复出现圆角小胶囊标签（{', '.join(badge_beats)}），最多只允许 1 镜克制使用")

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
        media_beat_hits: dict[str, list[str]] = {}
        prev_beat_media: set[str] = set()
        prev_media_bid = ""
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
            if curr_beat_media:
                beats_with_media += 1
                overlap_imgs = sorted(Path(x).name for x in (prev_beat_media & curr_beat_media))
                if idx > 0 and overlap_imgs:
                    errors.append(
                        f"[{prev_media_bid} -> {bid}] 相邻两拍连续撞用同一素材 {overlap_imgs}，请更换画面或合并进同一拍推进"
                    )
                for mk in curr_beat_media:
                    media_beat_hits.setdefault(mk, []).append(bid)
            prev_beat_media = curr_beat_media
            prev_media_bid = bid

        for mk, hit_bids in media_beat_hits.items():
            if len(hit_bids) > 2:
                warnings.append(
                    f"素材 '{Path(mk).name}' 全片出现了 {len(hit_bids)} 次（{', '.join(hit_bids)}），建议单图最多复用 2 次（首尾呼应），其余换用未使用的实机图或裁切图"
                )

        unique_total = len(unique_bitmap_media) + len(unique_svg_media)
        total_dur = float(data.get("duration") or (beats[-1].get("end", 0) if beats else 0))
        if not args.is_sample and not args.allow_text_heavy and total_dur >= 30.0:
            if unique_total < args.min_media:
                errors.append(
                    f"全片仅引用了 {unique_total} 张去重后的真实本地素材（低于要求 {args.min_media} 张），"
                    "请先从官网/文档/真机补齐高清素材后再渲染；若确为纯观点/纯数据拆解片，请显式加 --allow-text-heavy 放行"
                )
            elif unique_total >= 4 and beats:
                media_ratio = beats_with_media / len(beats)
                if media_ratio < 0.35:
                    warnings.append(
                        f"全片含真图镜头占比偏低（{beats_with_media}/{len(beats)} = {media_ratio:.0%} < 35%，已有 {unique_total} 张可用素材），"
                        "易退化成纯文字卡片串烧，建议增加 crop-callout / spotlight-focus / hero-stage 真图展示"
                    )

    # 跨片开头与皮肤防撞校验（可选 --recent-dir）
    recent_scanned_count: int | None = None
    if args.recent_dir and beats:
        cur_resolved = plan_path.resolve()
        cur_dir_resolved = plan_path.parent.resolve()
        cur_b0_kind = beats[0].get("kind") or "seal"
        cur_skin = str(data.get("skin") or "").strip()
        cur_tr3 = tuple(b.get("transition") or "none" for b in beats[:3])
        recent_plans: list[tuple[float, Path]] = []
        for rd in args.recent_dir:
            rdp = Path(rd).expanduser()
            if not rdp.exists():
                continue
            for p in rdp.rglob("plan*.json"):
                if p.name.startswith(".") or p.resolve() == cur_resolved or p.parent.resolve() == cur_dir_resolved:
                    continue
                try:
                    recent_plans.append((p.stat().st_mtime, p))
                except OSError:
                    continue
        recent_plans.sort(key=lambda x: x[0], reverse=True)
        seen_b0_same: list[str] = []
        seen_tr3_same: list[str] = []
        seen_skin_same: list[str] = []
        seen_projects: set[str] = set()
        recent_loaded = 0
        for _, rp in recent_plans:
            label = rp.parent.name if rp.parent.name != "video" else rp.parent.parent.name
            if label in seen_projects:
                continue
            seen_projects.add(label)
            if len(seen_projects) > 3:
                break
            try:
                rdata = json.loads(rp.read_text(encoding="utf-8"))
                rbeats = rdata.get("beats") or []
                if not rbeats:
                    continue
                recent_loaded += 1
                rb0 = rbeats[0].get("kind") or "seal"
                rtr3 = tuple(b.get("transition") or "none" for b in rbeats[:3])
                rskin = str(rdata.get("skin") or "").strip()
                if cur_b0_kind != "custom" and rb0 == cur_b0_kind:
                    seen_b0_same.append(label)
                if len(cur_tr3) >= 3 and rtr3 == cur_tr3:
                    seen_tr3_same.append(label)
                if cur_skin and rskin == cur_skin and len(seen_projects) <= 2:
                    seen_skin_same.append(label)
            except (OSError, ValueError):
                continue
        recent_scanned_count = recent_loaded
        if cur_skin == "bright-blue" and seen_skin_same:
            errors.append(
                f"跨片皮肤连撞蓝色：最近成片 {seen_skin_same} 已使用 'bright-blue'，禁止继续无脑选默认蓝，请更换其他皮肤或搭配多色苹果渐变"
            )
        elif len(seen_skin_same) >= 2:
            warnings.append(f"跨片皮肤趋同：本片皮肤 '{cur_skin}' 与最近 2 条成片 {seen_skin_same} 相同，建议轮换色系")
        if cur_b0_kind == "inline-switch" and seen_b0_same:
            errors.append(
                f"跨片开头撞脸：第 1 镜再次使用 'inline-switch'，与最近成片 {seen_b0_same} 重复；请改用情景道具/真机直推/电影开场等差异化 b01"
            )
        elif len(seen_b0_same) >= 2:
            errors.append(
                f"跨片开头撞脸：第 1 镜 '{cur_b0_kind}' 与最近 {len(seen_b0_same)} 条成片 {seen_b0_same} 连续撞型，请更换开头拍型"
            )
        elif seen_b0_same:
            warnings.append(f"跨片开头提示：第 1 镜 '{cur_b0_kind}' 与近期成片 {seen_b0_same} 相同，建议换开场构图")
        if len(seen_tr3_same) >= 2:
            warnings.append(f"跨片转场趋同：前 3 镜转场 {list(cur_tr3)} 与近期 {seen_tr3_same} 完全一致，建议打散第 2/3 镜切页")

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
    recent_str = f"｜跨片已扫 {recent_scanned_count} 份" if recent_scanned_count is not None else ""
    print(
        f"✅ 静态质检通过｜扫描 {len(beats)} 拍｜独立拍型 {distinct_kinds} 种｜"
        f"去重素材 {len(unique_bitmap_media) + len(unique_svg_media)} 张（位图 {len(unique_bitmap_media)} / SVG {len(unique_svg_media)}）｜"
        f"小人：{av_str}｜{mode_str}｜{sfx_receipt_str}{recent_str}｜0 静检违规"
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
