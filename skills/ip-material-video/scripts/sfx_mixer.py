#!/usr/bin/env python3
"""
IP 视频标准 SFX 混音器（固化 10 类语义拟真音色 + ±6% 微随机 + 三级轻柔响度 + BGM 自动退让）
用法：
  python3 sfx_mixer.py --events events.json --voice narration.wav --out mix.wav [--bgm /path/to/bgm.wav]
"""
import argparse
import json
import math
import random
import shutil
import struct
import subprocess
import wave
from pathlib import Path

FFMPEG = shutil.which("ffmpeg") or "/opt/homebrew/bin/ffmpeg"
FFPROBE = shutil.which("ffprobe") or "/opt/homebrew/bin/ffprobe"
SR = 48000
VOICE_PRESETS_PATH = Path(__file__).resolve().parent.parent / "assets" / "voice-presets.json"


def load_voice_presets() -> dict:
    return json.loads(VOICE_PRESETS_PATH.read_text(encoding="utf-8"))


def build_voice_chain(profile_name: str, duration: float) -> tuple[str, dict]:
    presets = load_voice_presets()
    profiles = presets.get("profiles") or {}
    if profile_name not in profiles:
        raise ValueError(f"未知音色润色档位: {profile_name}（合法值：{sorted(profiles.keys())}）")
    mixer = profiles[profile_name]["mixer"]
    parts = [f"atrim=0:{duration}", "asetpts=PTS-STARTPTS", f"highpass=f={mixer['highpassHz']}"]
    for band in mixer.get("eq") or []:
        parts.append(f"equalizer=f={band['f']}:t=q:w={band['q']}:g={band['gainDb']}")
    hs = mixer.get("highshelf")
    if hs:
        parts.append(f"highshelf=f={hs['f']}:g={hs['gainDb']}")
    comp = mixer["compressor"]
    parts.append(
        f"acompressor=threshold={comp['thresholdDb']}dB:ratio={comp['ratio']}"
        f":attack={comp['attackMs']}:release={comp['releaseMs']}"
    )
    parts.append(f"volume={mixer.get('voiceGain', 1.3)}")
    return ",".join(parts), mixer["loudnorm"]

# 锁死三级克制响度（严禁随意调大导致刺耳或抢人声）
TIER_AMP = {
    "t1": 0.062,  # 一级轻触微音（-24dB：打字、滴答、轻弹、扫光）
    "t2": 0.098,  # 二级中度交互（-20dB：开关拨片、滑块滑动、双音完成）
    "t3": 0.112,  # 三级切镜与落锤（-19dB：极轻顺滑气流、柔和低频落锤）
}

VALID_SFX = {
    "key_tap", "data_tick", "ui_pop", "switch_toggle", "slider_glide",
    "shimmer_sweep", "toast_ding", "sub_impact", "whoosh_deep", "whoosh_crisp",
}


def _j(rng: random.Random, f: float, p: float = 0.06) -> float:
    return f * rng.uniform(1.0 - p, 1.0 + p)


