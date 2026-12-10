#!/usr/bin/env python3
"""
纯实拍/录屏视频段 PNGTuber 小人兜底后叠加脚本（avatar_overlay.py）
说明：
  - HTML 动画舞台段优先走 build_video.py render --avatar auto|on（同舞台一次渲染、零二次编码、进联系表防碰撞）；
  - 本脚本仅用于现成官网 MP4 / 纯 FFmpeg 录屏段需要叠加可动小人时复用，与舞台共用 assets/avatar/ 唯一真源与 scripts/avatar_rig.js。
"""
import argparse
import json
import math
import shutil
import struct
import subprocess
import sys
import tempfile
import wave
from pathlib import Path

from playwright.sync_api import sync_playwright

SKILL_DIR = Path(__file__).resolve().parent.parent
AVATAR_ASSETS_DIR = SKILL_DIR / "assets" / "avatar"
AVATAR_RIG_JS = SKILL_DIR / "scripts" / "avatar_rig.js"


def find_bin(name: str) -> str:
    wb = Path(f"/Applications/工作台.app/Contents/Resources/app/resources/bin/{name}")
    if wb.exists():
        return str(wb)
    return shutil.which(name) or f"/opt/homebrew/bin/{name}"


def probe_video(video_path: Path) -> tuple[int, int, float, float]:
    ffprobe = find_bin("ffprobe")
    raw = subprocess.check_output(
        [
            ffprobe,
            "-v",
            "error",
            "-select_streams",
            "v:0",
            "-show_entries",
            "stream=width,height,r_frame_rate:format=duration",
            "-of",
            "json",
            str(video_path),
        ],
        text=True,
    )
    data = json.loads(raw)
    st = data["streams"][0]
    w, h = int(st["width"]), int(st["height"])
    num, den = st["r_frame_rate"].split("/")
    fps = float(num) / max(1.0, float(den))
    dur = float(data["format"]["duration"])
    return w, h, fps, dur


def extract_voice_envelope(wav_path: Path, fps: float = 30.0, max_dur: float | None = None) -> list[float]:
    """提取 48kHz PCM WAV 的归一化音量包络（供同舞台与兜底后叠加共用）。"""
    with wave.open(str(wav_path), "rb") as wf:
        sr = wf.getframerate()
        n_frames = wf.getnframes()
        ch = wf.getnchannels()
        sampwidth = wf.getsampwidth()
        raw = wf.readframes(n_frames)
    if sampwidth != 2:
        raise ValueError(f"仅支持 16-bit PCM WAV，当前 sampwidth={sampwidth}")
    samples = struct.unpack(f"<{n_frames * ch}h", raw)
    if ch > 1:
        samples = samples[::ch]
    dur = n_frames / sr
    if max_dur is not None:
        dur = min(dur, max_dur)
    total_f = max(1, int(round(dur * fps)))
    win = max(1, int(sr / fps))
    rms_list: list[float] = []
    for f in range(total_f):
        st = min(n_frames - 1, int(f * sr / fps))
        ed = min(n_frames, st + win)
        chunk = samples[st:ed]
        rms_list.append(math.sqrt(sum(x * x for x in chunk) / len(chunk)) if chunk else 0.0)
    mx = max(rms_list) or 1.0
    return [round(min(1.0, (v / mx) ** 0.72), 4) for v in rms_list]


