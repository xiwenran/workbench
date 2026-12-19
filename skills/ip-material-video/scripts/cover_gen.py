#!/usr/bin/env python3
"""
3:4 独立视频封面生成器（cover_gen.py，固定 1080×1440）

硬锁定 5 条封面视觉铁律（编译级保障，绝不跑偏）：
  1. 去渐变改纯色：仅读取 assets/skins/skins.json 的 solidAccent（支持纯色强调字或 solid-tape 实心反白贴条），彻底禁用渐变字；
  2. 零底部字幕条：绝不输出底部字幕条或底部黑长条伪字幕胶囊；
  3. 脱离旧手绘小人：独立封面不加载任何手绘小人图层；
  4. 零眉标、零弯弧左边框：无 eyebrow，强调竖条采用笔直内嵌短圆角色条；
  5. 物理拆行铁律：两行主标题必须「上短下长」（第一行视觉宽 < 第二行），避免孤字，主体撑满黄金区零大块空洞。

内置 8 种高定 3:4 构图原型（分属 3 大互斥构图域，跨期强制轮换）：
  [D_POSTER 海报破格域 · 零圆角卡片盒子]
    - poster-bleed  1080×1440 全画幅真图满出血 + 光学暗雾托字 + 108-116px 巨字 + 可选硬印章
    - split-poster  上 42% 高饱和主色/黑曜色块压反白巨字 + 下 58% 真机大图向上跨分割线咬合 44px
    - typo-giant    330px 极淡巨数底纹 + 114px 超粗主标题实心反白贴条 + 右下 -2.5deg 破边斜切证据图
  [D_DEVICE 实机聚焦域]
    - phone-float   居中大号手机实机 + 悬浮卡/侧浮标 + 可选纯色角印（豁免手机硬件圆角压缩）
    - shot-stamp    满宽真机截图 + 手绘纯色圈选 + 斜拍印章 + 笔直短条焦点卡
  [D_CARD 结构卡片域]
    - compare-bento 上下旧/新对比卡 + 底部双指标 Bento 撑满
    - metric-shot   超大数字双指标 + 饱满自适应高度实机截屏卡（已根治中段留白空洞）
    - bento-grid    1 Hero + 2 小卡 Bento（支持全 dark-tech 暗场强调色）
"""
import argparse
import base64
import html
import json
import mimetypes
import sys
from pathlib import Path

from PIL import Image, ImageDraw
from playwright.sync_api import sync_playwright

SKILL_DIR = Path(__file__).resolve().parent.parent
SKINS_JSON = SKILL_DIR / "assets" / "skins" / "skins.json"
FONT_FILE = SKILL_DIR / "assets" / "fonts" / "DouyinSansBold.ttf"
CHROME_PATH = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"

COVER_DOMAINS: dict[str, str] = {
    "poster-bleed": "D_POSTER",
    "split-poster": "D_POSTER",
    "typo-giant": "D_POSTER",
    "phone-float": "D_DEVICE",
    "shot-stamp": "D_DEVICE",
    "compare-bento": "D_CARD",
    "metric-shot": "D_CARD",
    "bento-grid": "D_CARD",
}
VALID_COVER_LAYOUTS = set(COVER_DOMAINS.keys())
NO_IMAGE_LAYOUTS = {"compare-bento", "bento-grid"}


def get_cover_domain(layout: str | None) -> str:
    return COVER_DOMAINS.get(str(layout or "phone-float").strip(), "D_DEVICE")


def visual_width(text: str) -> float:
    w = 0.0
    for ch in (text or "").strip():
        if ord(ch) < 128:
            w += 0.58 if ch.isalnum() else 0.35
        else:
            w += 1.0
    return w


def file_to_data_uri(path: Path) -> str:
    mime, _ = mimetypes.guess_type(str(path))
    if not mime:
        mime = "image/png"
    b64 = base64.b64encode(path.read_bytes()).decode("ascii")
    return f"data:{mime};base64,{b64}"


def load_skins() -> dict:
    return json.loads(SKINS_JSON.read_text(encoding="utf-8"))


def scale_r(px: int, skin: dict) -> int:
    sc = float(skin.get("radiusScale", 1.0) or 1.0)
    if sc >= 0.99:
        return px
    return max(4, int(round(px * sc)))


def resolve_title_font(skin: dict) -> str:
    tf = skin.get("titleFont")
    if tf == "EditorialSerif":
        return "'Songti SC', 'STSong', 'Noto Serif CJK SC', 'PingFang SC', serif"
    if tf == "PingFang":
        return "'PingFang SC', -apple-system, sans-serif"
    return "'DouyinSans', 'PingFang SC', sans-serif"


