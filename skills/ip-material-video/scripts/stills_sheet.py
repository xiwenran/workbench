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


def pick_default_times(
    plan: dict,
    count: int | None = None,
    include_transitions: bool = False,
    max_dur: float | None = None,
) -> list[float]:
    beats = plan.get("beats") or []
    full_dur = float(plan.get("duration") or (beats[-1]["end"] if beats else 15.0))
    duration = min(full_dur, float(max_dur)) if max_dur is not None else full_dur
    if not beats:
        n = count or 9
        return [round(duration * i / max(1, n - 1), 2) for i in range(n)]

    # 默认每拍只抽核心落稳帧，自动适配晚触发词级元素（确保所有 _resolvedLocalAt / _resolvedLineWindows 落稳后验碰撞）
    def _max_resolved_local(beat_obj: dict) -> float:
        max_loc = -1.0
        wins = beat_obj.get("_resolvedLineWindows")
        if isinstance(wins, list):
            for w in wins:
                if isinstance(w, dict) and w.get("endLocal") is not None:
                    max_loc = max(max_loc, float(w["endLocal"]))

        def _walk(obj: object) -> None:
            nonlocal max_loc
            if isinstance(obj, dict):
                if obj.get("_resolvedLocalAt") is not None:
                    max_loc = max(max_loc, float(obj["_resolvedLocalAt"]))
                for v in obj.values():
                    _walk(v)
            elif isinstance(obj, list):
                for item in obj:
                    _walk(item)

        _walk(beat_obj)
        return max_loc

    chosen: list[float] = []
    for idx, b in enumerate(beats):
        s, e = float(b["start"]), float(b["end"])
        if s >= duration:
            continue
        eff_e = min(e, duration)
        if include_transitions and idx > 0:
            chosen.append(round(s + min(0.18, (eff_e - s) * 0.12), 2))
        base_settle = s + (eff_e - s) * 0.62
        max_loc = _max_resolved_local(b)
        if max_loc >= 0.0:
            settle_t = min(eff_e - 0.12, max(base_settle, s + max_loc + 0.32))
            settle_t = max(s + 0.05, settle_t)
        else:
            settle_t = base_settle
        chosen.append(round(settle_t, 2))
    chosen = sorted(set(t for t in chosen if 0.0 <= t <= duration))
    if not count or len(chosen) <= count:
        return chosen
    idxs = [round(i * (len(chosen) - 1) / (count - 1)) for i in range(count)]
    return [chosen[i] for i in idxs]


def save_sheet_page(
    page_tiles: list[tuple[float, Image.Image, list[str]]],
    aspect: str,
    w: int,
    h: int,
    cols: int,
    out_path: Path,
) -> None:
    tile_w = 420 if aspect == "3:4" else 560
    tile_h = round(tile_w * h / w)
    header_h = 34
    pad = 16
    rows = math.ceil(len(page_tiles) / cols)
    sheet_w = cols * tile_w + (cols + 1) * pad
    sheet_h = rows * (tile_h + header_h) + (rows + 1) * pad

    sheet = Image.new("RGB", (sheet_w, sheet_h), (12, 15, 22))
    draw = ImageDraw.Draw(sheet)

    for idx, (sec, img, warns) in enumerate(page_tiles):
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


