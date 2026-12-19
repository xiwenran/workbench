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
import shutil
import subprocess
import sys
import time
import wave
from pathlib import Path

import numpy as np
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


def _load_audio_mono_16k(audio_path: Path) -> tuple[np.ndarray, int]:
    """读取任意音频为 16kHz 单声道归一化 [-1, 1] 浮点数组（优先 ffmpeg 内存管道，零临时文件）。"""
    ffmpeg = None
    for cand in (
        "/Applications/工作台.app/Contents/Resources/app/resources/bin/ffmpeg",
        "/Applications/工作台.app/Contents/Resources/bin/ffmpeg",
    ):
        if Path(cand).is_file():
            ffmpeg = cand
            break
    if ffmpeg is None:
        ffmpeg = shutil.which("ffmpeg")
    if ffmpeg is not None:
        res = subprocess.run(
            [ffmpeg, "-v", "error", "-i", str(audio_path), "-ac", "1", "-ar", "16000", "-f", "s16le", "pipe:1"],
            capture_output=True,
            check=True,
        )
        samples = np.frombuffer(res.stdout, dtype=np.int16).astype(np.float32) / 32768.0
        return samples, 16000
    with wave.open(str(audio_path), "rb") as wf:
        sr = wf.getframerate()
        ch = wf.getnchannels()
        raw = wf.readframes(wf.getnframes())
    arr = np.frombuffer(raw, dtype=np.int16).astype(np.float32) / 32768.0
    if ch > 1:
        arr = arr.reshape(-1, ch).mean(axis=1)
    return arr, sr


