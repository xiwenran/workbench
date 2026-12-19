#!/usr/bin/env python3
"""
唯一真相源派生脚本：由 assets/skins/skins.json 自动生成 scripts/skins.js，
内置 WCAG 三级对比度硬门禁（ink >= 10.0 / inkSub >= 5.5 / inkMute >= 4.2），
并支持 --check 对账防止 JSON 与运行时 JS 漂移。
"""
import argparse
import json
import os
import sys
from pathlib import Path

SKILL_DIR = Path(__file__).resolve().parent.parent
SRC_JSON = SKILL_DIR / "assets" / "skins" / "skins.json"
OUT_JS = SKILL_DIR / "scripts" / "skins.js"

VALID_ARCHETYPES = {"bento-soft", "dark-tech", "editorial-sharp"}
VALID_HIGHLIGHT_STYLES = {"gradient", "solid-tape", "neon-glow"}


def _rel_luminance(hex_color: str) -> float:
    c = (hex_color or "").strip()
    if not c.startswith("#") or len(c) != 7:
        raise ValueError(f"非标准 #RRGGBB 色值: {hex_color!r}")
    rgb = [int(c[i : i + 2], 16) / 255.0 for i in (1, 3, 5)]
    lin = [v / 12.92 if v <= 0.03928 else ((v + 0.055) / 1.055) ** 2.4 for v in rgb]
    return 0.2126 * lin[0] + 0.7152 * lin[1] + 0.0722 * lin[2]


def contrast_ratio(c1: str, c2: str) -> float:
    l1, l2 = _rel_luminance(c1), _rel_luminance(c2)
    return (max(l1, l2) + 0.05) / (min(l1, l2) + 0.05)


def validate_skins_schema_and_wcag(data: dict) -> list[str]:
    errors: list[str] = []
    skins = data.get("skins") or {}
    if not skins:
        return ["skins.json 缺少 skins 定义"]
    for sid, s in skins.items():
        arch = s.get("archetype")
        if arch not in VALID_ARCHETYPES:
            errors.append(f"[{sid}] archetype={arch!r} 非法，必须属于 {sorted(VALID_ARCHETYPES)}")
        hs = s.get("highlightStyle") or "gradient"
        if hs not in VALID_HIGHLIGHT_STYLES:
            errors.append(f"[{sid}] highlightStyle={hs!r} 非法，必须属于 {sorted(VALID_HIGHLIGHT_STYLES)}")
        rs = s.get("radiusScale")
        if not isinstance(rs, (int, float)) or not (0.05 <= float(rs) <= 1.2):
            errors.append(f"[{sid}] radiusScale={rs!r} 必须在 [0.05, 1.2] 区间")
        inv = s.get("invertSkin")
        if not inv or inv not in skins:
            errors.append(f"[{sid}] invertSkin={inv!r} 未指向有效现役皮肤")
        try:
            cr_ink_surf = contrast_ratio(s["ink"], s["surface"])
            cr_ink_gnd = contrast_ratio(s["ink"], s["ground"])
            cr_sub_surf = contrast_ratio(s["inkSub"], s["surface"])
            cr_mute_surf = contrast_ratio(s["inkMute"], s["surface"])
        except Exception as exc:
            errors.append(f"[{sid}] 颜色解析失败: {exc}")
            continue
        if cr_ink_surf < 10.0:
            errors.append(f"[{sid}] ink({s['ink']}) vs surface({s['surface']}) 对比度 {cr_ink_surf:.2f}:1 < 10.0:1")
        if cr_ink_gnd < 10.0:
            errors.append(f"[{sid}] ink({s['ink']}) vs ground({s['ground']}) 对比度 {cr_ink_gnd:.2f}:1 < 10.0:1")
        if cr_sub_surf < 5.5:
            errors.append(f"[{sid}] inkSub({s['inkSub']}) vs surface({s['surface']}) 对比度 {cr_sub_surf:.2f}:1 < 5.5:1")
        if cr_mute_surf < 4.2:
            errors.append(f"[{sid}] inkMute({s['inkMute']}) vs surface({s['surface']}) 对比度 {cr_mute_surf:.2f}:1 < 4.2:1")
    return errors