def validate_cover_spec(
    spec: dict,
    skins_data: dict,
    *,
    allow_title_warn: bool = False,
    ledger_path: Path | None = None,
    project_id: str | None = None,
    base_dir: Path | None = None,
    allow_domain_repeat: bool = False,
) -> list[str]:
    errors: list[str] = []
    skin_id = spec.get("skin") or "warm-cream"
    if skin_id not in skins_data["skins"]:
        errors.append(f"未知皮肤 '{skin_id}'，可用：{', '.join(skins_data['recommendedSkins'])}")
    layout = str(spec.get("layout") or "phone-float").strip()
    if layout not in VALID_COVER_LAYOUTS:
        errors.append(f"未知封面 layout '{layout}'，可用：{sorted(VALID_COVER_LAYOUTS)}")
    if spec.get("eyebrow"):
        errors.append("3:4 独立封面禁止 eyebrow 眉标字段")
    if spec.get("subtitle") or spec.get("subtitleBar"):
        errors.append("3:4 独立封面严禁底部字幕条（subtitle / subtitleBar）")
    if spec.get("mascot") or spec.get("avatar"):
        errors.append("3:4 独立封面须脱离旧手绘小人，禁止传入 mascot/avatar")
    if spec.get("useGradient") is True:
        errors.append("3:4 独立封面严禁主标题渐变字（须纯色高反差强调或实心反白贴条）")

    lines = spec.get("titleLines") or str(spec.get("title") or "").split("\n")
    lines = [str(x).strip() for x in lines if str(x).strip()]
    if not lines:
        errors.append("缺少 title / titleLines 主标题")
    elif len(lines) > 2:
        errors.append(f"封面主标题最多 2 行（当前 {len(lines)} 行），请精简")
    elif len(lines) == 2 and not allow_title_warn:
        w1, w2 = visual_width(lines[0]), visual_width(lines[1])
        if w1 >= w2 + 0.3:
            errors.append(
                f"违反「上短下长」拆行铁律：第 1 行 '{lines[0]}'（宽 {w1:.1f}）>= 第 2 行 '{lines[1]}'（宽 {w2:.1f}），请调整拆分点"
            )

    if ledger_path and ledger_path.is_file() and layout in VALID_COVER_LAYOUTS:
        try:
            ldata = json.loads(ledger_path.read_text(encoding="utf-8"))
            entries = [
                e for e in (ldata.get("entries") or [])
                if isinstance(e, dict)
                and e.get("aspect", "3:4") == "3:4"
                and (not project_id or e.get("projectId") != project_id)
                and e.get("coverLayout")
            ]
            if entries:
                last = entries[-1]
                last_layout = str(last.get("coverLayout") or "")
                last_domain = str(last.get("coverDomain") or get_cover_domain(last_layout))
                cur_domain = get_cover_domain(layout)
                if last_layout == layout:
                    errors.append(
                        f"跨期封面撞版：上一期 ({last.get('projectId')}) 已使用 layout='{layout}'，本期严禁连续复用同一封面版式"
                    )
                elif not allow_domain_repeat and last_domain == cur_domain:
                    errors.append(
                        f"跨期封面构图域趋同：上一期 ({last.get('projectId')}) 属于 '{last_domain}' ({last_layout})，"
                        f"本期请切换到其他构图域（如 D_POSTER 海报域 poster-bleed/split-poster/typo-giant 或 D_DEVICE/D_CARD）"
                    )
                if base_dir is not None and layout in NO_IMAGE_LAYOUTS and last_layout in NO_IMAGE_LAYOUTS:
                    assets_dir = base_dir / "assets"
                    has_imgs = assets_dir.is_dir() and any(
                        p.suffix.lower() in (".png", ".jpg", ".jpeg", ".webp") for p in assets_dir.iterdir()
                    )
                    if has_imgs:
                        errors.append(
                            f"工程 assets/ 下已有图片素材，禁止连续两期使用无图纯字封面 '{layout}'，请改用带真机图的版式"
                        )
        except (OSError, ValueError):
            pass

    return errors


def pick_on_solid_ink(bg_hex: str) -> str:
    h = str(bg_hex or "").strip().lstrip("#")
    if len(h) != 6:
        return "#FFFFFF"
    try:
        rgb = [int(h[i : i + 2], 16) / 255.0 for i in (0, 2, 4)]
    except ValueError:
        return "#FFFFFF"
    lin = [c / 12.92 if c <= 0.03928 else ((c + 0.055) / 1.055) ** 2.4 for c in rgb]
    lum = 0.2126 * lin[0] + 0.7152 * lin[1] + 0.0722 * lin[2]
    cr_white = (1.0 + 0.05) / (lum + 0.05)
    cr_dark = (lum + 0.05) / (0.004 + 0.05)
    return "#FFFFFF" if cr_white >= cr_dark else "#0B0D11"