def save_sheet_page(
    page_tiles: list[tuple[float, Image.Image, list[str]]],
    aspect: str,
    w: int,
    h: int,
    cols: int,
    out_path: Path,
    *,
    audio_samples: tuple[np.ndarray, int] | None = None,
    time_window: tuple[float, float] | None = None,
    tile_w_override: int | None = None,
) -> None:
    tile_w = tile_w_override or (420 if aspect == "3:4" else 560)
    tile_h = round(tile_w * h / w)
    header_h = 34
    pad = 16
    rows = math.ceil(len(page_tiles) / cols)
    wave_panel_h = 136 if audio_samples is not None and page_tiles else 0
    sheet_w = cols * tile_w + (cols + 1) * pad
    grid_h = rows * (tile_h + header_h) + (rows + 1) * pad
    sheet_h = grid_h + (wave_panel_h + pad if wave_panel_h else 0)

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
        draw.text((x + 12, y + 9), f"#{idx + 1}  t = {sec:05.2f}s   [{status_txt}]", fill=tag_color)

    if wave_panel_h and audio_samples is not None:
        samples, sr = audio_samples
        total_audio_dur = max(0.05, samples.size / max(1, sr))
        t_secs = [t for t, _, _ in page_tiles]
        if time_window is not None:
            w_start, w_end = time_window
        else:
            w_start = max(0.0, min(t_secs) - 0.35)
            w_end = min(total_audio_dur, max(max(t_secs) + 0.35, w_start + 0.5))
        if w_end <= w_start:
            w_end = w_start + 1.0

        px0, px1 = pad, sheet_w - pad
        py0, py1 = grid_h, grid_h + wave_panel_h
        draw.rectangle([px0, py0, px1, py1], fill=(20, 25, 36), outline=(45, 55, 76), width=1)
        draw.text(
            (px0 + 14, py0 + 8),
            f"AUDIO WAVEFORM & BEAT ALIGNMENT   [{w_start:.2f}s  ->  {w_end:.2f}s]",
            fill=(148, 163, 184),
        )
        inner_x0, inner_x1 = px0 + 18, px1 - 18
        inner_w = max(40, inner_x1 - inner_x0)
        mid_y = py0 + 78
        half_amp_h = 42
        draw.line([(inner_x0, mid_y), (inner_x1, mid_y)], fill=(51, 65, 85), width=1)

        n_bars = min(360, inner_w // 3)
        s_idx0 = max(0, int(round(w_start * sr)))
        s_idx1 = min(samples.size, int(round(w_end * sr)))
        seg = samples[s_idx0:s_idx1] if s_idx1 > s_idx0 else np.zeros(160, dtype=np.float32)
        global_peak = float(np.percentile(np.abs(seg), 99.2)) if seg.size else 1.0
        global_peak = max(0.04, global_peak)

        for bi in range(n_bars):
            u0 = bi / n_bars
            u1 = (bi + 1) / n_bars
            i0 = int(u0 * seg.size)
            i1 = max(i0 + 1, int(u1 * seg.size))
            chunk = seg[i0:i1]
            pk = float(np.max(np.abs(chunk))) if chunk.size else 0.0
            norm_pk = min(1.0, pk / global_peak)
            bh = max(1, int(round(norm_pk * half_amp_h)))
            bx = int(round(inner_x0 + (u0 + 0.5 / n_bars) * inner_w))
            # 强瞬态波峰高亮琥珀金，常规音轨青翠色，直观对齐卡点
            bcol = (251, 191, 36) if norm_pk >= 0.78 else (56, 189, 248)
            draw.line([(bx, mid_y - bh), (bx, mid_y + bh)], fill=bcol, width=2)

        for idx, (sec, _, warns) in enumerate(page_tiles):
            if sec < w_start - 1e-3 or sec > w_end + 1e-3:
                continue
            ratio = (sec - w_start) / max(1e-6, w_end - w_start)
            cx = int(round(inner_x0 + min(1.0, max(0.0, ratio)) * inner_w))
            ccol = (244, 63, 94) if warns else (16, 185, 129)
            draw.line([(cx, py0 + 28), (cx, py1 - 10)], fill=ccol, width=2)
            draw.text((cx + 4, py0 + 28 + (idx % 2) * 14), f"#{idx + 1}", fill=(248, 250, 252))

    out_path.parent.mkdir(parents=True, exist_ok=True)
    sheet.save(out_path, optimize=True)


def _pick_hd_quad_tiles(
    tiles: list[tuple[float, Image.Image, list[str]]],
    plan: dict,
) -> list[tuple[float, Image.Image, list[str]]]:
    if len(tiles) <= 4:
        return list(tiles)
    beats = plan.get("beats") or []

    def _beat_at(sec: float) -> dict:
        for b in beats:
            if float(b.get("start", 0)) <= sec <= float(b.get("end", 0)) + 0.05:
                return b
        return {}

    picked_idxs: list[int] = [0]
    media_idx = next(
        (
            i for i in range(1, len(tiles) - 1)
            if _beat_at(tiles[i][0]).get("bleed")
            or _beat_at(tiles[i][0]).get("kind") in ("video-clip", "crop-callout", "spotlight-focus", "hero-stage", "custom")
        ),
        None,
    )
    if media_idx is not None and media_idx not in picked_idxs:
        picked_idxs.append(media_idx)
    contrast_idx = next(
        (
            i for i in range(1, len(tiles) - 1)
            if i not in picked_idxs
            and (
                _beat_at(tiles[i][0]).get("kind") in ("band-contrast", "contrast-beat", "keyword-zoom", "bento-showcase", "metrics-matrix")
                or _beat_at(tiles[i][0]).get("theme") in ("dark", "light")
            )
        ),
        None,
    )
    if contrast_idx is not None:
        picked_idxs.append(contrast_idx)
    last_idx = len(tiles) - 1
    if last_idx not in picked_idxs:
        picked_idxs.append(last_idx)
    for fallback_i in (len(tiles) // 3, (len(tiles) * 2) // 3, 1, len(tiles) - 2):
        if len(picked_idxs) >= 4:
            break
        if 0 <= fallback_i < len(tiles) and fallback_i not in picked_idxs:
            picked_idxs.append(fallback_i)
    picked_idxs = sorted(picked_idxs[:4])
    return [tiles[i] for i in picked_idxs]


async def capture_sheet(
    html_path: Path,
    plan: dict,
    times: list[float],
    out_path: Path,
    cols: int,
    per_page: int = 9,
    max_dur: float | None = None,
    audio_samples: tuple[np.ndarray, int] | None = None,
    time_window: tuple[float, float] | None = None,
    hd_quad_out: Path | None = None,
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
        save_sheet_page(
            tiles, aspect, w, h, cols, out_path,
            audio_samples=audio_samples, time_window=time_window,
        )
        saved_pages.append(str(out_path))
    else:
        page_total = math.ceil(len(tiles) / per_page)
        for pi in range(page_total):
            chunk = tiles[pi * per_page : (pi + 1) * per_page]
            page_path = out_path.with_name(f"{out_path.stem}-p{pi + 1}{out_path.suffix}")
            save_sheet_page(
                chunk, aspect, w, h, cols, page_path,
                audio_samples=audio_samples, time_window=None,
            )
            saved_pages.append(str(page_path))

    if hd_quad_out is not None and tiles:
        quad_tiles = _pick_hd_quad_tiles(tiles, plan)
        hd_w = 720 if aspect == "3:4" else 960
        save_sheet_page(
            quad_tiles, aspect, w, h, 2, hd_quad_out,
            audio_samples=None, time_window=None, tile_w_override=hd_w,
        )

    return {
        "out": saved_pages[0],
        "pages": saved_pages,
        "hd_quad": str(hd_quad_out) if (hd_quad_out is not None and tiles) else None,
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
    ap.add_argument("--range", dest="time_range", default=None, help="OpenFilm 式区间密集动作抽帧：如 2.0-5.5（均匀抽取连续动作帧核验卡点与律动）")
    ap.add_argument("--audio", default=None, help="可选：传入配音或混音音频（在联系表底部叠画真实声波包络与抽帧时刻竖线对齐标尺）")
    ap.add_argument("--hd-quad-out", default=None, help="可选：同次浏览器会话零额外开销直出 2×2 高清代表样张板（3:4 单格 720×960）")
    args = ap.parse_args()

    plan_path = Path(args.plan).expanduser().resolve()
    out_path = Path(args.out).expanduser().resolve()
    plan = json.loads(plan_path.read_text(encoding="utf-8"))
    needs_hydrate = any(
        (b.get("kind") == "custom" and (b.get("snippet") or b.get("pageFile")) and not b.get("html"))
        or (b.get("kind") == "video-clip" and not b.get("_vclipFrames"))
        for b in (plan.get("beats") or [])
    )
    if needs_hydrate:
        sys.path.insert(0, str(Path(__file__).resolve().parent))
        from build_video import normalize_plan_media_uris, prepare_video_clips  # type: ignore

        plan = normalize_plan_media_uris(plan, plan_path.parent)
        prepare_video_clips(plan, plan_path.parent, out_path.parent, target_fps=15)

    time_window: tuple[float, float] | None = None
    if args.time_range:
        sep = "-" if "-" in args.time_range else ","
        parts = [x.strip() for x in args.time_range.split(sep, 1)]
        if len(parts) != 2 or not parts[0] or not parts[1]:
            raise ValueError(f"--range 格式须为 '起始秒-结束秒'（如 2.0-5.5），当前：{args.time_range}")
        r0, r1 = float(parts[0]), float(parts[1])
        if r0 < 0 or r1 <= r0:
            raise ValueError(f"--range 区间无效：start={r0}, end={r1}（须 0 <= start < end）")
        n_frames = max(2, int(args.count or 9))
        times = [round(r0 + (r1 - r0) * i / (n_frames - 1), 2) for i in range(n_frames)]
        cols = args.cols
        per_page = max(args.per_page, n_frames)
        time_window = (r0, r1)
    elif args.motion_probe:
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

    audio_samples: tuple[np.ndarray, int] | None = None
    if args.audio:
        ap_path = Path(args.audio).expanduser().resolve()
        if not ap_path.is_file():
            print(f"❌ --audio 指定的音频文件不存在：{ap_path}", file=sys.stderr)
            return 1
        audio_samples = _load_audio_mono_16k(ap_path)

    hd_quad_p = Path(args.hd_quad_out).expanduser().resolve() if args.hd_quad_out else None
    res = asyncio.run(
        capture_sheet(
            Path(args.html),
            plan,
            times,
            out_path,
            cols,
            per_page=per_page,
            max_dur=args.max_dur,
            audio_samples=audio_samples,
            time_window=time_window,
            hd_quad_out=hd_quad_p,
        )
    )
    pages_str = " / ".join(res["pages"])
    hd_note = f"｜2×2高清板：{res['hd_quad']}" if res.get("hd_quad") else ""
    print(f"联系表已生成：{pages_str}（共 {res['frames']} 帧 / {len(res['pages'])} 页，耗时 {res['elapsed_sec']}s）{hd_note}")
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
