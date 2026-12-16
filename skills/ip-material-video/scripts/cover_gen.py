#!/usr/bin/env python3
"""
3:4 独立视频封面生成器（cover_gen.py，固定 1080×1440）

硬锁定 5 条封面视觉铁律（编译级保障，绝不跑偏）：
  1. 去渐变改纯色：仅读取 assets/skins/skins.json 的 solidAccent，彻底禁用渐变字；
  2. 零底部字幕条：绝不输出底部字幕条或底部黑长条伪字幕胶囊；
  3. 脱离旧手绘小人：独立封面不加载任何手绘小人图层；
  4. 零眉标、零弯弧左边框：无 eyebrow，强调竖条采用笔直内嵌短圆角色条；
  5. 物理拆行铁律：两行主标题必须「上短下长」（第一行视觉宽 < 第二行），避免孤字，主体撑满黄金区零大块空洞。

内置 5 种高定 3:4 构图原型：
  - phone-float   居中大号手机实机 + 悬浮卡/侧浮标 + 可选纯色角印（宝蓝/珊瑚）
  - shot-stamp    满宽真机截图 + 手绘纯色圈选 + 斜拍印章 + 笔直短条焦点卡（朱红）
  - compare-bento 上下旧/新对比卡 + 底部双指标 Bento 撑满（暖奶油）
  - metric-shot   超大数字双指标 + 高清实机截屏卡（科技紫）
  - bento-grid    苹果极简纯黑白 / 轻赛博深板岩 Bento 1 Hero + 2 小卡（零中段空洞）

用法：
  python3 cover_gen.py --spec cover.json --out cover-3x4.png
  python3 cover_gen.py --gallery-all --out /tmp/all-7-covers.png   # 一键验收 7 套皮肤全集
"""
import argparse
import base64
import html
import json
import mimetypes
import sys
from pathlib import Path
from playwright.sync_api import sync_playwright

SKILL_DIR = Path(__file__).resolve().parent.parent
SKINS_JSON = SKILL_DIR / "assets" / "skins" / "skins.json"
FONT_FILE = SKILL_DIR / "assets" / "fonts" / "DouyinSansBold.ttf"
CHROME_PATH = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"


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


def validate_cover_spec(spec: dict, skins_data: dict, allow_title_warn: bool = False) -> list[str]:
    errors: list[str] = []
    skin_id = spec.get("skin") or "bright-blue"
    if skin_id not in skins_data["skins"]:
        errors.append(f"未知皮肤 '{skin_id}'，可用：{', '.join(skins_data['recommendedSkins'])}")
    if spec.get("eyebrow"):
        errors.append("3:4 独立封面禁止 eyebrow 眉标字段")
    if spec.get("subtitle") or spec.get("subtitleBar"):
        errors.append("3:4 独立封面严禁底部字幕条（subtitle / subtitleBar）")
    if spec.get("mascot") or spec.get("avatar"):
        errors.append("3:4 独立封面须脱离旧手绘小人，禁止传入 mascot/avatar")
    if spec.get("useGradient") is True:
        errors.append("3:4 独立封面严禁主标题渐变字（须纯色高反差强调）")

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
    return errors


