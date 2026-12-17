#!/usr/bin/env python3
"""
ip-material-video 极速内存管道渲染器（render_fast.py）
100% 独立原创实现，面向高定一镜到底舞台，解决旧渲染器 3 大耗时瓶颈：
  1. 零磁盘 PNG 读写：各 Worker 直接通过内存管道（rawvideo）把帧流送进 FFmpeg 编码切片，最后 0.1 秒无损拼接；
  2. 按位移自动开关快门模糊：先调 window.__motion(t_a, t_b)，位移小于阈值直接 1 帧直出（告别背景微动触发全片多子帧采样）；
  3. 草稿 / 定稿分级：--draft 自动用 720p 24fps 单帧直出，15 秒审样十几秒出片；正式模式出 1080p30 + 线性光快门模糊。

用法：
  # 审样草稿（十几秒看节奏）
  python3 render_fast.py templates/keynote-stage.html --plan plan.json --out draft.mp4 --dur 15 --aspect 3:4 --draft
  # 正式成品（1080x1440 / 30fps / 按需 180° 线性光动态模糊）
  python3 render_fast.py templates/keynote-stage.html --plan plan.json --out final.mp4 --dur 15 --aspect 3:4 --workers 4 --audio mix.wav
"""
import argparse
import asyncio
import io
import json
import math
import os
import shutil
import subprocess
import sys
import tempfile
import time
from concurrent.futures import ProcessPoolExecutor
from pathlib import Path

import numpy as np
from PIL import Image
from playwright.async_api import async_playwright

ASPECT_FINAL = {
    "3:4": (1080, 1440),
    "16:9": (1920, 1080),
}
ASPECT_DRAFT = {
    "3:4": (720, 960),
    "16:9": (1280, 720),
}

WORKBENCH_FFMPEG_PATHS = [
    "/Applications/工作台.app/Contents/Resources/app/resources/bin/ffmpeg",
    "/Applications/工作台.app/Contents/Resources/bin/ffmpeg",
]

# sRGB <-> 线性光 LUT（保证快门模糊不发灰变暗）
_LIN_IN = np.arange(256, dtype=np.float32) / 255.0
SRGB_TO_LINEAR = np.where(
    _LIN_IN <= 0.04045, _LIN_IN / 12.92, ((_LIN_IN + 0.055) / 1.055) ** 2.4
).astype(np.float32)

_SRGB_IN = np.arange(65536, dtype=np.float32) / 65535.0
LINEAR_TO_SRGB = np.clip(
    np.rint(
        np.where(
            _SRGB_IN <= 0.0031308,
            _SRGB_IN * 12.92,
            1.055 * np.power(_SRGB_IN, 1.0 / 2.4) - 0.055,
        )
        * 255.0
    ),
    0,
    255,
).astype(np.uint8)


def find_ffmpeg() -> str:
    for p in WORKBENCH_FFMPEG_PATHS:
        if Path(p).exists():
            return p
    return shutil.which("ffmpeg") or "/opt/homebrew/bin/ffmpeg"


def decode_rgb(img_bytes: bytes, target_size: tuple[int, int]) -> np.ndarray:
    img = Image.open(io.BytesIO(img_bytes)).convert("RGB")
    if img.size != target_size:
        img = img.resize(target_size, Image.Resampling.LANCZOS)
    return np.asarray(img, dtype=np.uint8)


def select_continuous_subframes(frames_rgb: list[np.ndarray]) -> list[int]:
    n = len(frames_rgb)
    if n < 4:
        return list(range(n))
    thumbs = [
        np.asarray(Image.fromarray(f).convert("L").reduce(8), dtype=np.int16)
        for f in frames_rgb
    ]
    diffs = np.array([np.abs(thumbs[i + 1] - thumbs[i]).mean() for i in range(n - 1)])
    peak = int(diffs.argmax())
    other_max = float(np.delete(diffs, peak).max()) if n > 2 else 0.0
    if diffs[peak] > 2.2 and (other_max == 0.0 or diffs[peak] >= 3.0 * other_max):
        center = n // 2
        return list(range(peak + 1, n)) if peak < center else list(range(peak + 1))
    return list(range(n))


def blend_linear(frames_rgb: list[np.ndarray]) -> tuple[np.ndarray, bool]:
    keep = select_continuous_subframes(frames_rgb)
    if len(keep) == 1:
        return frames_rgb[keep[0]], len(keep) < len(frames_rgb)
    acc = np.zeros(frames_rgb[0].shape, dtype=np.float32)
    for idx in keep:
        acc += SRGB_TO_LINEAR[frames_rgb[idx]]
    avg_lin = acc * (65535.0 / len(keep))
    lut_idx = np.clip(np.rint(avg_lin), 0, 65535).astype(np.uint16)
    return LINEAR_TO_SRGB[lut_idx], len(keep) < len(frames_rgb)


