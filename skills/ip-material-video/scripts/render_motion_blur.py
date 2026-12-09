#!/usr/bin/env python3
"""
ip-material-video 双画幅确定性逐帧渲染器（支持多进程并发 + 高速帧 180° 快门动态模糊）
原创独立实现（自有商用安全），原生支持 3:4（1080x1440）与 16:9（1920x1080）双画幅。

核心机制：
  1. 页面只需暴露 window.__seek(t)（异步或同步均可），即可确定性渲染任意时刻画面；
  2. 多进程并发（--workers）：按帧号分片并行启动无头浏览器抓帧，大幅缩短全片渲染耗时；
  3. 高速帧动态模糊：先采样快门窗口两端，若画面静止（像素无变化）直接跳过中间采样以提速；
     若存在运动，在快门区间内采样多个子帧并在 sRGB 线性光空间求平均；
  4. 跨硬切保护：自动检测相邻子帧间的突变（硬切镜头），只保留当前帧时间点同侧的子帧，不把硬切糊成叠化；
  5. 优先使用工作台内置 FFmpeg，自动支持混入配音/混音 WAV。

用法：
  python3 render_motion_blur.py comp.html --out preview.mp4 --dur 15 --aspect 3:4
  python3 render_motion_blur.py comp.html --out final.mp4 --dur 60 --aspect 16:9 --workers 4 --audio mix.wav
"""
import argparse
import asyncio
import io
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

ASPECT_DIMENSIONS = {
    "3:4": (1080, 1440),
    "16:9": (1920, 1080),
}

WORKBENCH_FFMPEG = "/Applications/工作台.app/Contents/Resources/app/resources/bin/ffmpeg"

# 预计算 sRGB <-> 线性光查找表，避免动态模糊发灰变暗
_SRGB_LUT_IN = np.arange(256, dtype=np.float32) / 255.0
SRGB_TO_LINEAR = np.where(
    _SRGB_LUT_IN <= 0.04045,
    _SRGB_LUT_IN / 12.92,
    ((_SRGB_LUT_IN + 0.055) / 1.055) ** 2.4,
).astype(np.float32)

_LIN_LUT_IN = np.arange(65536, dtype=np.float32) / 65535.0
LINEAR_TO_SRGB = np.clip(
    np.rint(
        np.where(
            _LIN_LUT_IN <= 0.0031308,
            _LIN_LUT_IN * 12.92,
            1.055 * np.power(_LIN_LUT_IN, 1.0 / 2.4) - 0.055,
        )
        * 255.0
    ),
    0,
    255,
).astype(np.uint8)


def find_ffmpeg() -> str:
    if Path(WORKBENCH_FFMPEG).exists():
        return WORKBENCH_FFMPEG
    return shutil.which("ffmpeg") or "/opt/homebrew/bin/ffmpeg"


def default_workers() -> int:
    cpus = os.cpu_count() or 4
    return max(1, min(4, cpus - 2))


def decode_rgb(png_bytes: bytes) -> np.ndarray:
    return np.asarray(Image.open(io.BytesIO(png_bytes)).convert("RGB"))


def select_continuous_subframes(frames_rgb: list[np.ndarray]) -> list[int]:
    """检测子帧序列中是否跨越硬切；若某相邻间隔差异 >= 其余最大差异的 3 倍，只保留中心帧同侧。"""
    n = len(frames_rgb)
    if n < 4:
        return list(range(n))
    thumbs = [
        np.asarray(Image.fromarray(f).convert("L").reduce(8), dtype=np.int16)
        for f in frames_rgb
    ]
    diffs = np.array([np.abs(thumbs[i + 1] - thumbs[i]).mean() for i in range(n - 1)])
    peak_idx = int(diffs.argmax())
    other_max = float(np.delete(diffs, peak_idx).max()) if n > 2 else 0.0
    if diffs[peak_idx] > 2.0 and (other_max == 0.0 or diffs[peak_idx] >= 3.0 * other_max):
        center = n // 2
        return list(range(peak_idx + 1, n)) if peak_idx < center else list(range(peak_idx + 1))
    return list(range(n))