def render_solid_title(
    lines: list[str],
    highlight: str | list[str] | None,
    solid_hex: str,
    *,
    use_tape: bool = False,
    tape_shadow_hex: str = "#141413",
    invert_on_accent: bool = False,
) -> str:
    keys: list[str] = []
    if isinstance(highlight, list):
        keys = [str(k) for k in highlight if k]
    elif highlight:
        keys = [str(highlight)]

    tape_ink = pick_on_solid_ink(solid_hex)
    out = []
    for ln in lines:
        escaped = html.escape(ln)
        for k in keys:
            ek = html.escape(k)
            if ek and ek in escaped:
                if invert_on_accent:
                    rep = (
                        f'<span style="display:inline-block; background:#FFFFFF; color:{solid_hex}; '
                        f'padding:0.02em 0.20em; margin:0 0.05em; border-radius:6px; '
                        f'box-shadow:5px 5px 0px rgba(0,0,0,0.32); line-height:1.12;">{ek}</span>'
                    )
                elif use_tape:
                    rep = (
                        f'<span style="display:inline-block; background:{solid_hex}; color:{tape_ink}; '
                        f'padding:0.02em 0.20em; margin:0 0.05em; border-radius:5px; '
                        f'box-shadow:5px 5px 0px {tape_shadow_hex}; line-height:1.12;">{ek}</span>'
                    )
                else:
                    rep = f'<span style="color:{solid_hex};">{ek}</span>'
                escaped = escaped.replace(ek, rep)
        out.append(f"<div>{escaped}</div>")
    return "".join(out)


def resolve_img(ref: str | None, base_dir: Path) -> str:
    if not ref:
        return ""
    if ref.startswith("data:"):
        return ref
    p = Path(ref).expanduser()
    if not p.is_absolute():
        p = (base_dir / p).resolve()
    if not p.exists():
        raise FileNotFoundError(f"封面素材不存在：{p}")
    return file_to_data_uri(p)


