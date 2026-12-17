#!/usr/bin/env python3
"""
唯一真相源派生脚本：由 assets/skins/skins.json 自动生成 scripts/skins.js，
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
    if (beatTheme && RAW.skins[beatTheme]) resolved = RAW.skins[beatTheme];
    else if (planSkin && RAW.skins[planSkin]) {{
      const base = RAW.skins[planSkin];
      if (beatTheme === 'dark' && base.mode === 'light') resolved = RAW.skins['cyber-bento'];
      else if (beatTheme === 'light' && base.mode === 'dark') resolved = RAW.skins['mono-minimal'];
      else resolved = base;
    }} else {{
      resolved = beatTheme === 'dark' ? RAW.skins['apple-dark'] : RAW.skins['apple-light'];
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
    if (s.titleFont === 'DouyinSans') {{
      return "'DouyinSans', 'PingFang SC', -apple-system, BlinkMacSystemFont, sans-serif";
    }}
    return "'PingFang SC', -apple-system, BlinkMacSystemFont, 'Helvetica Neue', sans-serif";
  }}

  const api = {{
    VERSION: RAW.version,
    CRAFT_TOKENS: RAW.craftTokens,
    GRADIENT_PRESETS: RAW.gradientPresets || {{}},
    RECOMMENDED_SKINS: RAW.recommendedSkins,
    LEGACY_COMPAT_SKINS: RAW.legacyCompatSkins,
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
    parser = argparse.ArgumentParser(description="从 assets/skins/skins.json 派生 scripts/skins.js")
    parser.add_argument("--check", action="store_true", help="仅检查是否一致，不写文件")
    args = parser.parse_args()

    data = json.loads(SRC_JSON.read_text(encoding="utf-8"))
    expected = render_js(data)

    if args.check:
        actual = OUT_JS.read_text(encoding="utf-8") if OUT_JS.exists() else ""
        if actual != expected:
            print(f"[FAIL] {OUT_JS} 与 {SRC_JSON} 不一致，请运行 python3 scripts/sync_skins.py", file=sys.stderr)
            return 1
        print(f"[OK] skins.js 与 skins.json 完全一致（{len(data['skins'])} 套皮肤）")
        return 0

    atomic_write(OUT_JS, expected)
    print(f"[OK] 已生成 {OUT_JS}（{len(data['skins'])} 套皮肤：7 推荐 + 2 历史兼容）")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
