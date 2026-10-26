# -*- coding: utf-8 -*-
"""用固定底图和逐字可控的句式制作 1080×1440 教师笔记封面。"""
from pathlib import Path
import hashlib
import os
import re
import sys

from PIL import Image, ImageDraw, ImageFont

W, H = 1080, 1440
KIT = Path(__file__).resolve().parent
FONT = str(Path.home() / "Library/Fonts/msyhbd.ttc")
EMOJI_FONT = "/System/Library/Fonts/Apple Color Emoji.ttc"
PINK, INK, PURPLE = (250, 226, 239), (13, 11, 15), (236, 90, 239)
OPENERS = ["突然发现", "我发现", "无意间翻到", "终于等到"]
ACTIONS = ["这样讲", "这样上", "这样教", "这么带"]


def pick_name(raw):
    """保留旧调用的标题清理；学科和教学方式从不由标题推断。"""
    raw = (raw or "").strip()
    m = re.search(r"《([^》]+)》", raw)
    if m:
        return f"《{m.group(1)}》"
    s = re.sub(r"(课件|配套资料)$", "", raw)
    s = re.sub(r"^(人教|北师大|统编|部编|苏教|沪教)", "", s)
    s = re.sub(r"^(小学|初中|高中)", "", s)
    s = re.sub(r"^[一二三四五六七八九]+[上下]", "", s)
    s = re.sub(r"^(数学|语文|英语|道法|科学)", "", s)
    s = re.sub(r"^[-·、\s]+", "", s)
    return s.strip() or raw


def _font(size):
    path = os.environ.get("TEACHER_LEAD_FONT")
    if not path:
        path = str(Path(os.environ.get("WINDIR", "C:/Windows")) / "Fonts/msyhbd.ttc") if sys.platform == "win32" else FONT
    return _load_font(path, size, "TEACHER_LEAD_FONT_INDEX")


def _load_font(path, size, index_env):
    path = Path(path).expanduser()
    if not path.is_file():
        raise FileNotFoundError(f"字体不存在：{path}；请显式设置合法字体路径及 {index_env}")
    index = int(os.environ.get(index_env, "0"))
    if index < 0:
        raise ValueError(f"{index_env} 必须为非负整数")
    try:
        return ImageFont.truetype(str(path), size, index=index)
    except OSError as exc:
        raise ValueError(f"字体无法加载：{path}（index={index}）") from exc


def _lines(text, font, max_width, max_lines=2):
    d = ImageDraw.Draw(Image.new("RGB", (1, 1)))
    lines = []
    current = ""
    for char in text:
        candidate = current + char
        if current and d.textlength(candidate, font=font) > max_width:
            lines.append(current)
            current = char
        else:
            current = candidate
    if current:
        lines.append(current)
    return lines if len(lines) <= max_lines else None


def _fit(text, max_width, max_lines, start, minimum):
    for size in range(start, minimum - 1, -2):
        font = _font(size)
        lines = _lines(text, font, max_width, max_lines)
        if lines and all(ImageDraw.Draw(Image.new("RGB", (1, 1))).textlength(line, font=font) <= max_width for line in lines):
            return font, lines
    raise ValueError(f"文案过长，无法在封面内完整排下：{text}")


def _emoji(im, x, y, size):
    """使用系统彩色 emoji 字体的内置 160px 字形，再缩至目标大小。"""
    path = os.environ.get("TEACHER_EMOJI_FONT")
    if not path:
        path = str(Path(os.environ.get("WINDIR", "C:/Windows")) / "Fonts/seguiemj.ttf") if sys.platform == "win32" else EMOJI_FONT
    f = _load_font(path, 160, "TEACHER_EMOJI_FONT_INDEX")
    layer = Image.new("RGBA", (210, 210), (0, 0, 0, 0))
    ImageDraw.Draw(layer).text((10, -5), "😭", font=f, embedded_color=True)
    box = layer.getbbox()
    if not box:
        raise RuntimeError("系统彩色 emoji 未渲染")
    glyph = layer.crop(box)
    glyph.thumbnail((size, size), Image.Resampling.LANCZOS)
    im.paste(glyph, (round(x), round(y)), glyph)


def _plain_text(d, text, x, y, font, fill, center=False, stroke=0):
    width = d.textlength(text, font=font)
    if center:
        x = (W - width) / 2
    if x < 0 or x + width > W:
        raise ValueError(f"文字超出画面：{text}")
    d.text((round(x), round(y)), text, font=font, fill=fill,
           stroke_width=stroke, stroke_fill=(25, 24, 30) if stroke else None)
    return width


def _copy(name, copy_style, subject, method, key):
    title = name if name.startswith("《") and name.endswith("》") else f"《{name}》"
    if copy_style == "day":
        if not (subject or "").strip():
            raise ValueError("day 句式必须显式提供 subject（学科）")
        second = f"我用{method.strip()}讲了" if (method or "").strip() else "我讲了"
        return [f"那天{subject.strip()}课", second, title, "学生直呼讲晚了"]
    if copy_style == "open":
        if not (method or "").strip():
            raise ValueError("open 句式必须显式提供 method（教学方式）")
        return [f"当我用{method.strip()}", "的方式打开", title, "学生直呼讲晚了"]
    if copy_style == "clear":
        digest = hashlib.md5((key or name).encode("utf-8")).digest()
        return [OPENERS[digest[0] % len(OPENERS)], title,
                ACTIONS[digest[1] % len(ACTIONS)], "思路好清晰啊"]
    raise ValueError(f"未知 copy_style：{copy_style}")