def build_cover_card_html(spec: dict, skin: dict, base_dir: Path) -> str:
    layout = str(spec.get("layout") or "phone-float").strip()
    lines = spec.get("titleLines") or str(spec.get("title") or "").split("\n")
    lines = [str(x).strip() for x in lines if str(x).strip()]
    solid = skin["solidAccent"]
    on_solid = pick_on_solid_ink(solid)
    ink = skin["ink"]
    ink_sub = skin["inkSub"]
    ink_mute = skin["inkMute"]
    surface = skin["surface"]
    surface_soft = skin["surfaceSoft"]
    shadow = skin["shadow"]
    card_border = skin.get("cardBorder") or "none"
    is_mono = skin["id"] == "mono-minimal"
    is_dark_tech = skin.get("mode") == "dark" or skin.get("archetype") == "dark-tech"
    use_tape = bool(spec.get("solidTape")) or (skin.get("highlightStyle") == "solid-tape" and not is_mono)
    title_font = resolve_title_font(skin)
    align = spec.get("align") or ("center" if layout == "phone-float" else "left")

    bg_style = f"background-color:{skin['ground']};"
    if skin.get("groundPattern") and skin["groundPattern"] != "none":
        bg_style += f" background-image:{skin['groundPattern']}; background-size:{skin.get('groundPatternSize', '22px 22px')};"

    sub_text = html.escape(spec.get("subline") or "")

    # ==================== D_POSTER 海报破格域（3 种零盒子版式） ====================
    if layout == "poster-bleed":
        img_uri = resolve_img(spec.get("image"), base_dir)
        stamp = spec.get("stamp")
        kicker_stat = spec.get("stat") or ((spec.get("stats") or [None])[0])
        title_html = render_solid_title(
            lines,
            spec.get("highlight"),
            "#FBBF24" if solid in ("#1D1D1F", "#141824", "#0F4C81") else solid,
            use_tape=use_tape,
            tape_shadow_hex="rgba(0,0,0,0.82)",
        )
        stamp_html = f"""
          <div style="position:absolute; top:72px; right:68px; background:{solid}; color:{on_solid};
                      font-family:{title_font}; font-size:38px; padding:14px 34px; border-radius:{scale_r(18, skin)}px;
                      transform:rotate(5deg); box-shadow:0 18px 40px rgba(0,0,0,0.55); z-index:9;">
            {html.escape(str(stamp))}
          </div>""" if stamp else ""
        stat_html = ""
        if isinstance(kicker_stat, dict) and kicker_stat.get("value"):
            stat_html = f"""
            <div style="display:inline-flex; align-items:baseline; gap:18px; margin-bottom:26px;">
              <span style="font-family:{title_font}; font-size:112px; font-weight:800; color:#FFFFFF; line-height:0.95; letter-spacing:-3px; text-shadow:0 6px 24px rgba(0,0,0,0.75);">{html.escape(str(kicker_stat.get('value', '')))}</span>
              <span style="font-size:30px; color:rgba(248,250,252,0.86); font-weight:600;">{html.escape(str(kicker_stat.get('label', '')))}</span>
            </div>"""
        return f"""
        <div class="cover-frame" style="width:1080px; height:1440px; position:relative; overflow:hidden; background:#090B10; color:#FFFFFF;">
          <img src="{img_uri}" style="position:absolute; inset:0; width:1080px; height:1440px; object-fit:cover; object-position:top center; display:block;" />
          <div style="position:absolute; inset:0; background:linear-gradient(180deg, rgba(9,11,16,0.22) 0%, rgba(9,11,16,0.08) 34%, rgba(9,11,16,0.84) 68%, rgba(9,11,16,0.98) 100%);"></div>
          {stamp_html}
          <div style="position:absolute; left:74px; right:74px; bottom:86px; z-index:8; display:flex; flex-direction:column;">
            {stat_html}
            <div style="font-family:{title_font}; font-weight:800; font-size:108px; line-height:1.18; letter-spacing:-2px; text-shadow:0 6px 28px rgba(0,0,0,0.75);">
              {title_html}
            </div>
            {f'<div style="margin-top:28px; display:flex; align-items:center; gap:16px;"><span style="width:8px; height:34px; border-radius:99px; background:{solid};"></span><span style="font-size:34px; color:rgba(248,250,252,0.90); font-weight:500;">{sub_text}</span></div>' if sub_text else ''}
          </div>
        </div>"""

    if layout == "split-poster":
        img_uri = resolve_img(spec.get("image"), base_dir)
        top_bg = "#0B0D11" if is_dark_tech else solid
        on_top = pick_on_solid_ink(top_bg)
        title_html = render_solid_title(
            lines,
            spec.get("highlight"),
            solid if is_dark_tech else top_bg,
            use_tape=is_dark_tech and use_tape,
            invert_on_accent=not is_dark_tech,
        )
        stamp = spec.get("stamp")
        stamp_html = f"""
          <div style="position:absolute; top:-26px; right:36px; background:{'#FFFFFF' if not is_dark_tech else solid};
                      color:{top_bg if not is_dark_tech else on_solid}; border:{'2px solid #141413' if use_tape else 'none'};
                      font-family:{title_font}; font-size:34px; padding:12px 30px; border-radius:{scale_r(16, skin)}px;
                      transform:rotate(4deg); box-shadow:0 16px 34px rgba(0,0,0,0.28); z-index:10;">
            {html.escape(str(stamp))}
          </div>""" if stamp else ""
        top_sub_col = "rgba(255,255,255,0.88)" if on_top == "#FFFFFF" else "rgba(11,13,17,0.84)"
        return f"""
        <div class="cover-frame" style="width:1080px; height:1440px; position:relative; overflow:hidden; {bg_style} display:flex; flex-direction:column;">
          <div style="background:{top_bg}; color:{on_top}; padding:88px 74px 96px; position:relative; z-index:2;">
            <div style="font-family:{title_font}; font-weight:800; font-size:104px; line-height:1.20; letter-spacing:-2px;">
              {title_html}
            </div>
            {f'<div style="margin-top:26px; font-size:33px; color:{top_sub_col}; font-weight:500;">{sub_text}</div>' if sub_text else ''}
          </div>
          <div style="flex:1; padding:0 58px 64px; margin-top:-46px; position:relative; z-index:5; display:flex; flex-direction:column;">
            <div style="position:relative; flex:1; background:{surface}; border-radius:{scale_r(28, skin)}px; padding:14px;
                        box-shadow:{shadow if use_tape else '0 34px 80px rgba(0,0,0,0.26)'}; border:{card_border}; display:flex;">
              <img src="{img_uri}" style="width:100%; height:100%; object-fit:cover; object-position:top; border-radius:{scale_r(18, skin)}px; display:block;" />
              {stamp_html}
            </div>
          </div>
        </div>"""

    if layout == "typo-giant":
        img_uri = resolve_img(spec.get("image"), base_dir) if spec.get("image") else ""
        stats = (spec.get("stats") or spec.get("metrics") or [])[:2]
        wm = str(spec.get("watermark") or (stats[0].get("value") if stats and isinstance(stats[0], dict) else "01"))
        title_html = render_solid_title(
            lines,
            None if is_mono else spec.get("highlight"),
            solid,
            use_tape=True,
            tape_shadow_hex=ink if not is_dark_tech else "rgba(0,0,0,0.85)",
        )
        visual_tail = ""
        if img_uri:
            visual_tail = f"""
            <div style="margin-top:38px; flex:1; position:relative; display:flex; align-items:stretch;">
              <div style="width:104%; margin-left:-10px; background:{surface}; border:{card_border if card_border != 'none' else f'2px solid {ink}'};
                          border-radius:{scale_r(22, skin)}px; padding:12px; transform:rotate(-1.8deg);
                          box-shadow:{shadow if use_tape else '8px 8px 0px rgba(20,20,19,0.9)'}; overflow:hidden; display:flex;">
                <img src="{img_uri}" style="width:100%; height:100%; object-fit:cover; object-position:top; display:block; border-radius:{scale_r(14, skin)}px;" />
              </div>
            </div>"""
        elif stats:
            rows = "".join(
                f"""<div style="padding:32px 0; border-top:2.5px solid {ink}; display:flex; justify-content:space-between; align-items:baseline;">
                      <span style="font-size:32px; font-weight:600; color:{ink_sub};">{html.escape(str(st.get('label', '')))}</span>
                      <span style="font-family:{title_font}; font-size:112px; font-weight:800; color:{solid if idx == 0 else ink}; line-height:1; letter-spacing:-3px;">{html.escape(str(st.get('value', '')))}</span>
                    </div>"""
                for idx, st in enumerate(stats)
            )
            visual_tail = f'<div style="margin-top:auto; display:flex; flex-direction:column;">{rows}</div>'
        return f"""
        <div class="cover-frame" style="width:1080px; height:1440px; position:relative; overflow:hidden; {bg_style}
             color:{ink}; padding:88px 74px 72px; display:flex; flex-direction:column;">
          <div style="position:absolute; right:-18px; top:34px; font-family:{title_font}; font-size:330px; font-weight:800;
                      color:{ink}; opacity:{'0.07' if not is_dark_tech else '0.09'}; line-height:0.85; letter-spacing:-12px; pointer-events:none; user-select:none;">
            {html.escape(wm)}
          </div>
          <div style="position:relative; z-index:4; font-family:{title_font}; font-weight:800; font-size:112px; line-height:1.22; letter-spacing:-2px;">
            {title_html}
          </div>
          {f'<div style="position:relative; z-index:4; margin-top:30px; font-size:35px; font-weight:500; color:{ink_sub}; line-height:1.45;">{sub_text}</div>' if sub_text else ''}
          {visual_tail}
        </div>"""

    # ==================== D_DEVICE & D_CARD 常规/实机域（5 种，已接入 radiusScale 与空洞修复） ====================
    title_html = render_solid_title(
        lines,
        None if is_mono else spec.get("highlight"),
        solid,
        use_tape=use_tape,
        tape_shadow_hex=ink if not is_dark_tech else "rgba(0,0,0,0.85)",
    )
    r34 = scale_r(34, skin)
    r36 = scale_r(36, skin)
    r38 = scale_r(38, skin)
    r40 = scale_r(40, skin)
    r44 = scale_r(44, skin)
    r26 = scale_r(26, skin)
    r28 = scale_r(28, skin)
    r20 = scale_r(20, skin)

    body_html = ""
    if layout == "phone-float":
        # 手机硬件外框 (62px) 与内屏 (48px) 显式豁免 radiusScale 压缩，防变方砖穿帮
        img_uri = resolve_img(spec.get("image"), base_dir)
        fc = spec.get("floatCard") or {}
        stamp = spec.get("stamp")
        fc_side = fc.get("side") or "right"
        phone_shift = "-96px" if (fc and fc_side == "right") else ("0px" if not fc else "48px")
        fc_pos = "right: 16px; top: 180px;" if fc_side == "right" else "left: 8px; bottom: 86px;"
        fc_html = ""
        if fc:
            fc_html = f"""
            <div style="position:absolute; {fc_pos} width:340px; background:{surface}; border-radius:{r36}px; padding:34px 32px;
                        box-shadow:{shadow}; border:{card_border}; text-align:left; z-index:6;">
              <div style="font-family:{title_font}; font-size:52px; color:{solid}; line-height:1.12;">{html.escape(str(fc.get('title', '')))}</div>
              <div style="margin-top:16px; font-size:26px; color:{ink_sub}; line-height:1.58;">{html.escape(str(fc.get('desc', ''))).replace(chr(10), '<br/>')}</div>
            </div>"""
        stamp_html = ""
        if stamp:
            stamp_html = f"""
            <div style="position:absolute; top:16px; right:26px; background:{solid}; color:{on_solid};
                        font-family:{title_font}; font-size:36px; padding:14px 32px; border-radius:{r20}px;
                        transform:rotate(6deg); box-shadow:0 18px 36px {skin['accentGlow']}; z-index:8;">
              {html.escape(str(stamp))}
            </div>"""
        body_html = f"""
        <div style="margin-top:52px; flex:1; width:100%; position:relative; display:flex; align-items:center; justify-content:center;">
          <div style="width:468px; border-radius:62px; background:{'#0B0F17' if is_dark_tech else ink}; padding:16px;
                      box-shadow:0 44px 96px {skin['accentSoft']}, 0 16px 36px rgba(15,23,42,0.12);
                      transform:translateX({phone_shift});">
            <img src="{img_uri}" style="width:100%; display:block; border-radius:48px;" />
          </div>
          {fc_html}
          {stamp_html}
        </div>"""

    elif layout == "shot-stamp":
        img_uri = resolve_img(spec.get("image"), base_dir)
        stamp = spec.get("stamp") or ""
        focus = spec.get("focusCard") or {}
        circle = spec.get("circle")
        circle_svg = ""
        if isinstance(circle, dict):
            cx, cy = float(circle.get("x", 36)) * 6, float(circle.get("y", 65)) * 3.2
            rx, ry = float(circle.get("w", 38)) * 3, float(circle.get("h", 14)) * 1.6
            circle_svg = f"""
            <svg viewBox="0 0 600 320" style="position:absolute; inset:18px; width:calc(100% - 36px); height:calc(100% - 36px); pointer-events:none;">
              <ellipse cx="{cx:.1f}" cy="{cy:.1f}" rx="{rx:.1f}" ry="{ry:.1f}" fill="none" stroke="{solid}" stroke-width="6.5" transform="rotate(-2 {cx:.1f} {cy:.1f})" />
            </svg>"""
        stamp_html = f"""
          <div style="position:absolute; top:-26px; right:26px; background:{solid}; color:{on_solid};
                      font-family:{title_font}; font-size:36px; padding:14px 34px; border-radius:{r20}px;
                      transform:rotate(5deg); box-shadow:0 18px 38px {skin['accentGlow']};">
            {html.escape(stamp)}
          </div>""" if stamp else ""
        focus_html = f"""
        <div style="margin-top:34px; background:{surface}; border-radius:{r34}px; padding:30px 36px;
                    box-shadow:{shadow}; border:{card_border}; display:flex; align-items:center; gap:24px;">
          <span style="display:inline-block; width:8px; height:64px; border-radius:99px; background:{solid}; flex-shrink:0;"></span>
          <div>
            <div style="font-family:{title_font}; font-size:48px; color:{solid}; line-height:1.12;">{html.escape(str(focus.get('title', '')))}</div>
            <div style="margin-top:8px; font-size:27px; color:{ink_sub}; line-height:1.5;">{html.escape(str(focus.get('desc', '')))}</div>
          </div>
        </div>""" if focus else ""
        body_html = f"""
        <div style="margin-top:46px; flex:1; display:flex; flex-direction:column; justify-content:center;">
          <div style="position:relative; border-radius:{r40}px; background:{surface}; padding:18px;
                      box-shadow:{shadow}; border:{card_border};">
            <img src="{img_uri}" style="width:100%; display:block; border-radius:{r26}px;" />
            {stamp_html}
            {circle_svg}
          </div>
          {focus_html}
        </div>"""

    elif layout == "compare-bento":
        old_c = spec.get("before") or {}
        new_c = spec.get("after") or {}
        stats = (spec.get("stats") or [])[:2]
        border_soft = f"border:{card_border};" if card_border != "none" else ""
        stats_html = ""
        if stats:
            cells = []
            for idx, st in enumerate(stats):
                v_color = solid if idx == 0 else ink
                cells.append(f"""
                <div style="background:{surface}; border-radius:{r36}px; padding:34px 36px; box-shadow:{shadow};
                            border:{card_border}; display:flex; flex-direction:column; justify-content:center;">
                  <div style="font-family:{title_font}; font-size:84px; color:{v_color}; line-height:1.02; letter-spacing:-2px;">{html.escape(str(st.get('value', '')))}</div>
                  <div style="margin-top:12px; font-size:26px; color:{ink_sub};">{html.escape(str(st.get('label', '')))}</div>
                </div>""")
            stats_html = f'<div style="display:grid; grid-template-columns:1fr 1fr; gap:24px; flex:1;">{"".join(cells)}</div>'
        body_html = f"""
        <div style="margin-top:44px; flex:1; display:flex; flex-direction:column; gap:26px;">
          <div style="border-radius:{r34}px; padding:28px 36px; background:{surface_soft}; color:{ink_mute}; {border_soft}">
            <div style="font-size:24px; font-weight:600; margin-bottom:10px;">× {html.escape(str(old_c.get('label', '旧做法')))}</div>
            <div style="font-size:30px; line-height:1.58; text-decoration:line-through;">{html.escape(str(old_c.get('text', '')))}</div>
          </div>
          <div style="border-radius:{r38}px; padding:38px 42px; background:{surface}; box-shadow:{shadow}; border:{card_border};">
            <div style="display:flex; align-items:center; gap:14px; font-size:26px; font-weight:700; color:{solid}; margin-bottom:14px;">
              <span style="display:inline-block; width:7px; height:30px; border-radius:99px; background:{solid};"></span>
              <span>✓ {html.escape(str(new_c.get('label', '新做法')))}</span>
            </div>
            <div style="font-size:37px; line-height:1.58; color:{ink}; font-weight:600;">{html.escape(str(new_c.get('text', '')))}</div>
          </div>
          {stats_html}
        </div>"""

    elif layout == "metric-shot":
        metrics = (spec.get("metrics") or [])[:2]
        img_uri = resolve_img(spec.get("image"), base_dir)
        m_html = []
        for idx, m in enumerate(metrics):
            m_align = "right" if idx == 1 else "left"
            m_color = solid if idx == 0 else ink
            m_html.append(f"""
            <div style="text-align:{m_align};">
              <div style="font-family:{title_font}; font-size:112px; color:{m_color}; line-height:0.98; letter-spacing:-3px;">{html.escape(str(m.get('value', '')))}</div>
              <div style="margin-top:12px; font-size:27px; color:{ink_sub};">{html.escape(str(m.get('label', '')))}</div>
            </div>""")
        # 修复现役 space-between + 440px 固定高度导致的中段 ~360px 刺眼纯白大空洞：截图区自适应 flex:1 撑满！
        body_html = f"""
        <div style="margin-top:44px; flex:1; border-radius:{r44}px; background:{surface}; padding:42px 42px 36px;
                    box-shadow:{shadow}; border:{card_border}; display:flex; flex-direction:column; gap:36px;">
          <div style="display:flex; justify-content:space-between; align-items:baseline;">{"".join(m_html)}</div>
          <div style="flex:1; min-height:580px; border-radius:{r28}px; overflow:hidden; border:1px solid {skin['accentSoft']}; display:flex; background:#0F172A;">
            <img src="{img_uri}" style="width:100%; height:100%; object-fit:cover; object-position:top left; display:block;" />
          </div>
        </div>"""

    else:  # bento-grid
        hero = spec.get("hero") or {}
        cards = (spec.get("cards") or [])[:2]
        bars = hero.get("bars") or []
        bars_html = ""
        if bars:
            b_items = []
            mx = max(bars) or 1
            for bi, bv in enumerate(bars):
                pct = max(18, int(round(bv / mx * 100)))
                hi = bi >= len(bars) - 3
                bg_c = solid if hi else skin["accentSoft"]
                b_items.append(f'<div style="flex:1; height:{pct}%; border-radius:7px; background:{bg_c};"></div>')
            bars_html = f'<div style="display:flex; align-items:flex-end; gap:10px; height:112px; margin-top:20px;">{"".join(b_items)}</div>'
        hero_right = f"""
          <div style="text-align:right;">
            <div style="font-size:24px; color:{ink_sub};">{html.escape(str(hero.get('rightLabel', '')))}</div>
            <div style="font-family:{title_font}; font-size:56px; color:{ink}; margin-top:8px;">{html.escape(str(hero.get('rightValue', '')))}</div>
          </div>""" if hero.get("rightValue") else ""
        c_html = []
        for idx, c in enumerate(cards):
            v_col = solid if (is_dark_tech and idx == 1) else ink
            c_html.append(f"""
            <div style="background:{surface}; border-radius:{r38}px; padding:36px 40px; box-shadow:{shadow};
                        border:{card_border}; display:flex; flex-direction:column; justify-content:space-between;">
              <div style="font-size:25px; color:{ink_sub};">{html.escape(str(c.get('label', '')))}</div>
              <div style="font-family:{title_font}; font-size:84px; color:{v_col}; line-height:1.02; letter-spacing:-2px;">{html.escape(str(c.get('value', '')))}</div>
              <div style="font-size:24px; color:{ink_mute}; font-weight:300;">{html.escape(str(c.get('desc', '')))}</div>
            </div>""")
        body_html = f"""
        <div style="margin-top:46px; flex:1; display:grid; grid-template-columns:1fr 1fr; grid-template-rows:1.3fr 1fr; gap:26px;">
          <div style="grid-column:span 2; background:{surface}; border-radius:{r44}px; padding:42px 46px;
                      box-shadow:{shadow}; border:{card_border}; display:flex; flex-direction:column; justify-content:space-between;">
            <div style="display:flex; justify-content:space-between; align-items:flex-start;">
              <div>
                <div style="font-size:26px; color:{ink_sub};">{html.escape(str(hero.get('label', '')))}</div>
                <div style="font-family:{title_font}; font-size:108px; color:{solid if is_dark_tech else ink}; line-height:1.0; letter-spacing:-2.5px; margin-top:14px;">{html.escape(str(hero.get('value', '')))}</div>
              </div>
              {hero_right}
            </div>
            {bars_html or f'<div style="font-size:26px; color:{ink_mute}; font-weight:300; line-height:1.55;">{html.escape(str(hero.get("desc", "")))}</div>'}
          </div>
          {"".join(c_html)}
        </div>"""

    return f"""
    <div class="cover-frame" style="width:1080px; height:1440px; position:relative; overflow:hidden; {bg_style}
         color:{ink}; padding:88px 74px 72px; display:flex; flex-direction:column;">
      <div style="font-family:{title_font}; font-weight:700; font-size:90px; line-height:1.24; letter-spacing:-1px; text-align:{align};">
        {title_html}
      </div>
      {f'<div style="margin-top:42px; font-size:34px; font-weight:400; line-height:1.5; color:{ink_sub}; text-align:{align};">{sub_text}</div>' if sub_text else ''}
      {body_html}
    </div>"""