def render_solid_title(lines: list[str], highlight: str | list[str] | None, solid_hex: str) -> str:
    keys = []
    if isinstance(highlight, list):
        keys = [str(k) for k in highlight if k]
    elif highlight:
        keys = [str(highlight)]

    out = []
    for ln in lines:
        escaped = html.escape(ln)
        for k in keys:
            ek = html.escape(k)
            if ek and ek in escaped:
                escaped = escaped.replace(ek, f'<span style="color:{solid_hex};">{ek}</span>')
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
    layout = spec.get("layout") or "phone-float"
    lines = spec.get("titleLines") or str(spec.get("title") or "").split("\n")
    lines = [str(x).strip() for x in lines if str(x).strip()]
    solid = skin["solidAccent"]
    ink = skin["ink"]
    ink_sub = skin["inkSub"]
    ink_mute = skin["inkMute"]
    surface = skin["surface"]
    surface_soft = skin["surfaceSoft"]
    shadow = skin["shadow"]
    card_border = skin.get("cardBorder") or "none"
    is_mono = skin["id"] == "mono-minimal"
    is_cyber = skin["id"] == "cyber-bento"
    title_font = "'PingFang SC', sans-serif" if skin.get("titleFont") == "PingFang" else "'DouyinSans', 'PingFang SC', sans-serif"
    align = spec.get("align") or ("center" if layout == "phone-float" else "left")

    bg_style = f"background-color:{skin['ground']};"
    if skin.get("groundPattern") and skin["groundPattern"] != "none":
        bg_style += f" background-image:{skin['groundPattern']}; background-size:{skin.get('groundPatternSize', '22px 22px')};"

    title_html = render_solid_title(lines, None if is_mono else spec.get("highlight"), solid)
    sub_text = html.escape(spec.get("subline") or "")

    body_html = ""
    if layout == "phone-float":
        img_uri = resolve_img(spec.get("image"), base_dir)
        fc = spec.get("floatCard") or {}
        stamp = spec.get("stamp")
        fc_side = fc.get("side") or "right"
        phone_shift = "-96px" if (fc and fc_side == "right") else ("0px" if not fc else "48px")
        fc_pos = "right: 16px; top: 180px;" if fc_side == "right" else "left: 8px; bottom: 86px;"
        fc_html = ""
        if fc:
            fc_html = f"""
            <div style="position:absolute; {fc_pos} width:340px; background:{surface}; border-radius:36px; padding:34px 32px;
                        box-shadow:0 30px 68px rgba(15,23,42,0.10); border:{card_border}; text-align:left; z-index:6;">
              <div style="font-family:{title_font}; font-size:52px; color:{solid}; line-height:1.12;">{html.escape(str(fc.get('title', '')))}</div>
              <div style="margin-top:16px; font-size:26px; color:{ink_sub}; line-height:1.58;">{html.escape(str(fc.get('desc', ''))).replace(chr(10), '<br/>')}</div>
            </div>"""
        stamp_html = ""
        if stamp:
            stamp_html = f"""
            <div style="position:absolute; top:16px; right:26px; background:{solid}; color:#FFFFFF;
                        font-family:{title_font}; font-size:36px; padding:14px 32px; border-radius:20px;
                        transform:rotate(6deg); box-shadow:0 18px 36px {skin['accentGlow']}; z-index:8;">
              {html.escape(str(stamp))}
            </div>"""
        body_html = f"""
        <div style="margin-top:52px; flex:1; width:100%; position:relative; display:flex; align-items:center; justify-content:center;">
          <div style="width:468px; border-radius:62px; background:{ink}; padding:16px;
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
          <div style="position:absolute; top:-26px; right:26px; background:{solid}; color:#FFFFFF;
                      font-family:{title_font}; font-size:36px; padding:14px 34px; border-radius:20px;
                      transform:rotate(5deg); box-shadow:0 18px 38px {skin['accentGlow']};">
            {html.escape(stamp)}
          </div>""" if stamp else ""
        focus_html = f"""
        <div style="margin-top:34px; background:{surface}; border-radius:34px; padding:30px 36px;
                    box-shadow:{shadow}; border:{card_border}; display:flex; align-items:center; gap:24px;">
          <span style="display:inline-block; width:8px; height:64px; border-radius:99px; background:{solid}; flex-shrink:0;"></span>
          <div>
            <div style="font-family:{title_font}; font-size:48px; color:{solid}; line-height:1.12;">{html.escape(str(focus.get('title', '')))}</div>
            <div style="margin-top:8px; font-size:27px; color:{ink_sub}; line-height:1.5;">{html.escape(str(focus.get('desc', '')))}</div>
          </div>
        </div>""" if focus else ""
        body_html = f"""
        <div style="margin-top:46px; flex:1; display:flex; flex-direction:column; justify-content:center;">
          <div style="position:relative; border-radius:40px; background:{surface}; padding:18px;
                      box-shadow:{shadow}; border:{card_border};">
            <img src="{img_uri}" style="width:100%; display:block; border-radius:26px;" />
            {stamp_html}
            {circle_svg}
          </div>
          {focus_html}
        </div>"""

    elif layout == "compare-bento":
        old_c = spec.get("before") or {}
        new_c = spec.get("after") or {}
        stats = (spec.get("stats") or [])[:2]
        stats_html = ""
        if stats:
            cells = []
            for idx, st in enumerate(stats):
                v_color = solid if idx == 0 else ink
                cells.append(f"""
                <div style="background:{surface}; border-radius:36px; padding:34px 36px; box-shadow:{shadow};
                            border:{card_border}; display:flex; flex-direction:column; justify-content:center;">
                  <div style="font-family:{title_font}; font-size:74px; color:{v_color}; line-height:1.05;">{html.escape(str(st.get('value', '')))}</div>
                  <div style="margin-top:12px; font-size:26px; color:{ink_sub};">{html.escape(str(st.get('label', '')))}</div>
                </div>""")
            stats_html = f'<div style="display:grid; grid-template-columns:1fr 1fr; gap:24px; flex:1;">{"".join(cells)}</div>'
        body_html = f"""
        <div style="margin-top:44px; flex:1; display:flex; flex-direction:column; gap:26px;">
          <div style="border-radius:36px; padding:32px 38px; background:{surface_soft}; color:{ink_mute};">
            <div style="font-size:25px; font-weight:600; margin-bottom:12px;">× {html.escape(str(old_c.get('label', '旧做法')))}</div>
            <div style="font-size:32px; line-height:1.6; text-decoration:line-through;">{html.escape(str(old_c.get('text', '')))}</div>
          </div>
          <div style="border-radius:38px; padding:36px 40px; background:{surface}; box-shadow:{shadow}; border:{card_border};">
            <div style="display:flex; align-items:center; gap:14px; font-size:26px; font-weight:700; color:{solid}; margin-bottom:14px;">
              <span style="display:inline-block; width:7px; height:30px; border-radius:99px; background:{solid};"></span>
              <span>✓ {html.escape(str(new_c.get('label', '新做法')))}</span>
            </div>
            <div style="font-size:36px; line-height:1.6; color:{ink}; font-weight:500;">{html.escape(str(new_c.get('text', '')))}</div>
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
              <div style="font-family:{title_font}; font-size:104px; color:{m_color}; line-height:1;">{html.escape(str(m.get('value', '')))}</div>
              <div style="margin-top:12px; font-size:27px; color:{ink_sub};">{html.escape(str(m.get('label', '')))}</div>
            </div>""")
        body_html = f"""
        <div style="margin-top:46px; flex:1; border-radius:44px; background:{surface}; padding:44px 44px 36px;
                    box-shadow:{shadow}; border:{card_border}; display:flex; flex-direction:column; justify-content:space-between;">
          <div style="display:flex; justify-content:space-between; align-items:baseline;">{"".join(m_html)}</div>
          <div style="border-radius:28px; overflow:hidden; border:1px solid {skin['accentSoft']};">
            <img src="{img_uri}" style="width:100%; height:440px; object-fit:cover; display:block;" />
          </div>
        </div>"""

    else:  # bento-grid (mono-minimal & cyber-bento & 通用 Bento)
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
            v_col = solid if (is_cyber and idx == 1) else ink
            c_html.append(f"""
            <div style="background:{surface}; border-radius:38px; padding:36px 40px; box-shadow:{shadow};
                        border:{card_border}; display:flex; flex-direction:column; justify-content:space-between;">
              <div style="font-size:25px; color:{ink_sub};">{html.escape(str(c.get('label', '')))}</div>
              <div style="font-family:{title_font}; font-size:80px; color:{v_col}; line-height:1.05; letter-spacing:-2px;">{html.escape(str(c.get('value', '')))}</div>
              <div style="font-size:24px; color:{ink_mute}; font-weight:300;">{html.escape(str(c.get('desc', '')))}</div>
            </div>""")
        body_html = f"""
        <div style="margin-top:46px; flex:1; display:grid; grid-template-columns:1fr 1fr; grid-template-rows:1.3fr 1fr; gap:26px;">
          <div style="grid-column:span 2; background:{surface}; border-radius:44px; padding:42px 46px;
                      box-shadow:{shadow}; border:{card_border}; display:flex; flex-direction:column; justify-content:space-between;">
            <div style="display:flex; justify-content:space-between; align-items:flex-start;">
              <div>
                <div style="font-size:26px; color:{ink_sub};">{html.escape(str(hero.get('label', '')))}</div>
                <div style="font-family:{title_font}; font-size:102px; color:{solid if is_cyber else ink}; line-height:1.02; letter-spacing:-2px; margin-top:14px;">{html.escape(str(hero.get('value', '')))}</div>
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
      <div style="font-family:{title_font}; font-weight:700; font-size:88px; line-height:1.24; letter-spacing:-1px; text-align:{align};">
        {title_html}
      </div>
      {f'<div style="margin-top:52px; font-size:34px; font-weight:300; line-height:1.5; color:{ink_sub}; text-align:{align};">{sub_text}</div>' if sub_text else ''}
      {body_html}
    </div>"""