async def capture_frame(page, t_sec: float, use_png: bool, jpeg_quality: int) -> bytes:
    await page.evaluate(
        """async (t) => {
            if (typeof window.__seek === 'function') await window.__seek(t);
            void document.body.offsetHeight;
        }""",
        float(t_sec),
    )
    if use_png:
        return await page.screenshot(type="png", animations="disabled", timeout=15000)
    return await page.screenshot(type="jpeg", quality=jpeg_quality, animations="disabled", timeout=15000)


async def _render_segment_async(cfg: dict) -> dict:
    html_uri = cfg["html_uri"]
    plan_json = cfg["plan_json"]
    seg_mp4 = cfg["seg_mp4"]
    ffmpeg = cfg["ffmpeg"]
    start_f = cfg["start_frame"]
    end_f = cfg["end_frame"]
    view_w, view_h = cfg["view_size"]
    out_w, out_h = cfg["out_size"]
    duration = cfg["duration"]
    frame_times = cfg.get("frame_times")
    fps = cfg["fps"]
    shutter_deg = cfg["shutter_deg"]
    samples = cfg["samples"]
    motion_threshold = cfg["motion_threshold"]
    use_png = cfg["use_png"]
    jpeg_quality = cfg["jpeg_quality"]
    crf = cfg["crf"]
    preset = cfg["preset"]

    half_shutter = (shutter_deg / 360.0) / fps * 0.5 if shutter_deg > 0 else 0.0
    fast_frames = 0
    blur_frames = 0
    cut_protected = 0
    captures = 0

    ff_cmd = [
        ffmpeg,
        "-y",
        "-loglevel",
        "error",
        "-f",
        "rawvideo",
        "-vcodec",
        "rawvideo",
        "-pix_fmt",
        "rgb24",
        "-s",
        f"{out_w}x{out_h}",
        "-r",
        str(fps),
        "-i",
        "pipe:0",
        "-c:v",
        "libx264",
        "-threads",
        "2",
        "-preset",
        preset,
        "-crf",
        str(crf),
        "-pix_fmt",
        "yuv420p",
        seg_mp4,
    ]
    proc = subprocess.Popen(ff_cmd, stdin=subprocess.PIPE)
    assert proc.stdin is not None
    browser = None
    stdin_closed = False

    try:
        async with async_playwright() as pw:
            launch_args = ["--disable-gpu", "--disable-dev-shm-usage"]
            try:
                browser = await pw.chromium.launch(args=launch_args)
            except Exception:
                browser = await pw.chromium.launch(channel="chrome", args=launch_args)
            page = await browser.new_page(viewport={"width": view_w, "height": view_h}, device_scale_factor=1)
            if plan_json is not None:
                avatar_rig_js = Path(__file__).resolve().parent / "avatar_rig.js"
                if '"avatar"' in plan_json and avatar_rig_js.exists():
                    await page.add_init_script(path=str(avatar_rig_js))
                await page.add_init_script(f"window.__INLINE_PLAN__ = {plan_json};")
            await page.goto(html_uri, wait_until="load")
            if plan_json is not None:
                await page.wait_for_function("() => window.__ready === true", timeout=10000)

            has_motion_api = await page.evaluate("() => typeof window.__motion === 'function'")

            for fidx in range(start_f, end_f):
                t_center = float(frame_times[fidx]) if frame_times is not None else min(duration, fidx / fps)
                need_blur = False
                if half_shutter > 0 and samples > 1 and frame_times is None:
                    t_a = max(0.0, t_center - half_shutter)
                    t_b = min(duration, t_center + half_shutter)
                    if has_motion_api:
                        px_move = await page.evaluate("([a, b]) => Number(window.__motion(a, b) || 0)", [t_a, t_b])
                        need_blur = px_move >= motion_threshold
                    else:
                        need_blur = True

                if not need_blur:
                    raw = await capture_frame(page, t_center, use_png, jpeg_quality)
                    captures += 1
                    rgb = decode_rgb(raw, (out_w, out_h))
                    fast_frames += 1
                else:
                    t_a = max(0.0, t_center - half_shutter)
                    t_b = min(duration, t_center + half_shutter)
                    sub_rgbs = []
                    for s_i in range(samples):
                        t_sub = t_a + (t_b - t_a) * (s_i / (samples - 1))
                        raw = await capture_frame(page, t_sub, use_png, jpeg_quality)
                        captures += 1
                        sub_rgbs.append(decode_rgb(raw, (out_w, out_h)))
                    rgb, was_cut = blend_linear(sub_rgbs)
                    blur_frames += 1
                    if was_cut:
                        cut_protected += 1

                proc.stdin.write(rgb.tobytes())

            # 先关闭 FFmpeg stdin 让编码器落盘，再设超时关闭浏览器防止 macOS Chromium 关闭挂死
            proc.stdin.close()
            stdin_closed = True
            try:
                await asyncio.wait_for(browser.close(), timeout=8.0)
            except asyncio.TimeoutError:
                print(f"⚠️ Playwright browser.close() 超过 8s 未响应，已跳过等待并继续落盘：{seg_mp4}", file=sys.stderr)
    finally:
        if not stdin_closed:
            try:
                proc.stdin.close()
            except Exception:
                pass
        ret = proc.wait(timeout=60)
        if ret != 0:
            raise RuntimeError(f"FFmpeg 切片编码失败（退出码 {ret}）：{seg_mp4}")

    return {
        "fast_frames": fast_frames,
        "blur_frames": blur_frames,
        "cut_protected": cut_protected,
        "captures": captures,
    }