def render_js(data: dict) -> str:
    payload = json.dumps(data, ensure_ascii=False, indent=2)
    return f"""/**
 * 自动派生文件 — 禁止手改！
 * 唯一真相源：assets/skins/skins.json
 * 更新命令：python3 scripts/sync_skins.py
 */
(function (global) {{
  'use strict';

  const RAW = {payload};

  function defaultSkinId() {{
    return (Array.isArray(RAW.recommendedSkins) && RAW.recommendedSkins[0]) || 'warm-cream';
  }}

  function getSkin(skinId) {{
    if (skinId && RAW.skins[skinId]) return RAW.skins[skinId];
    return RAW.skins[defaultSkinId()] || RAW.skins['warm-cream'];
  }}

  function getGradientPreset(presetId) {{
    const map = RAW.gradientPresets || {{}};
    if (presetId && map[presetId]) return map[presetId];
    return null;
  }}

  function resolveSkinForBeat(beatTheme, planSkin, gradientPreset) {{
    let resolved = null;
    const base = (planSkin && RAW.skins[planSkin]) ? RAW.skins[planSkin] : getSkin(null);
    if (beatTheme && RAW.skins[beatTheme]) {{
      resolved = RAW.skins[beatTheme];
    }} else if (beatTheme === 'dark' && base.mode === 'light') {{
      const target = (base.invertSkin && RAW.skins[base.invertSkin]) || RAW.skins['cyber-bento'];
      if (base.archetype === 'editorial-sharp') {{
        resolved = Object.assign({{}}, target, {{
          archetype: 'editorial-sharp',
          radiusScale: base.radiusScale,
          highlightStyle: 'solid-tape',
          titleFont: base.titleFont,
          solidAccent: base.solidAccent === '#1D1D1F' ? '#F59E0B' : base.solidAccent,
          cardBorder: '1.5px solid rgba(248, 250, 252, 0.78)',
          shadow: '5px 5px 0px rgba(0, 0, 0, 0.72)',
          ambientGlow: 'none',
        }});
      }} else {{
        resolved = target;
      }}
    }} else if (beatTheme === 'light' && base.mode === 'dark') {{
      const target = (base.invertSkin && RAW.skins[base.invertSkin]) || RAW.skins['mono-minimal'];
      resolved = target;
    }} else {{
      resolved = base;
    }}

    if (resolved && resolved.highlightStyle === 'solid-tape') {{
      return Object.assign({{}}, resolved);
    }}
    const gp = getGradientPreset(gradientPreset);
    if (gp && gp.css) {{
      return Object.assign({{}}, resolved, {{ videoGradient: gp.css, activeGradientPreset: gp.id }});
    }}
    return resolved;
  }}

  function isValidSkin(skinId) {{
    return Boolean(skinId && RAW.skins[skinId]);
  }}

  function getTitleFontFamily(skin) {{
    const s = typeof skin === 'string' ? getSkin(skin) : (skin || getSkin(null));
    if (s.titleFont === 'EditorialSerif') {{
      return "'Songti SC', 'STSong', 'Noto Serif CJK SC', 'PingFang SC', serif";
    }}
    if (s.titleFont === 'DouyinSans') {{
      return "'DouyinSans', 'PingFang SC', -apple-system, BlinkMacSystemFont, sans-serif";
    }}
    return "'PingFang SC', -apple-system, BlinkMacSystemFont, 'Helvetica Neue', sans-serif";
  }}

  const api = {{
    VERSION: RAW.version,
    ARCHETYPES: RAW.archetypes || {{}},
    CRAFT_TOKENS: RAW.craftTokens,
    GRADIENT_PRESETS: RAW.gradientPresets || {{}},
    RECOMMENDED_SKINS: RAW.recommendedSkins,
    SKINS: RAW.skins,
    getSkin,
    getGradientPreset,
    resolveSkinForBeat,
    isValidSkin,
    getTitleFontFamily,
  }};

  if (global) global.IPVideoSkins = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
}})(typeof window !== 'undefined' ? window : globalThis);
"""


def atomic_write(path: Path, text: str) -> None:
    tmp = path.with_name(f".{path.name}.tmp.{os.getpid()}")
    with open(tmp, "w", encoding="utf-8") as f:
        f.write(text)
        f.flush()
        os.fsync(f.fileno())
    os.replace(tmp, path)


def main() -> int:
    parser = argparse.ArgumentParser(description="从 assets/skins/skins.json 派生 scripts/skins.js 并校验 WCAG 对比度")
    parser.add_argument("--check", action="store_true", help="仅检查对比度与派生一致性，不写文件")
    args = parser.parse_args()

    data = json.loads(SRC_JSON.read_text(encoding="utf-8"))
    wcag_errors = validate_skins_schema_and_wcag(data)
    if wcag_errors:
        print("[FAIL] skins.json 令牌或 WCAG 对比度门禁未通过：", file=sys.stderr)
        for err in wcag_errors:
            print(f"  - {err}", file=sys.stderr)
        return 1

    expected = render_js(data)

    if args.check:
        actual = OUT_JS.read_text(encoding="utf-8") if OUT_JS.exists() else ""
        if actual != expected:
            print(f"[FAIL] {OUT_JS} 与 {SRC_JSON} 不一致，请运行 python3 scripts/sync_skins.py", file=sys.stderr)
            return 1
        print(f"[OK] skins.js 与 skins.json 完全一致（{len(data['skins'])} 套皮肤，WCAG 10.0/5.5/4.2 全过）")
        return 0

    atomic_write(OUT_JS, expected)
    print(f"[OK] 已生成 {OUT_JS}（{len(data['skins'])} 套现役皮肤，WCAG 10.0/5.5/4.2 全过）")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