def blend_linear_light(frames_rgb: list[np.ndarray]) -> tuple[np.ndarray, bool]:
    """在物理线性光空间合成多子帧动态模糊，返回 (最终 RGB 图, 是否触发了硬切保护)。"""
    keep = select_continuous_subframes(frames_rgb)
    if len(keep) == 1:
        return frames_rgb[keep[0]], len(keep) < len(frames_rgb)
    acc = np.zeros(frames_rgb[0].shape, dtype=np.float32)
    for idx in keep:
        acc += SRGB_TO_LINEAR[frames_rgb[idx]]
    avg_lin = acc * (65535.0 / len(keep))
    lut_idx = np.clip(np.rint(avg_lin), 0, 65535).astype(np.uint16)
    return LINEAR_TO_SRGB[lut_idx], len(keep) < len(frames_rgb)


async def capture_at(page, t_sec: float) -> bytes:
    await page.evaluate(
        """async (t) => {
            if (typeof window.__seek === 'function') {
                await window.__seek(t);
            }
            await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
        }""",
        float(t_sec),
    )
    return await page.screenshot(type="png")


async def _render_chunk_async(
    html_uri: str,
    out_dir_str: str,
    frame_indices: list[int],
    width: int,
    height: int,
    duration: float,
    fps: int,
    shutter_deg: float,
    samples: int,
    still_threshold: float,
) -> dict:
    out_dir = Path(out_dir_str)
    half_shutter = (shutter_deg / 360.0) / fps * 0.5 if shutter_deg > 0 else 0.0
    still_frames = 0
    moving_frames = 0
    cut_protected = 0
    total_captures = 0

    async with async_playwright() as pw:
        try:
            browser = await pw.chromium.launch()
        except Exception:
            browser = await pw.chromium.launch(channel="chrome")
        page = await browser.new_page(viewport={"width": width, "height": height}, device_scale_factor=1)
        await page.goto(html_uri, wait_until="load")

        for frame_idx in frame_indices:
            t_center = min(duration, frame_idx / fps)
            if half_shutter <= 0 or samples <= 1:
                png = await capture_at(page, t_center)
                total_captures += 1
                img_rgb = decode_rgb(png)
                still_frames += 1
            else:
                t_a = max(0.0, t_center - half_shutter)
                t_b = min(duration, t_center + half_shutter)
                png_a = await capture_at(page, t_a)
                png_b = await capture_at(page, t_b)
                total_captures += 2

                if png_a == png_b:
                    img_rgb = decode_rgb(png_a)
                    still_frames += 1
                else:
                    rgb_a = decode_rgb(png_a)
                    rgb_b = decode_rgb(png_b)
                    mean_diff = float(np.abs(rgb_a.astype(np.int16) - rgb_b.astype(np.int16)).mean())
                    if mean_diff < still_threshold:
                        img_rgb = rgb_a
                        still_frames += 1
                    else:
                        moving_frames += 1
                        sub_frames = [rgb_a]
                        for s_idx in range(1, samples - 1):
                            t_sub = t_a + (t_b - t_a) * (s_idx / (samples - 1))
                            sub_png = await capture_at(page, t_sub)
                            total_captures += 1
                            sub_frames.append(decode_rgb(sub_png))
                        sub_frames.append(rgb_b)
                        img_rgb, was_cut = blend_linear_light(sub_frames)
                        if was_cut:
                            cut_protected += 1

            Image.fromarray(img_rgb).save(out_dir / f"frame_{frame_idx:06d}.png", compress_level=1)

        await browser.close()

    return {
        "still_frames": still_frames,
        "moving_frames": moving_frames,
        "cut_protected_frames": cut_protected,
        "captures": total_captures,
    }


def _worker_entry(task: tuple) -> dict:
    return asyncio.run(_render_chunk_async(*task))


def render_frames_parallel(
    html_path: Path,
    out_dir: Path,
    width: int,
    height: int,
    duration: float,
    fps: int,
    shutter_deg: float,
    samples: int,
    still_threshold: float,
    workers: int,
) -> dict:
    total_frames = max(1, int(math.ceil(duration * fps)))
    worker_count = max(1, min(workers, total_frames))
    html_uri = html_path.resolve().as_uri()
    t_start = time.time()

    chunks = [list(range(w, total_frames, worker_count)) for w in range(worker_count)]
    tasks = [
        (html_uri, str(out_dir), ch, width, height, duration, fps, shutter_deg, samples, still_threshold)
        for ch in chunks
        if ch
    ]

    if len(tasks) == 1:
        results = [_worker_entry(tasks[0])]
    else:
        with ProcessPoolExecutor(max_workers=len(tasks)) as pool:
            results = list(pool.map(_worker_entry, tasks))

    return {
        "width": width,
        "height": height,
        "fps": fps,
        "duration": duration,
        "workers": len(tasks),
        "frames": total_frames,
        "still_frames": sum(r["still_frames"] for r in results),
        "moving_frames": sum(r["moving_frames"] for r in results),
        "cut_protected_frames": sum(r["cut_protected_frames"] for r in results),
        "captures": sum(r["captures"] for r in results),
        "elapsed_sec": round(time.time() - t_start, 2),
    }