def _worker_entry(cfg: dict) -> dict:
    return asyncio.run(_render_segment_async(cfg))


def concat_and_mux(ffmpeg: str, seg_paths: list[Path], out_mp4: Path, audio_path: Path | None) -> None:
    out_mp4.parent.mkdir(parents=True, exist_ok=True)
    if len(seg_paths) == 1 and not audio_path:
        shutil.move(str(seg_paths[0]), str(out_mp4))
        return

    with tempfile.NamedTemporaryFile("w", suffix=".txt", delete=False, encoding="utf-8") as f:
        concat_list = Path(f.name)
        for sp in seg_paths:
            f.write(f"file '{sp.resolve()}'\n")

    try:
        cmd = [ffmpeg, "-y", "-loglevel", "error", "-f", "concat", "-safe", "0", "-i", str(concat_list)]
        if audio_path:
            cmd.extend(["-i", str(audio_path), "-c:v", "copy", "-c:a", "aac", "-b:a", "192k", "-shortest"])
        else:
            cmd.extend(["-c:v", "copy"])
        cmd.extend(["-movflags", "+faststart", str(out_mp4)])
        subprocess.run(cmd, check=True)
    finally:
        if concat_list.exists():
            concat_list.unlink()


def main() -> int:
    ap = argparse.ArgumentParser(description="IP 视频极速内存管道渲染器（分级渲染 + 按位移开关快门模糊）")
    ap.add_argument("html", help="舞台 HTML 路径")
    ap.add_argument("--plan", default=None, help="可选剧本 JSON 路径（自动离线注入 window.__INLINE_PLAN__）")
    ap.add_argument("--out", required=True, help="输出 MP4 路径")
    ap.add_argument("--dur", type=float, default=None, help="渲染时长（秒）；未指定时从 --plan 的 duration 读取")
    ap.add_argument("--aspect", default=None, choices=["3:4", "16:9"], help="画幅；未指定时从 --plan 读取，默认 3:4")
    ap.add_argument("--draft", action="store_true", help="草稿极速模式（720p 24fps、关快门、JPEG 管道直出）")
    ap.add_argument("--fps", type=int, default=None, help="帧率（草稿默认 24，正式默认 30）")
    ap.add_argument("--shutter", type=float, default=None, help="快门角度（草稿默认 0，正式默认 180）")
    ap.add_argument("--samples", type=int, default=3, help="高速帧子帧采样数（默认 3，兼顾丝滑与速度）")
    ap.add_argument("--motion-threshold", type=float, default=18.0, help="触发快门模糊的最小屏幕位移像素（默认 18px）")
    ap.add_argument("--lossless-capture", action="store_true", help="强制使用无损 PNG 抓帧（较慢，默认用高质量 JPEG 96 直喂 yuv420p）")
    ap.add_argument("--workers", type=int, default=2, help="并发浏览器进程数（默认 2，兼顾速度与 macOS 合成器稳定性）")
    ap.add_argument("--audio", default=None, help="可选配音/混音 WAV 路径")
    ap.add_argument("--slices-json", default=None, help="可选切片时间表 JSON 路径（用于无字幕高能快剪直出）")
    args = ap.parse_args()

    plan_json = None
    plan_data = {}
    if args.plan:
        plan_text = Path(args.plan).read_text(encoding="utf-8")
        plan_data = json.loads(plan_text)
        plan_json = json.dumps(plan_data, ensure_ascii=False)

    aspect = args.aspect or plan_data.get("aspect") or "3:4"
    duration = float(args.dur if args.dur is not None else plan_data.get("duration", 15.0))
    fps = int(args.fps if args.fps is not None else (24 if args.draft else 30))
    shutter = float(args.shutter if args.shutter is not None else (0.0 if args.draft else 180.0))
    view_size = ASPECT_FINAL[aspect]
    out_size = ASPECT_DRAFT[aspect] if args.draft else ASPECT_FINAL[aspect]
    workers = args.workers or max(1, min(4, (os.cpu_count() or 4) - 2))
    ffmpeg = find_ffmpeg()

    frame_times: list[float] | None = None
    if args.slices_json:
        raw_slices = json.loads(Path(args.slices_json).read_text(encoding="utf-8"))
        frame_times = []
        for sl in raw_slices:
            st = float(sl.get("start", 0.0))
            du = max(0.0, float(sl.get("dur", 0.0)))
            n_f = max(1, int(round(du * fps)))
            for k in range(n_f):
                frame_times.append(round(min(duration, st + k / fps), 5))
        total_frames = max(1, len(frame_times))
        duration = round(total_frames / fps, 3)
    else:
        total_frames = max(1, int(math.ceil(duration * fps)))
    worker_count = max(1, min(workers, total_frames))
    html_uri = Path(args.html).resolve().as_uri()
    t0 = time.time()

    with tempfile.TemporaryDirectory(prefix="ip_fast_render_") as tmpdir:
        tmp_path = Path(tmpdir)
        seg_paths: list[Path] = []
        tasks: list[dict] = []
        base_chunk = total_frames // worker_count
        rem = total_frames % worker_count
        cursor = 0
        for wi in range(worker_count):
            cnt = base_chunk + (1 if wi < rem else 0)
            if cnt <= 0:
                continue
            seg_mp4 = tmp_path / f"seg_{wi:02d}.mp4"
            seg_paths.append(seg_mp4)
            tasks.append(
                {
                    "html_uri": html_uri,
                    "plan_json": plan_json,
                    "seg_mp4": str(seg_mp4),
                    "ffmpeg": ffmpeg,
                    "start_frame": cursor,
                    "end_frame": cursor + cnt,
                    "view_size": view_size,
                    "out_size": out_size,
                    "duration": duration,
                    "frame_times": frame_times,
                    "fps": fps,
                    "shutter_deg": shutter,
                    "samples": args.samples,
                    "motion_threshold": args.motion_threshold,
                    "use_png": bool(args.lossless_capture),
                    "jpeg_quality": 88 if args.draft else 96,
                    "crf": 22 if args.draft else 17,
                    "preset": "veryfast" if args.draft else "medium",
                }
            )
            cursor += cnt

        if len(tasks) == 1:
            results = [_worker_entry(tasks[0])]
        else:
            # 并发分段看门狗：避免 macOS 多进程 Playwright 偶发挂死；挂死时自动降级 --workers 1（零画质损耗）
            seg_timeout = max(90.0, (total_frames / max(1, len(tasks))) * (0.45 if args.draft else 1.25))
            try:
                with ProcessPoolExecutor(max_workers=len(tasks)) as pool:
                    futs = [pool.submit(_worker_entry, t) for t in tasks]
                    results = [f.result(timeout=seg_timeout) for f in futs]
            except Exception as exc:
                print(
                    f"⚠️ 并发渲染（workers={len(tasks)}）异常/超时（{type(exc).__name__}: {exc}），"
                    "按零视觉损耗白名单自动降级 --workers 1 单进程重跑...",
                    file=sys.stderr,
                )
                for sp in seg_paths:
                    if sp.exists():
                        sp.unlink()
                single_seg = tmp_path / "seg_single.mp4"
                single_task = dict(tasks[0])
                single_task["start_frame"] = 0
                single_task["end_frame"] = total_frames
                single_task["seg_mp4"] = str(single_seg)
                seg_paths = [single_seg]
                worker_count = 1
                results = [_worker_entry(single_task)]

        audio_p = Path(args.audio) if args.audio else None
        concat_and_mux(ffmpeg, seg_paths, Path(args.out), audio_p)

    elapsed = round(time.time() - t0, 2)
    fast_total = sum(r["fast_frames"] for r in results)
    blur_total = sum(r["blur_frames"] for r in results)
    cut_total = sum(r["cut_protected"] for r in results)
    cap_total = sum(r["captures"] for r in results)
    mode_tag = "DRAFT 极速审样" if args.draft else "FINAL 正式高质"
    print(
        f"✅ 渲染完成 [{mode_tag}]：{args.out}\n"
        f"   规格：{out_size[0]}x{out_size[1]} @ {fps}fps ({duration}s / {total_frames} 帧) | 并发：{worker_count}\n"
        f"   提速明细：1 帧直出 {fast_total} 帧，按需快门模糊 {blur_total} 帧（硬切保护 {cut_total}），总截屏 {cap_total} 次\n"
        f"   实测耗时：{elapsed}s（均速 {total_frames / max(0.01, elapsed):.1f} 帧/秒）"
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