def main() -> int:
    ap = argparse.ArgumentParser(description="纯录屏/现成 MP4 小人挂件兜底后叠加脚本")
    ap.add_argument("--video", required=True, help="源视频 MP4 路径")
    ap.add_argument("--voice", required=True, help="人声 16-bit WAV 路径")
    ap.add_argument("--config", required=True, help="avatar_segments.json 路径")
    ap.add_argument("--out", required=True, help="输出带小人 MP4 路径")
    args = ap.parse_args()

    anchors_path = AVATAR_ASSETS_DIR / "anchors.json"
    if not anchors_path.exists() or not AVATAR_RIG_JS.exists():
        print(f"❌ 缺少小人资产或脚本：{anchors_path} / {AVATAR_RIG_JS}", file=sys.stderr)
        return 1

    video_path = Path(args.video).expanduser().resolve()
    voice_path = Path(args.voice).expanduser().resolve()
    cfg_path = Path(args.config).expanduser().resolve()
    out_path = Path(args.out).expanduser().resolve()
    out_path.parent.mkdir(parents=True, exist_ok=True)

    w, h, fps, dur = probe_video(video_path)
    aspect = "3:4" if h > w else "16:9"
    segments = json.loads(cfg_path.read_text(encoding="utf-8"))
    anchors = json.loads(anchors_path.read_text(encoding="utf-8"))
    env = extract_voice_envelope(voice_path, fps=fps, max_dur=dur)

    avatar_cfg = {
        "enabled": True,
        "assetsDir": AVATAR_ASSETS_DIR.resolve().as_uri(),
        "anchors": anchors,
        "fps": fps,
        "env": env,
        "segments": segments,
    }

    with tempfile.TemporaryDirectory(prefix="avatar_ov_") as td:
        td_path = Path(td)
        html_path = td_path / "overlay.html"
        html_path.write_text(
            f"""<!DOCTYPE html><html lang="zh-CN"><head><meta charset="UTF-8" />
<style>*{{margin:0;padding:0;box-sizing:border-box;}}html,body{{width:{w}px;height:{h}px;overflow:hidden;background:transparent!important;}}</style>
</head><body><div id="vp" style="position:relative;width:{w}px;height:{h}px;overflow:hidden;"></div>
<script src="{AVATAR_RIG_JS.resolve().as_uri()}"></script>
<script>
const rig = window.IPAvatarRig.mountAvatar(document.getElementById('vp'), {json.dumps(avatar_cfg, ensure_ascii=False)}, {{aspect:'{aspect}',width:{w},height:{h}}});
window.__seekAvatar = (t) => rig && rig.seek(t);
window.__ready = true;
</script></body></html>""",
            encoding="utf-8",
        )

        ffmpeg = find_bin("ffmpeg")
        ov_mov = td_path / "overlay.mov"
        total_frames = int(round(dur * fps))
        ff_proc = subprocess.Popen(
            [
                ffmpeg,
                "-y",
                "-loglevel",
                "error",
                "-f",
                "image2pipe",
                "-vcodec",
                "png",
                "-r",
                f"{fps:.4f}",
                "-i",
                "-",
                "-c:v",
                "png",
                "-pix_fmt",
                "rgba",
                str(ov_mov),
            ],
            stdin=subprocess.PIPE,
        )
        assert ff_proc.stdin is not None
        with sync_playwright() as pw:
            try:
                browser = pw.chromium.launch()
            except Exception:
                browser = pw.chromium.launch(channel="chrome")
            page = browser.new_page(viewport={"width": w, "height": h}, device_scale_factor=1)
            page.goto(html_path.resolve().as_uri(), wait_until="load")
            page.wait_for_function("() => window.__ready === true", timeout=10000)
            for fi in range(total_frames):
                t = fi / fps
                page.evaluate("(sec) => window.__seekAvatar(sec)", t)
                png_bytes = page.screenshot(type="png", omit_background=True)
                ff_proc.stdin.write(png_bytes)
            browser.close()
        ff_proc.stdin.close()
        ff_proc.wait()
        if ff_proc.returncode != 0:
            print("❌ 透明小人序列编码失败", file=sys.stderr)
            return ff_proc.returncode

        subprocess.run(
            [
                ffmpeg,
                "-y",
                "-loglevel",
                "error",
                "-i",
                str(video_path),
                "-i",
                str(ov_mov),
                "-filter_complex",
                "[0:v][1:v]overlay=0:0:shortest=1[v]",
                "-map",
                "[v]",
                "-map",
                "0:a?",
                "-c:v",
                "libx264",
                "-preset",
                "medium",
                "-crf",
                "18",
                "-pix_fmt",
                "yuv420p",
                "-c:a",
                "copy",
                "-movflags",
                "+faststart",
                str(out_path),
            ],
            check=True,
        )

    print(f"✅ 录屏兜底小人叠加完成：{out_path}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