def save_side_by_side_compare(ref_path: Path, cover_path: Path, out_path: Path) -> None:
    ref_im = Image.open(ref_path).convert("RGB")
    cov_im = Image.open(cover_path).convert("RGB")
    target_h = 1440
    ref_w = max(200, int(round(ref_im.width * target_h / max(1, ref_im.height))))
    cov_w = max(200, int(round(cov_im.width * target_h / max(1, cov_im.height))))
    ref_rs = ref_im.resize((ref_w, target_h), Image.Resampling.LANCZOS)
    cov_rs = cov_im.resize((cov_w, target_h), Image.Resampling.LANCZOS)
    pad = 28
    head = 46
    board = Image.new("RGB", (ref_w + cov_w + pad * 3, target_h + head + pad * 2), (14, 17, 24))
    dr = ImageDraw.Draw(board)
    dr.text((pad, 14), f"REFERENCE ANCHOR: {ref_path.name}", fill=(148, 163, 184))
    dr.text((pad * 2 + ref_w, 14), f"GENERATED COVER: {cover_path.name}", fill=(52, 211, 153))
    board.paste(ref_rs, (pad, pad + head))
    board.paste(cov_rs, (pad * 2 + ref_w, pad + head))
    out_path.parent.mkdir(parents=True, exist_ok=True)
    board.save(out_path, optimize=True)


