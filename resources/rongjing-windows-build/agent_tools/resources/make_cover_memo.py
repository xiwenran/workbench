#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
苹果备忘录风小红书封面生成器（整篇自动分页版，2026-09-10 v2）
用法：python3 make_cover_memo.py cfg.json 输出目录/

设计目标：模拟同一条 iOS 备忘录被完整往下滚动截图的观感——
第 1 页（封面页）= 顶部「‹ 备忘录」导航栏 + 黑色特粗标题 + 灰色日期行 + 正文开头；
第 2/3... 页（续页）= 只有顶部同一条金黄导航栏，正文从导航栏下方直接继续排，
无大标题、无日期行——观感是"同一条备忘录往下滚了一屏"，不是另一张独立卡片。

v2 相对 v1（两张独立卡）的改动：
1. cfg 的 paragraphs 字段放整篇文案（不再按卡分文件），引擎自动分页，
   需要几页出几页，不由人工预先切好塞进两个 cfg。
2. 分页断点只落在"段落边界"或"段落内部的整行边界"，绝不切开一个 token；
   并执行简单孤行规则：一个段落在本页只剩 <2 行可放时，整段（剩余部分）
   移到下一页；分割后如果下一页只会留 1 行（孤行悬在页首），也整体挪走，
   即分割点必须让两侧都 >=2 行，否则不切、整段搬去下一页。
3. 标题块高度按标题实际行数（1 或 2 行）计算，不再无条件预留两行空位
   （v1 的 bug：单行标题也占两行高度的空当）。
4. 续页不设标题，"都给你整理好了"这类续页专属标题随之作废。

排版参数（body_size / line_mult / para_gap）在多页模式下是固定值，不再像
v1 那样为单页填充率做网格搜索——多页文案本来就会自然分布在几页里，最后
一页比前面页数稀疏是正常结果，不允许为了"填满"而编造内容。