def synth(name: str, rng: random.Random, amp: float) -> list[float]:
    if name == "key_tap":
        dur, f = 0.05, _j(rng, 2250.0, 0.08)
        return [
            (0.5 * rng.uniform(-1, 1) * math.exp(-(i / SR) * 190) + 0.5 * math.sin(2 * math.pi * f * (i / SR)))
            * math.exp(-(i / SR) * 105) * (1 - math.exp(-(i / SR) * 2500)) * amp
            for i in range(int(SR * dur))
        ]
    if name == "data_tick":
        dur, f = 0.04, _j(rng, 2550.0, 0.07)
        return [
            math.sin(2 * math.pi * f * (i / SR)) * math.exp(-(i / SR) * 120.0)
            * (1 - math.exp(-(i / SR) * 2400.0)) * amp
            for i in range(int(SR * dur))
        ]
    if name == "ui_pop":
        dur, f0, f1 = 0.095, _j(rng, 520.0), _j(rng, 1080.0)
        out, ph = [], 0.0
        for i in range(int(SR * dur)):
            t = i / SR
            ph += 2 * math.pi * (f0 + (f1 - f0) * (1 - math.exp(-(t / dur) * 6.0))) / SR
            out.append(math.sin(ph) * math.exp(-t * 30.0) * (1 - math.exp(-t * 950.0)) * amp)
        return out
    if name == "switch_toggle":
        dur, f1, f2 = 0.09, _j(rng, 1380.0), _j(rng, 1980.0)
        out = []
        for i in range(int(SR * dur)):
            t = i / SR
            s1 = math.sin(2 * math.pi * f1 * t) * math.exp(-t * 85.0)
            s2 = (math.sin(2 * math.pi * f2 * (t - 0.022)) * math.exp(-(t - 0.022) * 95.0)) if t >= 0.022 else 0.0
            out.append((0.55 * s1 + 0.65 * s2) * amp)
        return out
    if name == "slider_glide":
        dur, out, lp = 0.42, [], 0.0
        for i in range(int(SR * dur)):
            t = i / SR
            p = t / dur
            lp += (0.035 + 0.11 * math.sin(math.pi * p)) * (rng.uniform(-1, 1) - lp)
            out.append(lp * (math.sin(math.pi * p) ** 1.4) * amp)
        return out
    if name == "shimmer_sweep":
        dur, f = 0.42, _j(rng, 1046.5)
        out = []
        for i in range(int(SR * dur)):
            t = i / SR
            p = t / dur
            env = (math.sin(math.pi * p) ** 1.5) * math.exp(-t * 2.4)
            out.append((0.55 * math.sin(2 * math.pi * f * t) + 0.30 * math.sin(2 * math.pi * f * 1.5 * t)) * env * amp)
        return out
    if name == "toast_ding":
        dur, f1, f2 = 0.52, _j(rng, 784.0, 0.02), _j(rng, 1174.7, 0.02)
        out = []
        for i in range(int(SR * dur)):
            t = i / SR
            s1 = math.sin(2 * math.pi * f1 * t) * math.exp(-t * 8.0)
            s2 = (math.sin(2 * math.pi * f2 * (t - 0.085)) * math.exp(-(t - 0.085) * 6.5)) if t >= 0.085 else 0.0
            out.append((0.55 * s1 + 0.65 * s2) * (1 - math.exp(-t * 500.0)) * amp)
        return out
    if name == "sub_impact":
        dur, out, ph = 0.38, [], 0.0
        for i in range(int(SR * dur)):
            t = i / SR
            ph += 2 * math.pi * (118.0 * math.exp(-t * 7.5) + 46.0) / SR
            out.append(math.sin(ph) * math.exp(-t * 9.0) * (1 - math.exp(-t * 320.0)) * amp)
        return out
    if name == "whoosh_deep":
        dur, out, lp = 0.30, [], 0.0
        for i in range(int(SR * dur)):
            t = i / SR
            p = t / dur
            lp += (0.014 + 0.055 * math.sin(math.pi * p)) * (rng.uniform(-1, 1) - lp)
            out.append(lp * (math.sin(math.pi * p) ** 1.8) * amp)
        return out
    # whoosh_crisp
    dur, out, lp = 0.22, [], 0.0
    for i in range(int(SR * dur)):
        t = i / SR
        p = t / dur
        lp += (0.045 + 0.12 * math.sin(math.pi * p)) * (rng.uniform(-1, 1) - lp)
        out.append(lp * (math.sin(math.pi * p) ** 1.6) * amp)
    return out


def resolve_bgm(explicit: str | None) -> Path:
    if explicit:
        p = Path(explicit).expanduser()
        if p.exists():
            return p
        raise FileNotFoundError(f"指定的 BGM 不存在: {p}")
    user_dir = Path.home() / "Library/Application Support/融景/music"
    if user_dir.exists():
        for ext in ("*.wav", "*.mp3", "*.m4a"):
            found = sorted(user_dir.glob(ext))
            if found:
                return found[0]
    default_bgm = Path(__file__).resolve().parent.parent / "assets/narrative-reference/audio/music.wav"
    if default_bgm.exists():
        return default_bgm
    fallback = Path.home() / "workbench/skills/ip-material-video/assets/narrative-reference/audio/music.wav"
    if fallback.exists():
        return fallback
    raise FileNotFoundError("未找到可用 BGM，请通过 --bgm 指定或在 融景/music 放入配乐。")