def render_cover(
    spec: dict,
    out_path: Path,
    base_dir: Path,
    *,
    allow_title_warn: bool = False,
    ledger_path: Path | None = None,
    project_id: str | None = None,
    allow_domain_repeat: bool = False,
) -> None:
    skins_data = load_skins()
    errors = validate_cover_spec(
        spec,
        skins_data,
        allow_title_warn=allow_title_warn,
        ledger_path=ledger_path,
        project_id=project_id,
        base_dir=base_dir,
        allow_domain_repeat=allow_domain_repeat,
    )
    if errors:
        raise ValueError("封面规范校验未通过：\n  - " + "\n  - ".join(errors))

    skin = skins_data["skins"][spec.get("skin") or "warm-cream"]
    font_uri = file_to_data_uri(FONT_FILE)
    card_html = build_cover_card_html(spec, skin, base_dir)
    doc = f"""<!doctype html>
<html lang="zh-CN">
<head><meta charset="utf-8" />
<style>
@font-face {{ font-family: "DouyinSans"; src: url("{font_uri}") format("truetype"); font-weight: 700; }}
* {{ box-sizing: border-box; margin: 0; padding: 0; }}
body {{ margin: 0; padding: 0; font-family: "PingFang SC", -apple-system, BlinkMacSystemFont, sans-serif; -webkit-font-smoothing: antialiased; }}
</style></head>
<body>{card_html}</body></html>"""

    out_path.parent.mkdir(parents=True, exist_ok=True)
    with sync_playwright() as p:
        try:
            browser = p.chromium.launch(executable_path=CHROME_PATH)
        except Exception:
            browser = p.chromium.launch()
        page = browser.new_page(viewport={"width": 1080, "height": 1440}, device_scale_factor=1)
        page.set_content(doc, wait_until="load")
        page.wait_for_timeout(200)
        page.locator(".cover-frame").screenshot(path=str(out_path))
        browser.close()


