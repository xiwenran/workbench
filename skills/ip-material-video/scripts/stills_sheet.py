#!/usr/bin/env python3
"""
1 秒联系表预检 + 0 Token 画面越界/字号自检脚本（stills_sheet.py）
在渲染 MP4 前，先快速抽取「各拍落稳帧 + 切拍中间帧」拼成多宫格联系表，
同时调用 window.__inspect(t) 输出精确的出画、字幕区碰撞与字号告警。

用法：
  python3 stills_sheet.py templates/keynote-stage.html --plan templates/keynote-plan.example.json --out /tmp/sheet.png
"""
import argparse
import asyncio
import io
import json
import math
import sys
import time
from pathlib import Path

from PIL import Image, ImageDraw
from playwright.async_api import async_playwright

ASPECT_DIMENSIONS = {
    "3:4": (1080, 1440),
    "16:9": (1920, 1080),
}


def pick_default_times(plan: dict, count: int) -> list[float]:
    beats = plan.get("beats") or []
    duration = float(plan.get("duration") or (beats[-1]["end"] if beats else 15.0))
    if not beats:
        return [round(duration * i / max(1, count - 1), 2) for i in range(count)]

    # 优先选：每拍的核心落稳帧 + 关键切拍中间帧（验证过渡不穿帮）
    chosen: list[float] = []
    for idx, b in enumerate(beats):
        s, e = float(b["start"]), float(b["end"])
        if idx > 0:
            # 切拍中间过渡帧
            chosen.append(round(s + min(0.18, (e - s) * 0.12), 2))
        # 本拍动作完成后的核心落稳帧
        chosen.append(round(s + (e - s) * 0.62, 2))
    chosen = sorted(set(t for t in chosen if 0.0 <= t <= duration))
    if len(chosen) <= count:
        return chosen
    # 均匀抽样保留 count 张
    idxs = [round(i * (len(chosen) - 1) / (count - 1)) for i in range(count)]
    return [chosen[i] for i in idxs]


async def capture_sheet(html_path: Path, plan: dict, times: list[float], out_path: Path, cols: int) -> dict:
    aspect = plan.get("aspect", "3:4")
    w, h = ASPECT_DIMENSIONS.get(aspect, (1080, 1440))
    html_uri = html_path.resolve().as_uri()
    t0 = time.time()

    tiles: list[tuple[float, Image.Image, list[str]]] = []
    all_warnings: list[str] = []

    async with async_playwright() as pw:
        try:
            browser = await pw.chromium.launch()
        except Exception:
            browser = await pw.chromium.launch(channel="chrome")
        page = await browser.new_page(viewport={"width": w, "height": h}, device_scale_factor=1)
        await page.add_init_script(f"window.__INLINE_PLAN__ = {json.dumps(plan, ensure_ascii=False)};")
        await page.goto(html_uri, wait_until="load")
        await page.wait_for_function("() => window.__ready === true", timeout=10000)

        for sec in times:
            info = await page.evaluate(
                """async (t) => {
                    if (typeof window.__inspect === 'function') return window.__inspect(t);
                    if (typeof window.__seek === 'function') await window.__seek(t);
                    return { time: t, beatId: null, warnings: [] };
                }""",
                float(sec),
            )
            await page.evaluate("() => { void document.body.offsetHeight; return Promise.race([new Promise(r => requestAnimationFrame(r)), new Promise(r => setTimeout(r, 16))]); }")
            raw = await page.screenshot(type="jpeg", quality=88)
            img = Image.open(io.BytesIO(raw)).convert("RGB")
            warns = info.get("warnings") or []
            for item in warns:
                all_warnings.append(f"t={sec:.2f}s [{info.get('beatId')}] {item}")
            tiles.append((sec, img, warns))

        await browser.close()

    # 拼装带时间戳和状态条的联系表
    tile_w = 420 if aspect == "3:4" else 560
    tile_h = round(tile_w * h / w)
    header_h = 34
    pad = 16
    rows = math.ceil(len(tiles) / cols)
    sheet_w = cols * tile_w + (cols + 1) * pad
    sheet_h = rows * (tile_h + header_h) + (rows + 1) * pad

    sheet = Image.new("RGB", (sheet_w, sheet_h), (12, 15, 22))
    draw = ImageDraw.Draw(sheet)

    for idx, (sec, img, warns) in enumerate(tiles):
        r, c = divmod(idx, cols)
        x = pad + c * (tile_w + pad)
        y = pad + r * (tile_h + header_h + pad)
        resized = img.resize((tile_w, tile_h), Image.Resampling.LANCZOS)
        sheet.paste(resized, (x, y + header_h))
        tag_color = (244, 63, 94) if warns else (16, 185, 129)
        draw.rectangle([x, y, x + tile_w, y + header_h - 2], fill=(22, 27, 38))
        status_txt = f"WARN({len(warns)})" if warns else "OK"
        draw.text((x + 12, y + 9), f"t = {sec:05.2f}s   [{status_txt}]", fill=tag_color)

    out_path.parent.mkdir(parents=True, exist_ok=True)
    sheet.save(out_path, optimize=True)
    return {
        "out": str(out_path),
        "frames": len(tiles),
        "elapsed_sec": round(time.time() - t0, 2),
        "warnings": all_warnings,
    }


def main() -> int:
    ap = argparse.ArgumentParser(description="1 秒联系表预检 + 自动出画/字号自检")
    ap.add_argument("html", help="舞台 HTML 路径")
    ap.add_argument("--plan", required=True, help="剧本 JSON 路径")
    ap.add_argument("--out", required=True, help="输出联系表 PNG 路径")
    ap.add_argument("--times", default=None, help="手动指定采样秒数（逗号分隔，如 0.5,3.5,5.0）")
    ap.add_argument("--count", type=int, default=9, help="默认抽帧数量（默认 9）")
    ap.add_argument("--cols", type=int, default=3, help="联系表列数（默认 3）")
    args = ap.parse_args()

    plan = json.loads(Path(args.plan).read_text(encoding="utf-8"))
    if args.times:
        times = [float(x.strip()) for x in args.times.split(",") if x.strip()]
    else:
        times = pick_default_times(plan, args.count)

    res = asyncio.run(capture_sheet(Path(args.html), plan, times, Path(args.out), args.cols))
    print(f"联系表已生成：{res['out']}（{res['frames']} 帧，耗时 {res['elapsed_sec']}s）")
    if res["warnings"]:
        print(f"⚠ 检测到 {len(res['warnings'])} 项画面自检告警：", file=sys.stderr)
        for w in res["warnings"]:
            print(f"  - {w}", file=sys.stderr)
        return 2
    print("✅ 所有采样帧均通过安全区、字幕留白与字号自动检查")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