def _pink_decoration(im):
    for name, position in (("pink-note-logo.png", (104, 91)),
                           ("pink-note-close-quote.png", (930, 1226))):
        art = Image.open(KIT / name).convert("RGBA")
        im.paste(art, position, art)


def _pink_new(lines):
    im = Image.new("RGB", (W, H), PINK)
    d = ImageDraw.Draw(im)
    x, maxw = 120, 840
    y = 340
    previous_bottom = 0
    for text in lines[:2]:
        fitted, chunks = _fit(text, maxw, 2, 106, 72)
        for chunk in chunks:
            _plain_text(d, chunk, x, y, fitted, INK)
            previous_bottom = d.textbbox((x, y), chunk, font=fitted)[3]
            y += fitted.size + 55
    y += 22
    try:
        title_font, title_lines = _fit(lines[2], maxw, 1, 108, 72)
    except ValueError:
        title_font, title_lines = _fit(lines[2], maxw, 2, 100, 66)
    def title_bounds(start_y):
        boxes = [d.textbbox((x, start_y + i * (title_font.size + 19)), chunk,
                            font=title_font) for i, chunk in enumerate(title_lines)]
        return min(b[0] for b in boxes), min(b[1] for b in boxes), max(b[2] for b in boxes), max(b[3] for b in boxes)

    bounds = title_bounds(y)
    circle_top = bounds[1] - 55
    if circle_top < previous_bottom + 32:
        y += previous_bottom + 32 - circle_top
        bounds = title_bounds(y)
    circle = (bounds[0] - 50, bounds[1] - 55, bounds[2] + 50, bounds[3] + 35)
    if circle[0] < 30 or circle[2] > W - 30:
        raise ValueError("标题圈线超出画面")
    d.ellipse(circle, outline=PURPLE, width=12)
    for chunk in title_lines:
        _plain_text(d, chunk, x, y, title_font, INK)
        y += title_font.size + 19
    y += 55
    end_font = _font(100)
    end_w = d.textlength(lines[3], font=end_font)
    if x + end_w + 111 > W - 40:
        end_font, _ = _fit(lines[3], W - x - 140, 1, 100, 74)
        end_w = d.textlength(lines[3], font=end_font)
    end_top = d.textbbox((x, y), lines[3], font=end_font)[1]
    if end_top < circle[3] + 32:
        y += circle[3] + 32 - end_top
    if y + end_font.size > 1260:
        raise ValueError("文字过长，底部留白不足")
    _plain_text(d, lines[3], x, y, end_font, INK)
    _emoji(im, x + end_w + 16, y + 25, 90)
    _pink_decoration(im)
    return im


def _pink_clear(lines):
    im = Image.new("RGB", (W, H), PINK)
    d = ImageDraw.Draw(im)
    x, y = 129, 350
    for i, text in enumerate(lines):
        font, chunks = _fit(text, 830, 1, 104, 44)
        if i == 1:
            width = d.textlength(text, font=font)
            d.rectangle((x - 12, y - 5, x + width + 12, y + font.size + 24), fill=(247, 154, 46))
        _plain_text(d, chunks[0], x, y, font, (80, 64, 72))
        if i == 3:
            _emoji(im, x + d.textlength(text, font=font) + 12, y + 23, 85)
        y += 172
    _pink_decoration(im)
    return im


def _opossum(lines):
    p = KIT / "opossum-background.png"
    if not p.exists():
        raise FileNotFoundError(f"负鼠固定底图缺失：{p}")
    im = Image.open(p).convert("RGB").resize((W, H), Image.Resampling.LANCZOS)
    d = ImageDraw.Draw(im)
    y = round(H * .44)
    # 白字从躯干下半部开始；四行间距固定，脸和双拳保持完整。
    for i, text in enumerate(lines):
        if text.startswith("《") and text.endswith("》"):
            font, chunks = _fit(text, 930, 1, 105, 68)
        else:
            font = _font(105)
            chunks = _lines(text, font, 930, 1)
            if not chunks:
                raise ValueError(f"文案过长，无法在负鼠封面单行排下：{text}")
        width = d.textlength(chunks[0], font=font)
        if i == 3:
            x = (W - width - 12 - 70) / 2
            _plain_text(d, chunks[0], x, y, font, "white", stroke=1)
            _emoji(im, x + width + 12, y + 26, 70)
        else:
            _plain_text(d, chunks[0], 0, y, font, "white", center=True, stroke=1)
        y += 155
    return im


def make(raw_title, out, key=None, mascot=True, *, template="pink", copy_style="clear",
         subject=None, method=None, title=None):
    """生成封面；旧四个位置参数兼容。新参数均为显式输入。"""
    name = (title or pick_name(raw_title)).strip()
    if not name:
        raise ValueError("标题不能为空")
    lines = _copy(name, copy_style, subject, method, key or raw_title)
    if template == "pink":
        im = _pink_clear(lines) if copy_style == "clear" else _pink_new(lines)
    elif template == "opossum":
        im = _opossum(lines)
    else:
        raise ValueError(f"未知 template：{template}")
    out = Path(out)
    out.parent.mkdir(parents=True, exist_ok=True)
    im.save(out, quality=94)
    return str(out)