def main() -> int:
    ap = argparse.ArgumentParser(description="3:4 独立视频封面生成器（8 版式 × 3 构图域 · 纯色大字 · 零字幕 · 零小人 · 上短下长）")
    ap.add_argument("--spec", required=True, help="封面配置 JSON 路径")
    ap.add_argument("--out", required=True, help="输出 PNG 路径（1080×1440）")
    ap.add_argument("--allow-title-warn", action="store_true", help="放行两行宽度告警（仅特殊构图）")
    ap.add_argument("--ledger", default=None, help="可选：跨期视觉指纹账本 style-ledger.json 路径，校验跨期封面版式/构图域冷却")
    ap.add_argument("--project-id", default=None, help="可选：当前工程 ID（默认取 spec 所在目录名），用于在账本中排除自身")
    ap.add_argument("--allow-domain-repeat", action="store_true", help="放行同构图域不同版式（仍严格禁止同 layout 连撞）")
    ap.add_argument("--compare-ref", default=None, help="可选：外部标杆封面锚点图路径，输出同高并排核验图")
    ap.add_argument("--compare-out", default=None, help="可选：并排核验图输出路径（默认 <out>.compare.png）")
    args = ap.parse_args()

    spec_path = Path(args.spec).expanduser().resolve()
    out_path = Path(args.out).expanduser().resolve()
    spec = json.loads(spec_path.read_text(encoding="utf-8"))
    proj_id = args.project_id or (spec_path.parent.parent.name if spec_path.parent.name == "video" else spec_path.parent.name)
    ledger_p = Path(args.ledger).expanduser().resolve() if args.ledger else None
    try:
        render_cover(
            spec,
            out_path,
            spec_path.parent,
            allow_title_warn=args.allow_title_warn,
            ledger_path=ledger_p,
            project_id=proj_id,
            allow_domain_repeat=args.allow_domain_repeat,
        )
        if args.compare_ref:
            ref_p = Path(args.compare_ref).expanduser().resolve()
            cmp_out = Path(args.compare_out).expanduser().resolve() if args.compare_out else out_path.with_name(f"{out_path.stem}.compare.png")
            save_side_by_side_compare(ref_p, out_path, cmp_out)
            print(f"✅ 并排标杆对照图已生成：{cmp_out}")
    except Exception as exc:
        print(f"❌ 封面生成失败：{exc}", file=sys.stderr)
        return 1
    layout = str(spec.get("layout") or "phone-float").strip()
    print(f"✅ 3:4 独立封面已生成（1080×1440，{get_cover_domain(layout)}/{layout}）：{out_path}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