async def capture_sheet(
    html_path: Path,
    plan: dict,
    times: list[float],
    out_path: Path,
    cols: int,
    per_page: int = 9,
    max_dur: float | None = None,
) -> dict:
    aspect = plan.get("aspect", "3:4")
    w, h = ASPECT_DIMENSIONS.get(aspect, (1080, 1440))
    html_uri = html_path.resolve().as_uri()
    t0 = time.time()

    tiles: list[tuple[float, Image.Image, list[str]]] = []
    all_warnings: list[str] = []
    total_checked_nodes = 0
    avatar_visible_frames = 0
    avatar = plan.get("avatar") or {}
    visible_segments = [s for s in avatar.get("segments", []) if avatar.get("enabled") and s.get("visible")]

    def expects_avatar(t):
        return any(s["start"] <= t < s["end"] for s in visible_segments)

    probes = set()
    for beat in (plan.get("beats") or [])[1:]:
        start, end = beat["start"], beat["end"]
        t = round(start + min(0.18, (end - start) * 0.12), 2)
        transition_end = min(end, start + float(beat.get("transitionDur") or 0.50))
        if max_dur is not None:
            transition_end = min(transition_end, max_dur)
        for segment in visible_segments:
            lo, hi = max(start, segment["start"]), min(transition_end, segment["end"])
            if lo < hi:
                probes.add(t if lo <= t < hi else (lo + hi) / 2)
    tile_times = set(times)
    sampled = sorted(tile_times | probes)

    async with async_playwright() as pw:
        try:
            browser = await pw.chromium.launch()
        except Exception:
            browser = await pw.chromium.launch(channel="chrome")
        page = await browser.new_page(viewport={"width": w, "height": h}, device_scale_factor=1)
        avatar_rig_js = Path(__file__).resolve().parent / "avatar_rig.js"
        if (plan.get("avatar") or {}).get("enabled") and avatar_rig_js.exists():
            await page.add_init_script(path=str(avatar_rig_js))
        await page.add_init_script(f"window.__INLINE_PLAN__ = {json.dumps(plan, ensure_ascii=False)};")
        await page.goto(html_uri, wait_until="load")
        await page.wait_for_function("() => window.__ready === true", timeout=10000)

        has_inspect = await page.evaluate("() => typeof window.__inspect === 'function'")
        for sec in sampled:
            info = await page.evaluate(
                """async (t) => {
                    if (typeof window.__inspect === 'function') return window.__inspect(t);
                    if (typeof window.__seek === 'function') await window.__seek(t);
                    return { time: t, beatId: null, checkedNodes: 0, avatarVisible: false, warnings: [] };
                }""",
                float(sec),
            )
            warns = info.get("warnings") or []
            if not has_inspect:
                warns.append("舞台未提供 window.__inspect（未核验）")
            total_checked_nodes += int(info.get("checkedNodes") or 0)
            if info.get("avatarVisible"):
                avatar_visible_frames += 1
            for item in warns:
                all_warnings.append(f"t={sec:.2f}s [{info.get('beatId')}] {item}")
            if sec in tile_times:
                await page.evaluate("() => { void document.body.offsetHeight; return Promise.race([new Promise(r => requestAnimationFrame(r)), new Promise(r => setTimeout(r, 16))]); }")
                raw = await page.screenshot(type="jpeg", quality=88)
                img = Image.open(io.BytesIO(raw)).convert("RGB")
                tiles.append((sec, img, warns))

        await browser.close()

    if total_checked_nodes == 0:
        all_warnings.append("未检测到任何有效主内容块（未核验）")
    if any(expects_avatar(t) for t in sampled) and avatar_visible_frames == 0:
        all_warnings.append("小人已启用且命中可见段，但运行态现身 0 帧（未核验）")

    # 按每页最多 per_page 帧分页拼装，确保每张联系表字迹清晰可读
    saved_pages: list[str] = []
    if len(tiles) <= per_page:
        save_sheet_page(tiles, aspect, w, h, cols, out_path)
        saved_pages.append(str(out_path))
    else:
        page_total = math.ceil(len(tiles) / per_page)
        for pi in range(page_total):
            chunk = tiles[pi * per_page : (pi + 1) * per_page]
            page_path = out_path.with_name(f"{out_path.stem}-p{pi + 1}{out_path.suffix}")
            save_sheet_page(chunk, aspect, w, h, cols, page_path)
            saved_pages.append(str(page_path))

    return {
        "out": saved_pages[0],
        "pages": saved_pages,
        "frames": len(tiles),
        "sampled": len(sampled),
        "checked_nodes": total_checked_nodes,
        "avatar_frames": avatar_visible_frames,
        "elapsed_sec": round(time.time() - t0, 2),
        "warnings": all_warnings,
    }