def encode_mp4(frames_dir: Path, out_mp4: Path, fps: int, audio_path: Path | None) -> None:
    ffmpeg = find_ffmpeg()
    cmd = [
        ffmpeg,
        "-y",
        "-framerate",
        str(fps),
        "-i",
        str(frames_dir / "frame_%06d.png"),
    ]
    if audio_path and audio_path.exists():
        cmd.extend(["-i", str(audio_path), "-c:a", "aac", "-b:a", "192k", "-shortest"])
    cmd.extend(
        [
            "-c:v",
            "libx264",
            "-pix_fmt",
            "yuv420p",
            "-crf",
            "18",
            "-preset",
            "medium",
            "-movflags",
            "+faststart",
            str(out_mp4),
        ]
    )
    proc = subprocess.run(cmd, capture_output=True, text=True)
    if proc.returncode != 0:
        raise RuntimeError(f"FFmpeg 封装失败：\n{proc.stderr[-800:]}")


def main() -> None:
    ap = argparse.ArgumentParser(description="IP 视频双画幅多进程逐帧渲染器（支持高速帧动态模糊）")
    ap.add_argument("html", help="包含 window.__seek(t) 的单文件 HTML 路径")
    ap.add_argument("--out", required=True, help="输出 MP4 路径")
    ap.add_argument("--dur", type=float, required=True, help="视频总时长（秒）")
    ap.add_argument("--aspect", choices=["3:4", "16:9"], default="3:4", help="画幅比例（默认 3:4）")
    ap.add_argument("--width", type=int, default=0, help="自定义宽度（覆盖 --aspect）")
    ap.add_argument("--height", type=int, default=0, help="自定义高度（覆盖 --aspect）")
    ap.add_argument("--fps", type=int, default=30, help="帧率（默认 30）")
    ap.add_argument("--workers", type=int, default=default_workers(), help="并发浏览器进程数（默认自动 1–4）")
    ap.add_argument("--shutter", type=float, default=180.0, help="快门角度（默认 180°，0 为关闭动态模糊）")
    ap.add_argument("--samples", type=int, default=5, help="运动帧子采样数（默认 5，建议 4–7）")
    ap.add_argument("--still-threshold", type=float, default=0.35, help="静止帧像素差阈值（默认 0.35）")
    ap.add_argument("--audio", default="", help="可选混音 WAV/M4A 路径")
    args = ap.parse_args()

    html_path = Path(args.html)
    if not html_path.exists():
        sys.exit(f"找不到 HTML 文件：{html_path}")

    default_w, default_h = ASPECT_DIMENSIONS[args.aspect]
    width = args.width if args.width > 0 else default_w
    height = args.height if args.height > 0 else default_h

    out_mp4 = Path(args.out)
    out_mp4.parent.mkdir(parents=True, exist_ok=True)
    audio_path = Path(args.audio) if args.audio else None

    with tempfile.TemporaryDirectory(prefix="ip_video_frames_") as tmp:
        stats = render_frames_parallel(
            html_path=html_path,
            out_dir=Path(tmp),
            width=width,
            height=height,
            duration=args.dur,
            fps=args.fps,
            shutter_deg=args.shutter,
            samples=args.samples,
            still_threshold=args.still_threshold,
            workers=args.workers,
        )
        encode_mp4(Path(tmp), out_mp4, args.fps, audio_path)

    print(
        f"✅ 渲染完成：{out_mp4}（{width}x{height} @ {args.fps}fps，workers={stats['workers']}，"
        f"总帧 {stats['frames']}，运动模糊帧 {stats['moving_frames']}，"
        f"静止跳过 {stats['still_frames']}，硬切保护 {stats['cut_protected_frames']}，"
        f"耗时 {stats['elapsed_sec']}s）"
    )


if __name__ == "__main__":
    main()