段落内标记：==词== 渲染成黄色高亮（可跨行断开），**词** 渲染成 W6 加粗
（可选，本轮实际 cfg 未用到）。{颜色名:词} 或 {#RRGGBB:词} 把文字本身的
颜色改成指定色（不是底色），颜色名见 COLOR_NAME_MAP；{} 内部不支持再嵌套
其他标记。避头点规则、token 化规则与 v1 一致。

字体：/System/Library/Fonts/Hiragino Sans GB.ttc
    index=2 -> Hiragino Sans GB W6（粗体，用于标题/加粗词/导航）
    index=0 -> Hiragino Sans GB W3（常规，用于正文/日期）
"""

import json
import os
import re
import sys
from pathlib import Path

from PIL import Image, ImageDraw, ImageFont

FONT_PATH = "/System/Library/Fonts/Hiragino Sans GB.ttc"
FONT_INDEX_BOLD = 2   # Hiragino Sans GB W6
FONT_INDEX_REGULAR = 0  # Hiragino Sans GB W3

CANVAS_W = 1242
CANVAS_H = 1656

MARGIN_L = 72
MARGIN_R = 72
CONTENT_W = CANVAS_W - MARGIN_L - MARGIN_R
BOTTOM_MARGIN = 60

# 续页正文起始高度：只有导航栏、没有标题日期行，直接从导航栏下方留白后开始。
CONT_BODY_TOP = 156

# ---------- 颜色 ----------
COLOR_BG = (255, 255, 255)       # #FFFFFF 纯白，不加噪点/暖调
COLOR_GOLD = (201, 162, 39)      # #C9A227 备忘录金黄（导航栏）
COLOR_TITLE = (17, 17, 17)       # 标题近黑特粗
COLOR_BODY = (34, 34, 36)        # 正文黑
COLOR_DATE = (142, 142, 147)     # #8E8E93 系统灰
COLOR_HIGHLIGHT = (255, 233, 168)  # #FFE9A8 荧光黄
COLOR_CHECKBOX_STROKE = (60, 60, 60)

# 段内 {颜色名:词} 标记的颜色名映射表，要增补颜色名直接在这里加一行即可。
COLOR_NAME_MAP = {
    "红": (0xC0, 0x39, 0x2B),
    "蓝": (0x1F, 0x6F, 0xB2),
    "绿": (0x2E, 0x7D, 0x46),
    "灰": (0x8E, 0x8E, 0x93),
}

AVOID_LEADING = set("，。？！、）」』")
AVOID_TRAILING = set("「『（《")  # 开引号、开括号不落行尾
HANGING_TOLERANCE = 70

# 多页模式下正文密度用固定值，不做网格搜索（见文件头说明）。
# 2026-09-10：用户反馈正文字号再调小，下限放宽到 54px（原 58px）。
BODY_SIZE_RANGE = (54, 62)
LINE_MULT_RANGE = (1.50, 1.60)
DEFAULT_BODY_SIZE = 62
DEFAULT_LINE_MULT = 1.56
DEFAULT_PARA_GAP = 48


def resolve_fonts(fonts=None, *, platform=None):
    """选择常规/粗体字体；显式路径的 TTC 索引默认 0，不套用 Mac 索引。"""
    if fonts is None:
        platform = platform or sys.platform
        if platform == "darwin":
            fonts = {"regular": {"path": FONT_PATH, "index": FONT_INDEX_REGULAR},
                     "bold": {"path": FONT_PATH, "index": FONT_INDEX_BOLD}}
        elif platform == "win32":
            root = Path(os.environ.get("WINDIR", "C:/Windows")) / "Fonts"
            fonts = {"regular": {"path": str(root / "msyh.ttc"), "index": 0},
                     "bold": {"path": str(root / "msyhbd.ttc"), "index": 0}}
        else:
            raise ValueError("当前系统请显式提供 fonts.regular 和 fonts.bold 的 path、index")
    result = {}
    for role in ("regular", "bold"):
        spec = fonts.get(role)
        if not isinstance(spec, dict) or not spec.get("path"):
            raise ValueError(f"fonts.{role} 缺少字体 path")
        path = Path(spec["path"]).expanduser()
        if not path.is_file():
            raise FileNotFoundError(f"{role} 字体不存在：{path}；请提供合法字体的 path 和 TTC index")
        index = int(spec.get("index", 0))
        if index < 0:
            raise ValueError(f"fonts.{role}.index 必须为非负整数")
        try:
            ImageFont.truetype(str(path), 20, index=index)
        except OSError as exc:
            raise ValueError(f"字体无法加载：{path}（index={index}）") from exc
        result[role] = {"path": str(path), "index": index}
    return result


def load_font(index, size, fonts=None):
    spec = (fonts or resolve_fonts())["bold" if index == FONT_INDEX_BOLD else "regular"]
    return ImageFont.truetype(spec["path"], size, index=spec["index"])


def text_width(draw, text, font):
    return draw.textlength(text, font=font)


def assert_fits(draw, text, font, max_width, context):
    w = text_width(draw, text, font)
    if w > max_width:
        raise ValueError(
            f"文字溢出边距：{context!r} 实测宽度 {w:.1f}px > 可用宽度 {max_width}px，"
            f"文本={text!r}"
        )
    return w


def draw_checkbox(draw, x, y_center, size, stroke_color, fill_color=(255, 255, 255)):
    half = size / 2
    top = y_center - half
    left = x
    right = x + size
    bottom = y_center + half
    radius = size * 0.16
    stroke_w = max(3, int(size * 0.09))
    draw.rounded_rectangle(
        [left, top, right, bottom],
        radius=radius,
        outline=stroke_color,
        width=stroke_w,
        fill=fill_color,
    )
    p1 = (left + size * 0.22, y_center + size * 0.02)
    p2 = (left + size * 0.42, bottom - size * 0.20)
    p3 = (right - size * 0.18, top + size * 0.22)
    check_w = max(4, int(size * 0.11))
    draw.line([p1, p2], fill=stroke_color, width=check_w, joint="curve")
    draw.line([p2, p3], fill=stroke_color, width=check_w, joint="curve")


def draw_back_chevron(draw, x, y_center, size, color, stroke_width):
    half_h = size / 2
    tip_x = x
    top = (x + size * 0.62, y_center - half_h)
    bottom = (x + size * 0.62, y_center + half_h)
    draw.line([top, (tip_x, y_center)], fill=color, width=stroke_width, joint="curve")
    draw.line([(tip_x, y_center), bottom], fill=color, width=stroke_width, joint="curve")


def draw_dot_menu(draw, right_x, y_center, dot_r, gap, color):
    cx = right_x - dot_r
    for i in range(3):
        cx_i = cx - i * (dot_r * 2 + gap)
        draw.ellipse(
            [cx_i - dot_r, y_center - dot_r, cx_i + dot_r, y_center + dot_r],
            fill=color,
        )


def draw_nav_bar(draw, font_nav):
    """两种页都要画的顶部导航栏：「‹ 备忘录」+ 右上角「···」。"""
    nav_y_center = 76
    chevron_size = 34
    draw_back_chevron(draw, MARGIN_L, nav_y_center, chevron_size, COLOR_GOLD, stroke_width=6)
    nav_text = "备忘录"
    draw.text((MARGIN_L + chevron_size * 0.62 + 20, nav_y_center - 30), nav_text, font=font_nav, fill=COLOR_GOLD)
    draw_dot_menu(draw, CANVAS_W - MARGIN_R, nav_y_center, dot_r=6, gap=10, color=COLOR_GOLD)
    return nav_y_center


def ink_bbox(font, text):
    if not text:
        return (0, 0, 0, 0)
    ascent, descent = font.getmetrics()
    pad_x, pad_y = 60, 60
    w = int(font.getlength(text)) + pad_x * 2 + 20
    h = ascent + descent + pad_y * 2
    scratch = Image.new("L", (max(w, 1), max(h, 1)), 0)
    d = ImageDraw.Draw(scratch)
    d.text((pad_x, pad_y), text, font=font, fill=255)
    bbox = scratch.getbbox()
    if bbox is None:
        return (0, 0, 0, 0)
    l, t, r, b = bbox
    return (l - pad_x, t - pad_y, r - pad_x, b - pad_y)


def measure_left_bearing(font, text):
    return ink_bbox(font, text)[0]


# ---------------------------------------------------------------------------
# 段内标记解析 + 分词 + 按行宽换行
# ---------------------------------------------------------------------------

def resolve_color_mark(color_key, original_text):
    """把 {颜色名:...} 或 {#RRGGBB:...} 里冒号前的 key 解析成 (r,g,b)。
    颜色名不认识、色值格式非法时抛出带原文片段的明确异常。"""
    key = color_key.strip()
    if key.startswith("#"):
        hex_str = key[1:]
        if len(hex_str) != 6 or any(c not in "0123456789abcdefABCDEF" for c in hex_str):
            raise ValueError(f"颜色标记色值格式非法：{key!r}，原文：{original_text!r}")
        return (int(hex_str[0:2], 16), int(hex_str[2:4], 16), int(hex_str[4:6], 16))
    if key not in COLOR_NAME_MAP:
        raise ValueError(
            f"颜色标记不认识的颜色名：{key!r}（可用：{list(COLOR_NAME_MAP)}），原文：{original_text!r}"
        )
    return COLOR_NAME_MAP[key]


def parse_markup(text):
    segments = []
    i, n = 0, len(text)
    buf = []

    def flush():
        if buf:
            segments.append(("".join(buf), "plain"))
            buf.clear()

    while i < n:
        if text[i : i + 2] == "==":
            flush()
            j = text.find("==", i + 2)
            if j == -1:
                raise ValueError(f"高亮标记 == 未闭合：{text!r}")
            segments.append((text[i + 2 : j], "highlight"))
            i = j + 2
            continue
        if text[i : i + 2] == "**":
            flush()
            j = text.find("**", i + 2)
            if j == -1:
                raise ValueError(f"加粗标记 ** 未闭合：{text!r}")
            segments.append((text[i + 2 : j], "bold"))
            i = j + 2
            continue
        if text[i] == "{":
            flush()
            j = text.find("}", i + 1)
            if j == -1:
                raise ValueError(f"颜色标记 {{颜色:文字}} 未闭合：{text!r}")
            inner = text[i + 1 : j]
            if ":" not in inner:
                raise ValueError(f"颜色标记缺少 ':' 分隔颜色名与文字：{text!r}")
            color_key, content = inner.split(":", 1)
            color_value = resolve_color_mark(color_key, text)
            segments.append((content, ("color", color_value)))
            i = j + 1
            continue
        buf.append(text[i])
        i += 1
    flush()
    return segments


def tokenize_segments(segments):
    tokens = []
    for text, style in segments:
        i, n = 0, len(text)
        while i < n:
            c = text[i]
            if c.isascii() and c.isalnum():
                j = i
                while j < n and text[j].isascii() and text[j].isalnum():
                    j += 1
                tokens.append((text[i:j], style))
                i = j
            else:
                tokens.append((c, style))
                i += 1
    return tokens


def wrap_tokens(draw, tokens, avail_width, font_regular, font_bold):
    lines = []
    cur, cur_w = [], 0.0
    for tok, style in tokens:
        font = font_bold if style == "bold" else font_regular
        tw = text_width(draw, tok, font)
        if cur and cur_w + tw > avail_width:
            # 避尾点：行尾若是开引号／开括号，带到新行，和它引的字待在一起
            carry = []
            while len(cur) > 1 and cur[-1][0] in AVOID_TRAILING:
                carry.insert(0, cur.pop())
            lines.append(cur)
            cur = carry
            cur_w = sum(
                text_width(draw, t, font_bold if s == "bold" else font_regular) for t, s in carry
            )
        cur.append((tok, style))
        cur_w += tw
    if cur:
        lines.append(cur)

    changed = True
    rounds = 0
    while changed:
        changed = False
        rounds += 1
        if rounds > 20 * (len(tokens) + 1):
            raise ValueError("避头点调整未收敛：请检查正文里是否有一长串连续标点")
        for idx in range(1, len(lines)):
            if lines[idx] and lines[idx][0][0] in AVOID_LEADING:
                prev_w = sum(
                    text_width(draw, t, font_bold if s == "bold" else font_regular)
                    for t, s in lines[idx - 1]
                )
                lead = lines[idx][0]
                lead_w = text_width(draw, lead[0], font_bold if lead[1] == "bold" else font_regular)
                if prev_w + lead_w <= avail_width + HANGING_TOLERANCE or len(lines[idx - 1]) <= 1:
                    # 挂得下：行首标点悬挂到上一行行尾
                    lines[idx - 1].append(lines[idx].pop(0))
                    if not lines[idx]:
                        lines.pop(idx)
                else:
                    # 连续标点挂不下：从上一行行尾往下拉，直到拉下来的是正文字（不是避头标点），
                    # 本行以正文字开头，就不会再被挂回去（否则标点会在两行间来回弹，死循环）
                    while len(lines[idx - 1]) > 1:
                        pulled = lines[idx - 1].pop()
                        lines[idx].insert(0, pulled)
                        if pulled[0] not in AVOID_LEADING:
                            break
                changed = True
                break
    return lines


def line_pixel_width(draw, line_tokens, font_regular, font_bold):
    w = 0.0
    for tok, style in line_tokens:
        font = font_bold if style == "bold" else font_regular
        w += text_width(draw, tok, font)
    return w


def draw_line_tokens(draw, x, y, line_tokens, font_regular, font_bold, text_color, highlight_color):
    if line_tokens:
        first_tok, first_style = line_tokens[0]
        first_font = font_bold if first_style == "bold" else font_regular
        bearing = measure_left_bearing(first_font, first_tok)
        x = x - bearing

    positions = []
    cur_x = x
    for tok, style in line_tokens:
        font = font_bold if style == "bold" else font_regular
        positions.append((tok, style, cur_x, font))
        cur_x += text_width(draw, tok, font)

    i = 0
    while i < len(positions):
        tok, style, xpos, font = positions[i]
        if style == "highlight":
            j = i
            run_text = ""
            run_x0 = xpos
            run_font = font
            while j < len(positions) and positions[j][1] == "highlight":
                run_text += positions[j][0]
                j += 1
            kdx0, kdy0, kdx1, kdy1 = ink_bbox(run_font, run_text)
            pad_x, pad_v = 6, 8
            draw.rectangle(
                [run_x0 + kdx0 - pad_x, y + kdy0 - pad_v, run_x0 + kdx1 + pad_x, y + kdy1 + pad_v],
                fill=highlight_color,
            )
            i = j
        else:
            i += 1

    for tok, style, xpos, font in positions:
        fill = style[1] if isinstance(style, tuple) and style[0] == "color" else text_color
        draw.text((xpos, y), tok, font=font, fill=fill)


_COLOR_MARK_RE = re.compile(r"\{[^{}:]+:([^{}]*)\}")


def strip_markup(text):
    text = _COLOR_MARK_RE.sub(lambda m: m.group(1), text)
    return text.replace("==", "").replace("**", "")


def count_visible_chars(paragraphs):
    total = 0
    for block in paragraphs:
        if block["type"] == "paragraph":
            total += len(strip_markup(block["text"]))
        elif block["type"] == "checklist":
            for item in block["items"]:
                total += len(strip_markup(item))
        else:
            raise ValueError(f"未知的正文块类型：{block['type']!r}")
    return total


# ---------------------------------------------------------------------------
# 换行布局：把 paragraphs 换行成逐行 token，不涉及分页
# ---------------------------------------------------------------------------

def build_layout(draw, paragraphs, body_size, line_mult, para_gap, checkbox_gap=22, fonts=None):
    font_regular = load_font(FONT_INDEX_REGULAR, body_size, fonts)
    font_bold = load_font(FONT_INDEX_BOLD, body_size, fonts)
    line_height = int(round(body_size * line_mult))
    checkbox_size = int(round(body_size * 0.72))
    item_gap = int(round(body_size * 0.28))

    blocks_layout = []
    for block in paragraphs:
        if block["type"] == "paragraph":
            segs = parse_markup(block["text"])
            tokens = tokenize_segments(segs)
            lines = wrap_tokens(draw, tokens, CONTENT_W, font_regular, font_bold)
            blocks_layout.append({"type": "paragraph", "lines": lines})
        elif block["type"] == "checklist":
            item_indent = checkbox_size + checkbox_gap
            avail = CONTENT_W - item_indent
            items_lines = []
            for item_text in block["items"]:
                segs = parse_markup(item_text)
                tokens = tokenize_segments(segs)
                item_lines = wrap_tokens(draw, tokens, avail, font_regular, font_bold)
                items_lines.append(item_lines)
            blocks_layout.append(
                {
                    "type": "checklist",
                    "items_lines": items_lines,
                    "checkbox_size": checkbox_size,
                    "item_indent": item_indent,
                }
            )
        else:
            raise ValueError(f"未知的正文块类型：{block['type']!r}")

    return blocks_layout, font_regular, font_bold, line_height, item_gap


def build_flow_groups(blocks_layout, para_gap, item_gap):
    """把 blocks_layout 拉平成一串"逻辑组"，每组是一个段落的全部行，或
    清单里一个 item 的全部行。分页只在组之间、或组内部的整行边界上切开。
    每组记录 gap_before（组与组之间要空的像素），以及来源段落序号
    （1-based，供回执写"第几段/第几段续"）。"""
    groups = []
    for bi, block in enumerate(blocks_layout, start=1):
        if block["type"] == "paragraph":
            groups.append(
                {
                    "kind": "paragraph",
                    "lines": block["lines"],
                    "gap_before": para_gap,
                    "para_index": bi,
                }
            )
        else:
            for ii, item_lines in enumerate(block["items_lines"]):
                groups.append(
                    {
                        "kind": "checklist_item",
                        "lines": item_lines,
                        "gap_before": para_gap if ii == 0 else item_gap,
                        "para_index": bi,
                        "item_index": ii,
                        "checkbox_size": block["checkbox_size"],
                        "item_indent": block["item_indent"],
                    }
                )
    return groups


def paginate(groups, line_height, page0_capacity, cont_capacity):
    """按简单孤行规则把 groups 分配到若干页。
    返回 pages: [[chunk, ...], ...]，chunk = {
        group, lines(该 chunk 在本页要画的那几行), gap(本 chunk 前的空白),
        is_first_chunk(是否是该组的第一段——决定要不要画清单勾选框/记为
        "该段起始"), is_last_chunk(该组是否在本 chunk 结束——供回执标"续"),
    }
    孤行规则：一个组要被切开时，切点必须让两侧都 >=2 行；任一侧不足 2 行，
    整组（或其未放下的剩余部分）移到下一页，不切。
    """
    pages = []
    cur_page = []
    remaining = page0_capacity
    first_on_page = True

    def close_page():
        nonlocal cur_page, remaining, first_on_page
        if cur_page:
            pages.append(cur_page)
        cur_page = []
        remaining = cont_capacity
        first_on_page = True

    for group in groups:
        lines = group["lines"]
        idx = 0
        is_first_chunk = True
        while idx < len(lines):
            gap = 0 if first_on_page else group["gap_before"]
            total_left = len(lines) - idx
            needed_full = gap + total_left * line_height
            if needed_full <= remaining:
                cur_page.append(
                    {
                        "group": group,
                        "lines": lines[idx:],
                        "gap": gap,
                        "is_first_chunk": is_first_chunk,
                        "is_last_chunk": True,
                    }
                )
                remaining -= needed_full
                first_on_page = False
                idx = len(lines)
            else:
                avail = int((remaining - gap) // line_height)
                if avail < 0:
                    avail = 0
                if avail < 2:
                    avail = 0
                elif total_left - avail == 1:
                    # 切了会在下一页只留 1 行孤行，多切 1 行让两侧都 >=2 行
                    avail -= 1
                    if avail < 2:
                        avail = 0
                if avail == 0:
                    close_page()
                    is_first_chunk = True
                    continue
                cur_page.append(
                    {
                        "group": group,
                        "lines": lines[idx : idx + avail],
                        "gap": gap,
                        "is_first_chunk": is_first_chunk,
                        "is_last_chunk": False,
                    }
                )
                remaining -= gap + avail * line_height
                idx += avail
                first_on_page = False
                is_first_chunk = False
                close_page()
    close_page()
    return pages


def render_body_chunks(draw, chunks, body_top, font_regular, font_bold, line_height):
    """把一页里分到的 chunks 画到画布上，返回 (body_bottom, checks)。
    checks 收集自查用的逐行/逐段证据。"""
    y = body_top
    checks = []
    for chunk in chunks:
        y += chunk["gap"]
        group = chunk["group"]
        lines = chunk["lines"]
        if group["kind"] == "paragraph":
            for line_tokens in lines:
                lw = line_pixel_width(draw, line_tokens, font_regular, font_bold)
                if lw > CONTENT_W + HANGING_TOLERANCE:
                    raise ValueError(f"正文行超宽：{lw:.1f}px > {CONTENT_W}px（含避头点容差 {HANGING_TOLERANCE}px）")
                draw_line_tokens(draw, MARGIN_L, y, line_tokens, font_regular, font_bold, COLOR_BODY, COLOR_HIGHLIGHT)
                y += line_height
        elif group["kind"] == "checklist_item":
            item_indent = group["item_indent"]
            checkbox_size = group["checkbox_size"]
            avail = CONTENT_W - item_indent
            if chunk["is_first_chunk"]:
                first_line = lines[0]
                _, ldy0, _, ldy1 = ink_bbox(
                    font_bold if any(s == "bold" for _, s in first_line) else font_regular,
                    "".join(t for t, _ in first_line) or "占",
                )
                box_y_center = y + (ldy0 + ldy1) / 2
                draw_checkbox(draw, MARGIN_L, box_y_center, checkbox_size, COLOR_CHECKBOX_STROKE, fill_color=COLOR_BG)
            for line_tokens in lines:
                lw = line_pixel_width(draw, line_tokens, font_regular, font_bold)
                if lw > avail + HANGING_TOLERANCE:
                    raise ValueError(f"清单行超宽：{lw:.1f}px > {avail}px（含避头点容差 {HANGING_TOLERANCE}px）")
                draw_line_tokens(
                    draw, MARGIN_L + item_indent, y, line_tokens, font_regular, font_bold, COLOR_BODY, COLOR_HIGHLIGHT
                )
                y += line_height
        else:
            raise ValueError(f"未知的组类型：{group['kind']!r}")

        checks.append(
            {
                "kind": group["kind"],
                "para_index": group["para_index"],
                "is_first_chunk": chunk["is_first_chunk"],
                "is_last_chunk": chunk["is_last_chunk"],
                "line_count": len(lines),
            }
        )

    body_bottom = y - line_height if chunks else body_top
    return body_bottom, checks


def draw_header(draw, cfg, title_size, font_nav, font_title, font_date, word_count):
    """画第 1 页专属的导航栏 + 标题 + 日期行，返回 (title_lines, body_top)。
    标题块高度按实际行数算，不再无条件预留两行（修复 v1 的伸缩 bug）。"""
    nav_y_center = draw_nav_bar(draw, font_nav)

    title = cfg["title"]
    title_top = nav_y_center + 30 + 60
    # 支持显式换行：title 含 \n 时按其断行（2026-09-17 加，手控断点），绘制与日期行走统一逻辑
    if "\n" in title:
        title_lines = [t for t in title.split("\n") if t]
        for tl in title_lines:
            assert_fits(draw, tl, font_title, CONTENT_W, "标题（显式换行）")
    elif (title_w := text_width(draw, title, font_title)) <= CONTENT_W:
        title_lines = [title]
        assert_fits(draw, title, font_title, CONTENT_W, "标题")
    else:
        n = len(title)
        greedy_break = 1
        for i in range(1, n):
            if text_width(draw, title[:i], font_title) <= CONTENT_W:
                greedy_break = i
            else:
                break
        break_at = greedy_break
        good_breaks = "，。、 》」』"
        for i in range(greedy_break, max(greedy_break - 6, 0), -1):
            if i > 0 and title[i - 1] in good_breaks:
                break_at = i
                break
        line1, line2 = title[:break_at], title[break_at:]
        if text_width(draw, line2, font_title) > CONTENT_W:
            line1, line2 = title[:greedy_break], title[greedy_break:]
        # 避头点：行首若是分隔标点（逗号顿号类）直接丢弃——两行标题用换行替代标点；
        # 行首若是闭合标点（」』）之类）断点回退一位后重判。单调推进，有界不振荡。
        SEP_PUNCT = "，、：；。？！"
        CLOSE_PUNCT = "」』）"
        bp = len(line1)
        for _ in range(6):
            if bp < len(title) and title[bp] in SEP_PUNCT:
                line1, line2 = title[:bp], title[bp + 1:]
                break
            if bp > 1 and bp < len(title) and title[bp] in CLOSE_PUNCT:
                bp -= 1
                continue
            line1, line2 = title[:bp], title[bp:]
            break
        assert not (line2 and line2[0] in "，。？！、）」』：；"), "标题第二行行首出现标点"
        title_lines = [line1, line2] if line2 else [line1]
        for tl in title_lines:
            assert_fits(draw, tl, font_title, CONTENT_W, "标题（自动换行后）")

    title_line_h = int(round(title_size * 1.18))
    ty = title_top
    for tl in title_lines:
        draw.text((MARGIN_L, ty), tl, font=font_title, fill=COLOR_TITLE)
        ty += title_line_h
    # 修复点：按实际行数算高度，不再 max(len, 2)。
    title_bottom = title_top + len(title_lines) * title_line_h

    date_y = title_bottom + 34
    date_text = f"{cfg['date_time']} ｜ {word_count}字"
    assert_fits(draw, date_text, font_date, CONTENT_W, "日期行")
    draw.text((MARGIN_L, date_y), date_text, font=font_date, fill=COLOR_DATE)
    date_bbox = font_date.getbbox(date_text)
    date_bottom = date_y + (date_bbox[3] - date_bbox[1]) + 10

    body_top = date_bottom + 60
    return title_lines, body_top


def render_all(cfg, out_dir):
    fonts = resolve_fonts(cfg.get("fonts"))
    out_dir = Path(out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)

    if "paragraphs" not in cfg:
        raise ValueError("cfg 缺少 paragraphs 字段")
    paragraphs = cfg["paragraphs"]

    title_size = cfg.get("title_size", 118)
    if not (112 <= title_size <= 124):
        raise ValueError(f"title_size={title_size} 超出规定区间 112~124px")

    body_size = cfg.get("body_size", DEFAULT_BODY_SIZE)
    if not (BODY_SIZE_RANGE[0] <= body_size <= BODY_SIZE_RANGE[1]):
        raise ValueError(f"body_size={body_size} 超出规定区间 {BODY_SIZE_RANGE}")
    line_mult = cfg.get("line_mult", DEFAULT_LINE_MULT)
    if not (LINE_MULT_RANGE[0] <= line_mult <= LINE_MULT_RANGE[1]):
        raise ValueError(f"line_mult={line_mult} 超出规定区间 {LINE_MULT_RANGE}")
    para_gap = cfg.get("para_gap", DEFAULT_PARA_GAP)

    font_nav = load_font(FONT_INDEX_REGULAR, 44, fonts)
    font_title = load_font(FONT_INDEX_BOLD, title_size, fonts)
    font_date = load_font(FONT_INDEX_REGULAR, 34, fonts)

    word_count = count_visible_chars(paragraphs)

    # ---------- 第 1 页：先画头部，量出 body_top ----------
    img1 = Image.new("RGB", (CANVAS_W, CANVAS_H), COLOR_BG)
    draw1 = ImageDraw.Draw(img1)
    title_lines, body_top_page1 = draw_header(draw1, cfg, title_size, font_nav, font_title, font_date, word_count)

    # ---------- 换行布局 + 拉平成流式组 ----------
    blocks_layout, font_regular, font_bold, line_height, item_gap = build_layout(
        draw1, paragraphs, body_size, line_mult, para_gap, fonts=fonts
    )
    groups = build_flow_groups(blocks_layout, para_gap, item_gap)

    page0_capacity = (CANVAS_H - BOTTOM_MARGIN) - body_top_page1
    cont_capacity = (CANVAS_H - BOTTOM_MARGIN) - CONT_BODY_TOP
    if page0_capacity < 2 * line_height or cont_capacity < 2 * line_height:
        raise ValueError("页面可用高度不足以容纳至少 2 行正文，检查标题/字号参数")

    pages = paginate(groups, line_height, page0_capacity, cont_capacity)
    if not pages:
        raise ValueError("分页结果为空——paragraphs 是否为空？")

    # ---------- 逐页渲染 ----------
    page_reports = []
    out_paths = []
    for pi, chunks in enumerate(pages):
        if pi == 0:
            img = img1
            draw = draw1
            body_top = body_top_page1
        else:
            img = Image.new("RGB", (CANVAS_W, CANVAS_H), COLOR_BG)
            draw = ImageDraw.Draw(img)
            draw_nav_bar(draw, font_nav)
            body_top = CONT_BODY_TOP

        body_bottom, checks = render_body_chunks(draw, chunks, body_top, font_regular, font_bold, line_height)
        if body_bottom > CANVAS_H - BOTTOM_MARGIN:
            raise ValueError(f"第 {pi + 1} 页正文超出画布底部：body_bottom={body_bottom}")

        # 孤行检查：任何非"整段落全放下"的 chunk，若切开，两侧行数都必须 >=2。
        for c in chunks:
            if not c["is_last_chunk"] and len(c["lines"]) < 2:
                raise ValueError(
                    f"孤行规则被打破：第 {pi + 1} 页存在 <2 行的截断 chunk（段落{c['group']['para_index']}）"
                )
        # 续页首个 chunk 若是某段落被切开后留下的续行，也检查其行数 >=2（除非该段
        # 剩余部分本身就 <2 行且已经是整段最后一块，那属于"该段本来就短"，允许）。
        if pi > 0 and chunks:
            first = chunks[0]
            if not first["is_first_chunk"] and len(first["lines"]) < 2 and not first["is_last_chunk"]:
                raise ValueError(f"孤行规则被打破：第 {pi + 1} 页页首出现 <2 行的悬空续行")

        if pi == 0:
            name = "1-备忘录卡.png"
        elif pi == 1:
            name = "2-备忘录卡.png"
        else:
            name = f"2{chr(ord('a') + (pi - 1))}-备忘录卡.png"
        out_path = out_dir / name
        img.save(out_path)
        out_paths.append(out_path)

        fill_ratio = body_bottom / CANVAS_H
        page_reports.append(
            {
                "file": name,
                "body_top": body_top,
                "body_bottom": body_bottom,
                "fill_ratio": round(fill_ratio, 4),
                "bg_rgb": img.getpixel((5, 5)),
                "chunks": checks,
            }
        )

    return {
        "body_size": body_size,
        "line_mult": line_mult,
        "para_gap": para_gap,
        "line_height": line_height,
        "word_count": word_count,
        "title_lines": title_lines,
        "page_count": len(pages),
        "out_paths": [str(p) for p in out_paths],
        "pages": page_reports,
    }


def main():
    if len(sys.argv) != 3:
        print("用法：python3 make_cover_memo.py cfg.json 输出目录/")
        sys.exit(1)
    cfg_path = Path(sys.argv[1])
    out_dir = sys.argv[2]
    cfg = json.loads(cfg_path.read_text(encoding="utf-8"))
    info = render_all(cfg, out_dir)
    print(json.dumps(info, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