def pick_motion_probe_times(plan: dict, probe_spec: str, max_dur: float | None = None) -> list[float]:
    """为指定拍生成 4 连帧起演核验序列（stageT=0.12s / 0.32s / 0.60s + 62% 落稳帧）。"""
    beats = plan.get("beats") or []
    duration = float(plan.get("duration") or (beats[-1]["end"] if beats else 10.0))
    if max_dur is not None:
        duration = min(duration, max_dur)

    wanted = [x.strip() for x in probe_spec.split(",") if x.strip()]
    selected = []
    if len(wanted) == 1 and wanted[0].lower() == "all":
        selected = [b for b in beats if float(b.get("start", 0)) < duration][:6]
    else:
        wanted_set = set(wanted)
        selected = [b for b in beats if str(b.get("id") or "") in wanted_set]
        missing = [bid for bid in wanted if not any(str(b.get("id") or "") == bid for b in selected)]
        if missing:
            raise ValueError(f"--motion-probe 指定的拍 ID 不存在：{', '.join(missing)}")

    times: list[float] = []
    for idx, b in enumerate(selected):
        s = float(b["start"])
        e = min(float(b["end"]), duration)
        dur = max(0.2, e - s)
        trans_dur = float(b.get("transitionDur") or 0.50)
        is_first = (beats and b is beats[0]) or s <= 0.01
        stage_delay = 0.08 if is_first else trans_dur * 0.65
        for rel in (0.12, 0.32, 0.60):
            t_val = min(e - 0.04, s + stage_delay + rel)
            times.append(round(max(s, t_val), 2))
        times.append(round(s + dur * 0.62, 2))
    return sorted(set(t for t in times if 0.0 <= t <= duration))


def main() -> int:
    ap = argparse.ArgumentParser(description="1 秒联系表预检 + 自动出画/字号/小人碰撞运行态自检")
    ap.add_argument("html", help="舞台 HTML 路径")
    ap.add_argument("--plan", required=True, help="剧本 JSON 路径")
    ap.add_argument("--out", required=True, help="输出联系表 PNG 路径")
    ap.add_argument("--times", default=None, help="手动指定采样秒数（逗号分隔，如 0.5,3.5,5.0）")
    ap.add_argument("--max-dur", type=float, default=None, help="可选限制抽帧最大秒数（如短样 28 秒）")
    ap.add_argument("--count", type=int, default=None, help="可选限制最大抽帧数（默认全拍覆盖并自动分页）")
    ap.add_argument("--per-page", type=int, default=9, help="每页联系表最多帧数（默认 9）")
    ap.add_argument("--cols", type=int, default=3, help="联系表列数（默认 3）")
    ap.add_argument("--include-transitions", action="store_true", help="额外抽取切页中间过渡帧（排查切页穿帮时启用）")
    ap.add_argument("--motion-probe", default=None, help="动效起演 4 连帧核验：传拍 ID 逗号列表或 all（自动设 4 列展示）")
    args = ap.parse_args()

    plan_path = Path(args.plan)
    plan = json.loads(plan_path.read_text(encoding="utf-8"))
    if any(b.get("kind") == "custom" and b.get("snippet") and not b.get("html") for b in (plan.get("beats") or [])):
        sys.path.insert(0, str(Path(__file__).resolve().parent))
        from build_video import hydrate_custom_snippets  # type: ignore

        plan = hydrate_custom_snippets(plan, plan_dir=plan_path.parent)
    if args.motion_probe:
        times = pick_motion_probe_times(plan, args.motion_probe, max_dur=args.max_dur)
        cols = 4
        per_page = max(args.per_page, 12)
    elif args.times:
        times = [float(x.strip()) for x in args.times.split(",") if x.strip()]
        cols = args.cols
        per_page = args.per_page
    else:
        times = pick_default_times(plan, count=args.count, include_transitions=args.include_transitions, max_dur=args.max_dur)
        cols = args.cols
        per_page = args.per_page

    res = asyncio.run(capture_sheet(Path(args.html), plan, times, Path(args.out), cols, per_page=per_page, max_dur=args.max_dur))
    pages_str = " / ".join(res["pages"])
    print(f"联系表已生成：{pages_str}（共 {res['frames']} 帧 / {len(res['pages'])} 页，耗时 {res['elapsed_sec']}s）")
    if res["warnings"]:
        print(f"⚠ 运行态检测到 {len(res['warnings'])} 项画面/碰撞告警（核验内容块 {res['checked_nodes']} 处 / 小人现身 {res['avatar_frames']} 帧）：", file=sys.stderr)
        for w in res["warnings"]:
            print(f"  - {w}", file=sys.stderr)
        return 2
    print(
        f"✅ 运行态预检通过｜采样 {res['sampled']} 帧｜核验内容块 {res['checked_nodes']} 处｜"
        f"小人现身 {res['avatar_frames']} 帧｜0 越界 / 0 压字幕 / 0 压小人"
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