def render_cover(spec: dict, out_path: Path, base_dir: Path, allow_title_warn: bool = False) -> None:
    skins_data = load_skins()
    errors = validate_cover_spec(spec, skins_data, allow_title_warn=allow_title_warn)
    if errors:
        raise ValueError("封面规范校验未通过：\n  - " + "\n  - ".join(errors))

    skin = skins_data["skins"][spec.get("skin") or "bright-blue"]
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
    ap = argparse.ArgumentParser(description="3:4 独立视频封面生成器（纯色大字 · 零字幕 · 零小人 · 上短下长）")
    ap.add_argument("--spec", required=True, help="封面配置 JSON 路径")
    ap.add_argument("--out", required=True, help="输出 PNG 路径（1080×1440）")
    ap.add_argument("--allow-title-warn", action="store_true", help="放行两行宽度告警（仅特殊构图）")
    args = ap.parse_args()

    spec_path = Path(args.spec).expanduser().resolve()
    out_path = Path(args.out).expanduser().resolve()
    spec = json.loads(spec_path.read_text(encoding="utf-8"))
    try:
        render_cover(spec, out_path, spec_path.parent, allow_title_warn=args.allow_title_warn)
    except Exception as exc:
        print(f"❌ 封面生成失败：{exc}", file=sys.stderr)
        return 1
    print(f"✅ 3:4 独立封面已生成（1080×1440，纯色无字幕）：{out_path}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