def probe_duration(path: Path) -> float:
    out = subprocess.check_output(
        [FFPROBE, "-v", "error", "-show_entries", "format=duration",
         "-of", "default=noprint_wrappers=1:nokey=1", str(path)],
        text=True,
    ).strip()
    return float(out)


def main():
    presets = load_voice_presets()
    default_profile = presets.get("defaultProfile", "longform")
    valid_profiles = sorted((presets.get("profiles") or {}).keys())

    ap = argparse.ArgumentParser(description="IP 视频标准 SFX 混音器（播客暖声润色 + 三级轻柔响度 + BGM 自动退让）")
    ap.add_argument("--events", required=True, help="events.json 路径")
    ap.add_argument("--voice", required=True, help="连贯人声音频路径")
    ap.add_argument("--out", required=True, help="输出混音 wav 路径")
    ap.add_argument("--bgm", default=None, help="可选，显式指定 BGM 文件")
    ap.add_argument(
        "--voice-profile",
        default=default_profile,
        choices=valid_profiles,
        help=f"人声润色档位（唯一真源 assets/voice-presets.json，默认 {default_profile}）",
    )
    ap.add_argument("--seed", type=int, default=20261126, help="随机种子（保证可复现）")
    args = ap.parse_args()

    data = json.loads(Path(args.events).read_text(encoding="utf-8"))
    voice_path = Path(args.voice)
    out_path = Path(args.out)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    duration = float(data.get("duration") or probe_duration(voice_path))
    bgm_path = resolve_bgm(args.bgm)

    rng = random.Random(args.seed)
    sfx_buf = [0.0] * int(SR * (duration + 0.5))
    placed = 0
    for ev in data.get("events", []):
        sfx_name = ev.get("sfx")
        if not sfx_name:
            continue
        if sfx_name not in VALID_SFX:
            raise ValueError(f"未知 SFX 名称: {sfx_name}（合法值：{sorted(VALID_SFX)}）")
        tier = ev.get("tier", "t1")
        if tier not in TIER_AMP:
            raise ValueError(f"未知响度档位: {tier}（合法值：t1 / t2 / t3）")
        sig = synth(sfx_name, rng, TIER_AMP[tier])
        off = int(float(ev["t"]) * SR)
        for i, v in enumerate(sig):
            if 0 <= off + i < len(sfx_buf):
                sfx_buf[off + i] = max(-0.98, min(0.98, sfx_buf[off + i] + v))
        placed += 1

    sfx_tmp = out_path.with_suffix(".sfx.wav")
    with wave.open(str(sfx_tmp), "wb") as wf:
        wf.setnchannels(2)
        wf.setsampwidth(2)
        wf.setframerate(SR)
        frames = bytearray()
        for s in sfx_buf[: int(SR * duration)]:
            iv = int(max(-1.0, min(1.0, s)) * 32767)
            frames += struct.pack("<hh", iv, iv)
        wf.writeframes(frames)

    fade_out_st = max(0.0, duration - 1.5)
    voice_chain, ln = build_voice_chain(args.voice_profile, duration)
    fc = (
        f"[0:a]{voice_chain},asplit=2[vo][vo_sc];"
        f"[1:a]aloop=loop=-1:size=4000000,atrim=0:{duration},asetpts=PTS-STARTPTS,"
        f"volume=0.17,afade=t=in:st=0:d=0.6,afade=t=out:st={fade_out_st}:d=1.4[bgm];"
        f"[bgm][vo_sc]sidechaincompress=threshold=0.024:ratio=6:attack=18:release=260[bgm_d];"
        f"[vo][bgm_d][2:a]amix=inputs=3:duration=first:dropout_transition=0:normalize=0,"
        f"loudnorm=I={ln['I']}:TP={ln['TP']}:LRA={ln['LRA']}[out]"
    )
    subprocess.run(
        [
            FFMPEG, "-y", "-v", "error",
            "-i", str(voice_path), "-i", str(bgm_path), "-i", str(sfx_tmp),
            "-filter_complex", fc, "-map", "[out]",
            "-t", str(duration), "-ar", str(SR), "-ac", "2", str(out_path),
        ],
        check=True,
    )
    print(f"OK: {out_path} ({duration:.2f}s, voice_profile={args.voice_profile}, sfx_count={placed}, bgm={bgm_path.name})")


if __name__ == "__main__":
    main()
