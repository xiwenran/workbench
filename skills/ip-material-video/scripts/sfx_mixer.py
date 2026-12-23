#!/usr/bin/env python3
"""
IP 视频多皮肤程序化 SFX 混音器（skins.json 唯一真源派生音色 + 14 类语义动作 + 显式 custom:<名> 采样/现场生成 + 默认纯配音无 BGM）
用法：
  python3 sfx_mixer.py --events events.json --voice narration.wav --out mix.wav [--bgm /path/to/bgm.wav] [--skin warm-cream]
"""
from __future__ import annotations

import argparse
import hashlib
import json
import math
import random
import re
import shutil
import subprocess
import sys
import wave
from collections import Counter
from pathlib import Path

import numpy as np

SKILL_DIR = Path(__file__).resolve().parent.parent
SKINS_JSON_PATH = SKILL_DIR / "assets" / "skins" / "skins.json"
PUBLIC_SFX_DIR = SKILL_DIR / "assets" / "sfx"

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

# 锁死三级克制电影拟音响度（较旧版下调约 38%，并配合说话期 -6dB 自动退让，只做细腻阻尼点缀绝不抢人声）
TIER_AMP = {
    "t1": 0.042,  # 一级轻触微音（轻敲、滴答、荧光笔轻划、光学滑轨微推）
    "t2": 0.064,  # 二级中度交互（开关拨片、双音、报错、撕标签、适度转场）
    "t3": 0.078,  # 三级重点落锤（高潮穿镜、低频落锤、实体盖红章）
}

# 14 类现役语义动作（兼容原有 10 类 + 4 类现役有画面主人的新动作）
VALID_SFX = {
    "key_tap",
    "data_tick",
    "ui_pop",
    "switch_toggle",
    "slider_glide",
    "shimmer_sweep",
    "toast_ding",
    "sub_impact",
    "whoosh_deep",
    "whoosh_crisp",
    "stamp_thud",
    "marker_stroke",
    "error_buzz",
    "peel_zip",
}

# 额外仅供 sfx_forge.py 命名底模调用的扩展安全配方
FORGE_EXTRA_BASES = {
    "typewriter_bell",
    "camera_shutter",
    "paper_flip",
    "tension_riser",
}

ALL_SYNTH_BASES = VALID_SFX | FORGE_EXTRA_BASES
CUSTOM_SFX_RE = re.compile(r"^custom:([a-z0-9][a-z0-9_-]{0,47})$")

DEFAULT_SFX_PROFILE = {
    "id": "warm-paper",
    "label": "暖纸实体",
    "timbre": "warm",
    "pitchMul": 0.96,
    "brightness": 0.56,
    "noiseMix": 0.24,
    "decayMul": 1.0,
}

_SKINS_CACHE: dict | None = None


def _load_skins_raw() -> dict:
    global _SKINS_CACHE
    if _SKINS_CACHE is None:
        if SKINS_JSON_PATH.exists():
            _SKINS_CACHE = json.loads(SKINS_JSON_PATH.read_text(encoding="utf-8"))
        else:
            _SKINS_CACHE = {"skins": {}}
    return _SKINS_CACHE


def get_skin_sfx_profile(skin_id: str | None) -> dict:
    """从唯一真源 assets/skins/skins.json 读取皮肤对应的音色配置。"""
    raw = _load_skins_raw()
    skins = raw.get("skins") or {}
    if skin_id and skin_id in skins:
        prof = skins[skin_id].get("sfxProfile")
        if isinstance(prof, dict):
            out = dict(DEFAULT_SFX_PROFILE)
            out.update(prof)
            out["skin"] = skin_id
            return out
    out = dict(DEFAULT_SFX_PROFILE)
    out["skin"] = skin_id or "default"
    return out


def compute_deterministic_seed(plan: dict) -> int:
    """按剧本关键内容生成可复现种子（必须写入 sfx-events-*.json 锁定同片复现）。"""
    parts = [
        str(plan.get("skin") or ""),
        str(plan.get("title") or ""),
        str(len(plan.get("beats") or [])),
    ]
    for b in (plan.get("beats") or [])[:4]:
        if isinstance(b, dict):
            parts.append(str(b.get("id") or ""))
            parts.append(str(b.get("kind") or ""))
            parts.append(str(b.get("title") or ""))
    digest = hashlib.sha256("|".join(parts).encode("utf-8")).digest()
    return int.from_bytes(digest[:4], "big") % 900_000_000 + 100_000_000


def variant_for_beat(beat_id: str | None, sfx_name: str, index: int = 0) -> int:
    """按拍点 ID 稳定映射 0/1/2 三档包络变体，兼顾差异与可复现。"""
    key = f"{beat_id or 'b'}::{sfx_name}::{index}"
    return hashlib.md5(key.encode("utf-8")).digest()[0] % 3


def _j(rng: random.Random, val: float, pct: float = 0.05) -> float:
    return val * rng.uniform(1.0 - pct, 1.0 + pct)


def _rng_normal(rng: random.Random, n: int) -> np.ndarray:
    seed_i = rng.randrange(0, 2**32 - 1)
    return np.random.default_rng(seed_i).standard_normal(n).astype(np.float64)


def _dc_remove(x: np.ndarray) -> np.ndarray:
    if x.size == 0:
        return x
    return x - float(np.mean(x))


def _fade_edges(x: np.ndarray, attack_ms: float = 2.0, release_ms: float = 12.0) -> np.ndarray:
    n = x.size
    if n < 8:
        return x
    out = x.copy()
    na = min(n // 3, max(1, int(SR * attack_ms / 1000.0)))
    nr = min(n // 2, max(1, int(SR * release_ms / 1000.0)))
    if na > 1:
        out[:na] *= 0.5 * (1.0 - np.cos(np.pi * np.linspace(0.0, 1.0, na)))
    if nr > 1:
        out[-nr:] *= 0.5 * (1.0 + np.cos(np.pi * np.linspace(0.0, 1.0, nr)))
    return out


def _fft_bandpass(x: np.ndarray, low_hz: float, high_hz: float, tilt: float = 0.0) -> np.ndarray:
    """纯 numpy 频域带通 + 亮度倾斜，零相位振铃、无慢循环。"""
    n = x.size
    if n < 16:
        return x
    freqs = np.fft.rfftfreq(n, 1.0 / SR)
    spec = np.fft.rfft(x)
    lo = max(20.0, low_hz)
    hi = min(SR * 0.46, max(lo + 80.0, high_hz))
    # 柔滑滚降带通曲线
    hp = 1.0 / (1.0 + (lo / np.maximum(freqs, 1.0)) ** 4)
    lp = 1.0 / (1.0 + (freqs / hi) ** 4)
    mask = hp * lp
    mask[0] = 0.0
    if abs(tilt) > 1e-4:
        mask *= np.power(np.maximum(freqs, 100.0) / 1000.0, tilt)
    return np.fft.irfft(spec * mask, n=n)


def _swept_noise(
    rng: random.Random,
    dur: float,
    f_start: float,
    f_peak: float,
    f_end: float,
    bw_ratio: float = 0.65,
    env_power: float = 1.5,
) -> np.ndarray:
    """分块交叉淡化的扫频带通噪声，实现真正丝滑的气流与摩擦感。"""
    n = max(64, int(SR * dur))
    raw = _rng_normal(rng, n)
    t = np.linspace(0.0, 1.0, n)
    # 三层固定带通按时间权重平滑过渡，无杂音且毫秒级向量化
    lo_band = _fft_bandpass(raw, max(60.0, f_start * (1.0 - bw_ratio * 0.5)), f_start * (1.0 + bw_ratio))
    mid_band = _fft_bandpass(raw, max(120.0, f_peak * (1.0 - bw_ratio * 0.45)), f_peak * (1.0 + bw_ratio))
    hi_band = _fft_bandpass(raw, max(120.0, f_end * (1.0 - bw_ratio * 0.5)), f_end * (1.0 + bw_ratio))

    w_lo = np.maximum(0.0, 1.0 - t * 2.0) ** 1.3
    w_mid = np.sin(np.pi * t) ** 1.2
    w_hi = np.maximum(0.0, t * 2.0 - 1.0) ** 1.3
    sig = lo_band * w_lo + mid_band * w_mid + hi_band * w_hi
    env = np.sin(np.pi * t) ** env_power
    sig = sig * env
    peak = float(np.max(np.abs(sig))) if sig.size else 0.0
    return (sig / peak) if peak > 1e-6 else sig


def _harmonic_tone(
    t: np.ndarray,
    f0: float,
    timbre: str,
    brightness: float,
    decay_rate: float,
) -> np.ndarray:
    """按皮肤材质生成多谐波/FM 音色，告别干瘪单正弦波。"""
    b = max(0.10, min(0.95, brightness))
    env1 = np.exp(-t * decay_rate)
    if timbre == "glass":
        # 清透玻璃：基频 + 2.76x 钟片泛音 + 5.4x 极短晶亮
        s = (
            0.68 * np.sin(2.0 * np.pi * f0 * t) * env1
            + (0.28 * b) * np.sin(2.0 * np.pi * (f0 * 2.756) * t) * np.exp(-t * decay_rate * 1.9)
            + (0.14 * b) * np.sin(2.0 * np.pi * (f0 * 5.404) * t) * np.exp(-t * decay_rate * 3.2)
        )
    elif timbre == "wood":
        # 极简木琴：圆润基频 + 3.98x 马林巴泛音
        s = (
            0.78 * np.sin(2.0 * np.pi * f0 * t) * env1
            + (0.24 * b) * np.sin(2.0 * np.pi * (f0 * 3.98) * t) * np.exp(-t * decay_rate * 2.8)
            + 0.12 * np.sin(2.0 * np.pi * (f0 * 2.0) * t) * np.exp(-t * decay_rate * 3.5)
        )
    elif timbre == "velvet":
        # 丝绒电钢：温润基频 + 二/三次泛音 + 柔和微颤
        vib = 1.0 + 0.004 * np.sin(2.0 * np.pi * 5.2 * t)
        ph = 2.0 * np.pi * f0 * np.cumsum(vib) / SR
        s = (
            0.72 * np.sin(ph) * env1
            + (0.26 * b) * np.sin(2.0 * ph) * np.exp(-t * decay_rate * 1.6)
            + (0.12 * b) * np.sin(3.0 * ph) * np.exp(-t * decay_rate * 2.6)
        )
    elif timbre == "cyber":
        # 赛博 FM 合成器：轻微相位调制制造科技金属光泽
        mod_idx = (0.45 + 1.15 * b) * np.exp(-t * decay_rate * 2.2)
        mod = np.sin(2.0 * np.pi * (f0 * 2.0) * t)
        s = (
            0.74 * np.sin(2.0 * np.pi * f0 * t + mod_idx * mod) * env1
            + (0.22 * b) * np.sin(2.0 * np.pi * (f0 * 1.5) * t) * np.exp(-t * decay_rate * 1.8)
        )
    elif timbre == "crisp":
        # 锐利机械：快速高频起音 + 紧实泛音
        s = (
            0.66 * np.sin(2.0 * np.pi * f0 * t) * env1
            + (0.30 * b) * np.sin(2.0 * np.pi * (f0 * 2.41) * t) * np.exp(-t * decay_rate * 2.4)
            + (0.18 * b) * np.sin(2.0 * np.pi * (f0 * 4.18) * t) * np.exp(-t * decay_rate * 4.0)
        )
    elif timbre == "pop":
        # 轻快弹跳：微上扬音高 + 圆润二倍泛音
        ph = 2.0 * np.pi * f0 * (t + 0.012 * (1.0 - np.exp(-t * 45.0)))
        s = (
            0.76 * np.sin(ph) * env1
            + (0.24 * b) * np.sin(2.0 * ph) * np.exp(-t * decay_rate * 1.7)
        )
    else:
        # warm（暖纸实体）：柔和偶次泛音 + 轻暖饱和
        s = (
            0.76 * np.sin(2.0 * np.pi * f0 * t) * env1
            + (0.22 * b) * np.sin(2.0 * np.pi * (f0 * 2.0) * t) * np.exp(-t * decay_rate * 2.0)
            + (0.09 * b) * np.sin(2.0 * np.pi * (f0 * 3.0) * t) * np.exp(-t * decay_rate * 3.2)
        )
        s = np.tanh(s * 1.15) / math.tanh(1.15)
    return s


def _add_early_room(x: np.ndarray, wet: float = 0.12, delay_ms: float = 11.5) -> np.ndarray:
    """极轻早反射空间感，消除干瘪贴耳的塑料电子感。"""
    if wet <= 0.01 or x.size < 64:
        return x
    d1 = max(16, int(SR * delay_ms / 1000.0))
    d2 = max(32, int(SR * (delay_ms * 1.73) / 1000.0))
    pad = np.zeros(x.size + d2, dtype=np.float64)
    pad[: x.size] += x
    pad[d1 : d1 + x.size] += x * (wet * 0.65)
    pad[d2 : d2 + x.size] += _fft_bandpass(x, 220.0, 4200.0) * (wet * 0.42)
    return pad


def _normalize_to_amp(x: np.ndarray, amp: float) -> np.ndarray:
    x = _dc_remove(x)
    x = _fade_edges(x, attack_ms=1.5, release_ms=10.0)
    peak = float(np.max(np.abs(x))) if x.size else 0.0
    if peak < 1e-7:
        return np.zeros_like(x)
    return (x / peak) * amp


def synth_np(
    name: str,
    rng: random.Random,
    amp: float,
    profile: dict | None = None,
    variant: int = 0,
    dur_mul: float = 1.0,
) -> np.ndarray:
    """核心多皮肤矢量合成函数（返回 48kHz 单声道 float64 数组）。"""
    if name not in ALL_SYNTH_BASES:
        raise ValueError(f"未知合成底模: {name}（合法值：{sorted(ALL_SYNTH_BASES)}）")

    prof = dict(DEFAULT_SFX_PROFILE)
    if isinstance(profile, dict):
        prof.update(profile)

    timbre = str(prof.get("timbre", "warm"))
    pitch_mul = max(0.65, min(1.50, float(prof.get("pitchMul", 1.0))))
    bright = max(0.10, min(0.95, float(prof.get("brightness", 0.56))))
    noise_mix = max(0.05, min(0.65, float(prof.get("noiseMix", 0.24))))
    decay_mul = max(0.60, min(1.80, float(prof.get("decayMul", 1.0)) * float(dur_mul)))
    v = int(variant) % 3
    v_pitch = (0.96, 1.0, 1.055)[v]
    pm = pitch_mul * v_pitch

    if name == "key_tap":
        dur = 0.058 * decay_mul
        n = max(64, int(SR * dur))
        t = np.arange(n) / SR
        f0 = _j(rng, 1650.0 * pm, 0.06)
        click_n = _fft_bandpass(_rng_normal(rng, n), 1400.0 * pm, 5800.0 * (0.6 + 0.6 * bright))
        click = click_n * np.exp(-t * (185.0 / decay_mul))
        body = _harmonic_tone(t, f0 * 0.42, timbre, bright, 95.0 / decay_mul)
        sig = (0.55 + 0.45 * noise_mix) * click + 0.55 * body
        return _normalize_to_amp(sig, amp)

    if name == "data_tick":
        dur = 0.052 * decay_mul
        n = max(64, int(SR * dur))
        t = np.arange(n) / SR
        f0 = _j(rng, (1920.0, 2180.0, 2420.0)[v] * pitch_mul, 0.04)
        tone = _harmonic_tone(t, f0, timbre, bright, 105.0 / decay_mul)
        tick = _fft_bandpass(_rng_normal(rng, n), 2400.0, 7200.0) * np.exp(-t * 260.0)
        sig = tone + (0.22 * noise_mix) * tick
        return _normalize_to_amp(_add_early_room(sig, 0.08, 8.0), amp)

    if name == "ui_pop":
        dur = 0.115 * decay_mul
        n = max(64, int(SR * dur))
        t = np.arange(n) / SR
        f0 = _j(rng, 440.0 * pm, 0.05)
        f1 = _j(rng, (980.0, 1120.0, 880.0)[v] * pm, 0.05)
        freq_curve = f0 + (f1 - f0) * (1.0 - np.exp(-(t / max(dur, 1e-3)) * 7.2))
        ph = 2.0 * np.pi * np.cumsum(freq_curve) / SR
        env = np.exp(-t * (28.0 / decay_mul)) * (1.0 - np.exp(-t * 950.0))
        sig = 0.78 * np.sin(ph) * env + (0.24 * bright) * np.sin(2.0 * ph) * np.exp(-t * (52.0 / decay_mul))
        if timbre in ("warm", "crisp"):
            tap = _fft_bandpass(_rng_normal(rng, n), 900.0, 3400.0) * np.exp(-t * 220.0)
            sig = sig + 0.18 * noise_mix * tap
        return _normalize_to_amp(_add_early_room(sig, 0.12, 10.0), amp)

    if name == "switch_toggle":
        dur = 0.105 * decay_mul
        n = max(64, int(SR * dur))
        t = np.arange(n) / SR
        gap = (0.020, 0.024, 0.017)[v]
        f1 = _j(rng, 1180.0 * pm, 0.04)
        f2 = _j(rng, 1760.0 * pm, 0.04)
        s1 = _harmonic_tone(t, f1, timbre, bright, 82.0 / decay_mul)
        t2 = np.maximum(0.0, t - gap)
        m2 = (t >= gap).astype(np.float64)
        s2 = _harmonic_tone(t2, f2, timbre, bright, 90.0 / decay_mul) * m2
        click = _fft_bandpass(_rng_normal(rng, n), 1600.0, 5600.0) * (
            np.exp(-t * 240.0) * 0.6 + np.exp(-t2 * 260.0) * m2 * 0.7
        )
        sig = 0.52 * s1 + 0.65 * s2 + 0.30 * noise_mix * click
        return _normalize_to_amp(_add_early_room(sig, 0.09, 9.0), amp)

    if name == "slider_glide":
        dur = 0.38 * decay_mul
        sig = _swept_noise(
            rng,
            dur,
            f_start=320.0 * pm,
            f_peak=(1450.0 + 950.0 * bright) * pm,
            f_end=680.0 * pm,
            bw_ratio=0.55,
            env_power=1.35,
        )
        n = sig.size
        t = np.arange(n) / SR
        hum_f = np.linspace(380.0 * pm, 760.0 * pm, n)
        hum = np.sin(2.0 * np.pi * np.cumsum(hum_f) / SR) * (np.sin(np.pi * t / dur) ** 1.6) * 0.22
        return _normalize_to_amp(sig + hum, amp)

    if name == "shimmer_sweep":
        dur = 0.44 * decay_mul
        n = max(64, int(SR * dur))
        t = np.arange(n) / SR
        p = t / dur
        f0 = _j(rng, (880.0, 1046.5, 987.8)[v] * pitch_mul, 0.025)
        env = (np.sin(np.pi * p) ** 1.45) * np.exp(-t * (2.2 / decay_mul))
        chord = (
            0.55 * _harmonic_tone(t, f0, timbre, bright, 3.0 / decay_mul)
            + 0.34 * _harmonic_tone(t, f0 * 1.5, timbre, bright, 3.8 / decay_mul)
            + 0.22 * _harmonic_tone(t, f0 * 2.0, timbre, bright, 4.5 / decay_mul)
        ) * env
        air = _swept_noise(rng, dur, 1200.0, 3600.0 * (0.7 + 0.4 * bright), 2000.0, bw_ratio=0.6) * 0.22
        return _normalize_to_amp(_add_early_room(chord + air, 0.16, 14.0), amp)

    if name == "toast_ding":
        dur = 0.50 * decay_mul
        n = max(64, int(SR * dur))
        t = np.arange(n) / SR
        intervals = ((784.0, 1174.7), (659.3, 987.8), (740.0, 1108.7))
        base_f1, base_f2 = intervals[v]
        f1 = _j(rng, base_f1 * pitch_mul, 0.015)
        f2 = _j(rng, base_f2 * pitch_mul, 0.015)
        gap = 0.082 * min(1.15, decay_mul)
        s1 = _harmonic_tone(t, f1, timbre, bright, 7.8 / decay_mul)
        t2 = np.maximum(0.0, t - gap)
        m2 = (t >= gap).astype(np.float64)
        s2 = _harmonic_tone(t2, f2, timbre, bright, 6.4 / decay_mul) * m2
        sig = 0.56 * s1 + 0.72 * s2
        return _normalize_to_amp(_add_early_room(sig, 0.16, 13.0), amp)

    if name == "sub_impact":
        dur = 0.36 * decay_mul
        n = max(64, int(SR * dur))
        t = np.arange(n) / SR
        f_drop = (128.0 * np.exp(-t * 9.5) + 46.0) * (0.94 + 0.12 * (pitch_mul - 0.9))
        ph = 2.0 * np.pi * np.cumsum(f_drop) / SR
        sub = np.sin(ph) * np.exp(-t * (8.2 / decay_mul))
        # 中频击打瞬态，确保手机小扬声器也能清晰听出落点
        punch = np.sin(2.0 * np.pi * (240.0 * pm) * t) * np.exp(-t * 58.0) * 0.34
        thump_n = _fft_bandpass(_rng_normal(rng, n), 120.0, 950.0) * np.exp(-t * 48.0) * (0.28 + 0.3 * noise_mix)
        sig = np.tanh((sub + punch + thump_n) * 1.2)
        return _normalize_to_amp(sig, amp)

    if name == "whoosh_deep":
        dur = 0.32 * decay_mul
        sig = _swept_noise(
            rng,
            dur,
            f_start=180.0 * pm,
            f_peak=(680.0 + 380.0 * bright) * pm,
            f_end=240.0 * pm,
            bw_ratio=0.72,
            env_power=1.75,
        )
        n = sig.size
        t = np.arange(n) / SR
        sub = np.sin(2.0 * np.pi * np.cumsum(np.linspace(110.0, 62.0, n)) / SR) * (np.sin(np.pi * t / dur) ** 2.0) * 0.22
        return _normalize_to_amp(sig + sub, amp)

    if name == "whoosh_crisp":
        dur = 0.21 * decay_mul
        sig = _swept_noise(
            rng,
            dur,
            f_start=420.0 * pm,
            f_peak=(1650.0 + 1100.0 * bright) * pm,
            f_end=720.0 * pm,
            bw_ratio=0.62,
            env_power=1.55,
        )
        return _normalize_to_amp(sig, amp)

    if name == "stamp_thud":
        # 实体盖红章/定论落印：木柄接触纸面瞬态 + 紧实桌面低频闷响
        dur = 0.24 * decay_mul
        n = max(64, int(SR * dur))
        t = np.arange(n) / SR
        f_thud = (155.0 * np.exp(-t * 18.0) + 64.0) * (0.95 + 0.1 * (pm - 1.0))
        thud = np.sin(2.0 * np.pi * np.cumsum(f_thud) / SR) * np.exp(-t * (16.0 / decay_mul))
        wood_hit = _harmonic_tone(t, 420.0 * pm, "wood", max(0.35, bright * 0.8), 46.0 / decay_mul) * 0.45
        paper_slap = _fft_bandpass(_rng_normal(rng, n), 450.0, 3200.0) * np.exp(-t * 85.0) * 0.55
        sig = np.tanh((0.85 * thud + wood_hit + paper_slap) * 1.25)
        return _normalize_to_amp(_add_early_room(sig, 0.10, 9.0), amp)

    if name == "marker_stroke":
        # 马克笔/荧光笔划过纸面：细腻带通沙沙摩擦 + 微微起落笔压感
        dur = (0.24, 0.29, 0.21)[v] * decay_mul
        n = max(64, int(SR * dur))
        t = np.arange(n) / SR
        p = t / dur
        grain = _swept_noise(
            rng,
            dur,
            f_start=950.0 * pm,
            f_peak=(2300.0 + 900.0 * bright) * pm,
            f_end=1500.0 * pm,
            bw_ratio=0.58,
            env_power=1.15,
        )
        # 模拟纸纤维细微起伏纹理
        texture = 0.78 + 0.22 * np.sin(2.0 * np.pi * _j(rng, 28.0, 0.15) * t)
        tip_in = _fft_bandpass(_rng_normal(rng, n), 1600.0, 4800.0) * np.exp(-t * 140.0) * 0.28
        sig = grain * texture * (0.85 + 0.15 * np.sin(np.pi * p)) + tip_in
        return _normalize_to_amp(sig, amp)

    if name == "error_buzz":
        # 复古克制报错双降音（不刺耳但一听就是踩坑/警告）
        dur = 0.28 * decay_mul
        n = max(64, int(SR * dur))
        t = np.arange(n) / SR
        gap = 0.095 * min(1.15, decay_mul)
        f1 = _j(rng, 370.0 * pitch_mul, 0.02)
        f2 = _j(rng, 277.2 * pitch_mul, 0.02)  # 下行纯四度/小三度警示感
        s1 = (
            0.70 * np.sin(2.0 * np.pi * f1 * t)
            + 0.24 * np.sin(2.0 * np.pi * f1 * 2.0 * t)
            + 0.10 * np.sin(2.0 * np.pi * f1 * 3.0 * t)
        ) * np.exp(-t * (18.0 / decay_mul))
        t2 = np.maximum(0.0, t - gap)
        m2 = (t >= gap).astype(np.float64)
        s2 = (
            0.72 * np.sin(2.0 * np.pi * f2 * t2)
            + 0.26 * np.sin(2.0 * np.pi * f2 * 2.0 * t2)
            + 0.11 * np.sin(2.0 * np.pi * f2 * 3.0 * t2)
        ) * np.exp(-t2 * (14.0 / decay_mul)) * m2
        sig = _fft_bandpass(s1 + s2, 160.0, 2600.0 + 1200.0 * bright)
        return _normalize_to_amp(sig, amp)

    if name == "peel_zip":
        # 撕标签/揭秘：短促起撕 + 快速拉升的干脆纸/胶带剥离扫频
        dur = 0.26 * decay_mul
        n = max(64, int(SR * dur))
        t = np.arange(n) / SR
        zip_n = _swept_noise(
            rng,
            dur,
            f_start=650.0 * pm,
            f_peak=2600.0 * pm,
            f_end=4400.0 * (0.75 + 0.35 * bright),
            bw_ratio=0.52,
            env_power=1.2,
        )
        # 快速微脉冲调制制造“嘶啦”撕裂颗粒感
        rate = np.linspace(38.0, 82.0, n)
        rip = 0.65 + 0.35 * np.sin(2.0 * np.pi * np.cumsum(rate) / SR)
        tail_pop = np.sin(2.0 * np.pi * (920.0 * pm) * np.maximum(0.0, t - dur * 0.72)) * (
            t >= dur * 0.72
        ) * np.exp(-np.maximum(0.0, t - dur * 0.72) * 55.0) * 0.35
        return _normalize_to_amp(zip_n * rip + tail_pop, amp)

    # --- 以下 4 类为 sfx_forge.py 扩展命名底模 ---
    if name == "typewriter_bell":
        dur = 0.56 * decay_mul
        n = max(64, int(SR * dur))
        t = np.arange(n) / SR
        f0 = _j(rng, 2093.0 * pm, 0.02)
        bell = (
            0.64 * np.sin(2.0 * np.pi * f0 * t) * np.exp(-t * (5.2 / decay_mul))
            + 0.28 * np.sin(2.0 * np.pi * (f0 * 2.756) * t) * np.exp(-t * (11.0 / decay_mul))
            + 0.14 * np.sin(2.0 * np.pi * (f0 * 4.07) * t) * np.exp(-t * (18.0 / decay_mul))
        )
        hammer = _fft_bandpass(_rng_normal(rng, n), 1800.0, 6200.0) * np.exp(-t * 240.0) * 0.38
        return _normalize_to_amp(_add_early_room(bell + hammer, 0.18, 12.0), amp)

    if name == "camera_shutter":
        dur = 0.14 * decay_mul
        n = max(64, int(SR * dur))
        t = np.arange(n) / SR
        gap = 0.036 * min(1.2, decay_mul)
        c1 = _fft_bandpass(_rng_normal(rng, n), 900.0, 5600.0 * (0.7 + 0.4 * bright)) * np.exp(-t * 170.0)
        t2 = np.maximum(0.0, t - gap)
        m2 = (t >= gap).astype(np.float64)
        c2 = _fft_bandpass(_rng_normal(rng, n), 1200.0, 6400.0 * (0.7 + 0.4 * bright)) * np.exp(-t2 * 210.0) * m2
        body = np.sin(2.0 * np.pi * (310.0 * pm) * t) * np.exp(-t * 95.0) * 0.28
        return _normalize_to_amp(0.85 * c1 + 0.65 * c2 + body, amp)

    if name == "paper_flip":
        dur = 0.23 * decay_mul
        n = max(64, int(SR * dur))
        t = np.arange(n) / SR
        sw = _swept_noise(rng, dur, 520.0 * pm, 2100.0 * pm, 1100.0 * pm, bw_ratio=0.7, env_power=1.35)
        snap = _fft_bandpass(_rng_normal(rng, n), 1200.0, 4200.0) * np.exp(-np.maximum(0.0, t - dur * 0.45) * 120.0) * (
            t >= dur * 0.45
        ) * 0.35
        return _normalize_to_amp(sw + snap, amp)

    # tension_riser
    dur = 0.55 * decay_mul
    n = max(64, int(SR * dur))
    t = np.arange(n) / SR
    p = t / dur
    sw = _swept_noise(rng, dur, 260.0 * pm, 1400.0 * pm, 3400.0 * (0.7 + 0.4 * bright), bw_ratio=0.55, env_power=0.8)
    f_up = (220.0 * pm) * np.power(2.0, p * 1.4)
    tone = np.sin(2.0 * np.pi * np.cumsum(f_up) / SR) * (p**1.8) * 0.42
    sig = (sw * (p**1.35) + tone) * (1.0 - np.exp(-(1.0 - p) * 28.0))
    return _normalize_to_amp(_add_early_room(sig, 0.14, 13.0), amp)


def synth(
    name: str,
    rng: random.Random,
    amp: float,
    profile: dict | None = None,
    variant: int = 0,
    dur_mul: float = 1.0,
) -> list[float]:
    """向后兼容签名：返回 list[float]，保障 build_montage_audio 等外部调用零破坏。"""
    return synth_np(name, rng, amp, profile=profile, variant=variant, dur_mul=dur_mul).tolist()


def parse_custom_sfx_name(sfx_name: str) -> str | None:
    m = CUSTOM_SFX_RE.match(sfx_name or "")
    return m.group(1) if m else None


def resolve_custom_sfx_path(slug: str, base_dir: Path | None = None) -> Path | None:
    """显式查找自定义/微采样音效文件（先单片 video/custom_sfx/，再公共 assets/sfx/）。"""
    candidates: list[Path] = []
    if base_dir is not None:
        candidates.append(base_dir / "custom_sfx" / f"{slug}.wav")
        candidates.append(base_dir / f"{slug}.wav")
    candidates.append(PUBLIC_SFX_DIR / f"{slug}.wav")
    for p in candidates:
        if p.is_file():
            return p
    return None


def inspect_wav_file(path: Path) -> tuple[np.ndarray, list[str]]:
    """读取本地 WAV 并转 48kHz 单声道 float64，同时做真实波形质量体检。"""
    errs: list[str] = []
    try:
        with wave.open(str(path), "rb") as wf:
            ch = wf.getnchannels()
            sw = wf.getsampwidth()
            sr = wf.getframerate()
            nframes = wf.getnframes()
            raw = wf.readframes(nframes)
    except Exception as exc:
        return np.zeros(0, dtype=np.float64), [f"无法解析 WAV 文件 {path}：{exc}"]

    if sr < 8000 or nframes <= 0:
        return np.zeros(0, dtype=np.float64), [f"音频采样率或帧数异常（sr={sr}, frames={nframes}）：{path}"]
    dur = nframes / float(sr)
    if dur < 0.03 or dur > 6.0:
        errs.append(f"自定义音效时长越界（{dur:.2f}s，要求 0.03s–6.0s）：{path}")

    if sw == 2:
        arr = np.frombuffer(raw, dtype=np.int16).astype(np.float64) / 32768.0
    elif sw == 4:
        arr = np.frombuffer(raw, dtype=np.int32).astype(np.float64) / 2147483648.0
    elif sw == 1:
        arr = (np.frombuffer(raw, dtype=np.uint8).astype(np.float64) - 128.0) / 128.0
    else:
        return np.zeros(0, dtype=np.float64), [f"不支持的位深（{sw * 8}-bit）：{path}"]

    if ch > 1:
        arr = arr.reshape(-1, ch).mean(axis=1)

    if sr != SR:
        new_n = max(1, int(round(arr.size * (SR / float(sr)))))
        old_x = np.linspace(0.0, 1.0, arr.size)
        new_x = np.linspace(0.0, 1.0, new_n)
        arr = np.interp(new_x, old_x, arr)

    dc = abs(float(np.mean(arr))) if arr.size else 0.0
    arr_clean = _dc_remove(arr)
    peak = float(np.max(np.abs(arr_clean))) if arr_clean.size else 0.0
    if peak < 0.01:
        errs.append(f"自定义音效近乎静音（peak={peak:.4f} < 0.01）：{path}")
    if dc > 0.15:
        errs.append(f"自定义音效直流偏置异常（dc={dc:.3f} > 0.15）：{path}")
    return arr_clean, errs


def forge_command_hint(slug: str, out_dir: Path | None = None, skin: str | None = None) -> str:
    target = str((out_dir / "custom_sfx") if out_dir is not None else Path("./video/custom_sfx"))
    skin_part = f" --skin {skin}" if skin else ""
    return (
        f"python3 {SKILL_DIR / 'scripts' / 'sfx_forge.py'} "
        f"--name {slug} --base ui_pop --pitch 1.0 --bright 0.6 --dur-mul 1.0{skin_part} --out {target}"
    )


def validate_sfx_events(
    events_data: dict,
    *,
    plan: dict | None = None,
    base_dir: Path | None = None,
    require_custom_files: bool = True,
) -> tuple[list[str], list[str]]:
    """
    唯一共用音效校验门禁：lint_flow.py 与 build_video.py 混音前均强制调用（--skip-lint 绕不过）。
    返回 (errors, warnings)。
    """
    errors: list[str] = []
    warnings: list[str] = []
    evs = events_data.get("events")
    if not isinstance(evs, list):
        return ["SFX events 必须是数组"], warnings

    skin_id = str(events_data.get("skin") or (plan.get("skin") if isinstance(plan, dict) else "") or "")

    for idx, ev in enumerate(evs):
        if not isinstance(ev, dict):
            errors.append(f"events[{idx}] 必须是对象")
            continue
        sfx_name = ev.get("sfx")
        if not sfx_name:
            continue
        tier = ev.get("tier", "t1")
        if tier not in TIER_AMP:
            errors.append(f"events[{idx}] 响度档位非法: {tier!r}（合法值：t1 / t2 / t3）")
        slug = parse_custom_sfx_name(str(sfx_name))
        if sfx_name in VALID_SFX:
            continue
        if slug is not None:
            if require_custom_files:
                found = resolve_custom_sfx_path(slug, base_dir=base_dir)
                if found is None:
                    cmd = forge_command_hint(slug, out_dir=base_dir, skin=skin_id or None)
                    errors.append(
                        f"缺少自定义音效文件 custom:{slug}（禁止静默降级回 ui_pop）。请先执行生成：\n    {cmd}"
                    )
                else:
                    _, wav_errs = inspect_wav_file(found)
                    errors.extend(wav_errs)
            continue
        errors.append(
            f"events[{idx}] 未知 SFX 名称: {sfx_name!r}（合法内置：{sorted(VALID_SFX)}，或 custom:<小写名>）"
        )

    # 校验现役有画面主人的特殊拍型/标注是否错挂泛用音（如盖章挂 toast_ding/ui_pop、报错挂 toast_ding/ui_pop）
    if isinstance(plan, dict):
        beats = plan.get("beats") or []
        for b in beats:
            if not isinstance(b, dict):
                continue
            bid = str(b.get("id") or "beat")
            st = float(b.get("start") or 0.0)
            ed = float(b.get("end") or st)
            kind = str(b.get("kind") or "")

            def _events_near(t_ref: float, tol: float = 0.16) -> list[dict]:
                return [
                    e for e in evs
                    if isinstance(e, dict) and abs(float(e.get("t", -99.0)) - t_ref) <= tol
                ]

            def _events_in_beat() -> list[dict]:
                return [
                    e for e in evs
                    if isinstance(e, dict)
                    and st + 0.05 <= float(e.get("t", -99.0)) < ed
                    and not str(e.get("sfx") or "").startswith("whoosh_")
                ]

            if kind == "verdict-stamp":
                inner = _events_in_beat()
                if inner and all(e.get("sfx") in ("toast_ding", "ui_pop") for e in inner):
                    errors.append(f"[{bid}] 盖章拍型 verdict-stamp 不应挂泛用音 {[e.get('sfx') for e in inner]}，请改用 stamp_thud 或 custom:<名>")

            if kind == "custom" and str(b.get("snippet") or "") == "snippet-retro-crash":
                inner = _events_in_beat()
                if inner and all(e.get("sfx") in ("toast_ding", "ui_pop") for e in inner):
                    errors.append(f"[{bid}] 复古报错组件 snippet-retro-crash 不应挂泛用音 {[e.get('sfx') for e in inner]}，请改用 error_buzz 或 custom:<名>")

            for anno in (b.get("annotations") or []):
                if not isinstance(anno, dict):
                    continue
                atype = str(anno.get("type") or "")
                at_s = st + float(anno.get("at", 0.5))
                if at_s >= float(events_data.get("duration") or ed):
                    continue
                near = _events_near(at_s)
                if atype == "stamp" and near and all(e.get("sfx") in ("toast_ding", "ui_pop") for e in near):
                    errors.append(f"[{bid}] stamp 盖章标注({at_s:.2f}s) 不应挂泛用音 {[e.get('sfx') for e in near]}，请改用 stamp_thud 或 custom:<名>")

    return errors, warnings


def probe_duration(path: Path) -> float:
    out = subprocess.check_output(
        [
            FFPROBE,
            "-v",
            "error",
            "-show_entries",
            "format=duration",
            "-of",
            "default=noprint_wrappers=1:nokey=1",
            str(path),
        ],
        text=True,
    ).strip()
    return float(out)


def write_stereo_wav(path: Path, mono: np.ndarray, stereo_spread: bool = True) -> None:
    """将单声道浮点信号写入 48kHz 16-bit 立体声 WAV（带极轻微自然宽度感）。"""
    n = mono.size
    left = mono
    if stereo_spread and n > 64:
        # 0.8ms 极轻早反射声道差异，让耳机听感更自然、单声道手机合并不抵消
        shift = 36
        right = np.empty_like(mono)
        right[:shift] = mono[:shift]
        right[shift:] = 0.86 * mono[shift:] + 0.14 * mono[:-shift]
    else:
        right = mono

    interleaved = np.empty(n * 2, dtype=np.float64)
    interleaved[0::2] = np.clip(left, -0.98, 0.98)
    interleaved[1::2] = np.clip(right, -0.98, 0.98)
    pcm = np.round(interleaved * 32767.0).astype("<i2")
    with wave.open(str(path), "wb") as wf:
        wf.setnchannels(2)
        wf.setsampwidth(2)
        wf.setframerate(SR)
        wf.writeframes(pcm.tobytes())

def render_sfx_track(
    events_data: dict,
    *,
    duration: float,
    base_dir: Path | None = None,
    skin_override: str | None = None,
    seed_override: int | None = None,
) -> tuple[np.ndarray, dict]:
    """合成整条 SFX 轨，返回 (mono_buf, receipt_dict)。"""
    skin_id = skin_override or events_data.get("skin")
    profile = dict(get_skin_sfx_profile(skin_id))
    if isinstance(events_data.get("sfxProfile"), dict) and not skin_override:
        profile.update(events_data["sfxProfile"])

    seed = int(seed_override if seed_override is not None else events_data.get("seed", 20261126))
    rng = random.Random(seed)
    n_total = max(1, int(round(SR * (duration + 0.6))))
    sfx_buf = np.zeros(n_total, dtype=np.float64)

    action_counter: Counter[str] = Counter()
    custom_used: list[str] = []
    last_t_by_sfx: dict[str, float] = {}
    streak_by_sfx: dict[str, int] = {}
    burst_damped_count = 0

    raw_events = list(events_data.get("events") or [])
    indexed_events = sorted(enumerate(raw_events), key=lambda pair: float(pair[1].get("t", 0.0)))

    for idx, ev in indexed_events:
        sfx_name = ev.get("sfx")
        if not sfx_name:
            continue
        tier = ev.get("tier", "t1")
        if tier not in TIER_AMP:
            raise ValueError(f"未知响度档位: {tier}（合法值：t1 / t2 / t3）")
        t_ev = float(ev["t"])
        sfx_key = str(sfx_name)
        prev_t = last_t_by_sfx.get(sfx_key)
        if prev_t is not None and 0.0 <= (t_ev - prev_t) < 0.45:
            streak = streak_by_sfx.get(sfx_key, 0) + 1
            streak_by_sfx[sfx_key] = streak
            burst_decay = max(0.52, 0.84 ** streak)
            burst_damped_count += 1
        else:
            streak = 0
            streak_by_sfx[sfx_key] = 0
            burst_decay = 1.0
        last_t_by_sfx[sfx_key] = t_ev
        amp = TIER_AMP[tier] * burst_decay

        slug = parse_custom_sfx_name(sfx_key)
        if slug is not None:
            wav_path = resolve_custom_sfx_path(slug, base_dir=base_dir)
            if wav_path is None:
                cmd = forge_command_hint(slug, out_dir=base_dir, skin=skin_id)
                raise FileNotFoundError(
                    f"缺少自定义音效文件 custom:{slug}（禁止静默降级）。请先执行：\n  {cmd}"
                )
            raw_sig, wav_errs = inspect_wav_file(wav_path)
            if wav_errs:
                raise ValueError("；".join(wav_errs))
            sig = _normalize_to_amp(raw_sig, amp)
            custom_used.append(f"{slug}({wav_path.name})")
            action_counter[f"custom:{slug}"] += 1
        elif sfx_name in VALID_SFX:
            variant = ev.get("variant")
            if variant is None:
                variant = variant_for_beat(ev.get("beat_id"), sfx_key, idx)
            if streak > 0:
                variant = (int(variant) + streak) % 3
            sig = synth_np(sfx_key, rng, amp, profile=profile, variant=int(variant))
            action_counter[sfx_key] += 1
        else:
            raise ValueError(f"未知 SFX 名称: {sfx_name}（合法值：{sorted(VALID_SFX)} 或 custom:<名>）")

        off = int(round(t_ev * SR))
        if off < 0 or off >= n_total:
            continue
        end_i = min(n_total, off + sig.size)
        sfx_buf[off:end_i] += sig[: end_i - off]

    np.clip(sfx_buf, -0.98, 0.98, out=sfx_buf)
    target_n = max(1, int(round(SR * duration)))
    receipt = {
        "skin": profile.get("skin", skin_id or "default"),
        "profile_id": profile.get("id", "warm-paper"),
        "profile_label": profile.get("label", "暖纸实体"),
        "seed": seed,
        "placed": sum(action_counter.values()),
        "burst_damped": burst_damped_count,
        "action_counts": dict(sorted(action_counter.items())),
        "custom_files": custom_used,
    }
    return sfx_buf[:target_n], receipt


def apply_voice_ducking_to_sfx(
    sfx_mono: np.ndarray,
    voice_path: Path,
    duration: float,
    sr: int = SR,
    duck_gain: float = 0.50,
    rms_thresh: float = 0.008,
) -> tuple[np.ndarray, float]:
    """检测人声 20ms 能量包络，在人声说话活跃期将 SFX 音效轨平滑衰减 -6dB（0.50x），仅在句间气口恢复原响度。"""
    import tempfile

    n_target = sfx_mono.size
    if n_target == 0 or not voice_path.is_file():
        return sfx_mono, 0.0

    with tempfile.TemporaryDirectory() as tmp:
        mono_wav = Path(tmp) / "v_mono.wav"
        subprocess.run(
            [
                FFMPEG, "-y", "-v", "error", "-i", str(voice_path),
                "-t", str(duration + 0.1), "-ar", str(sr), "-ac", "1", "-c:a", "pcm_s16le", str(mono_wav),
            ],
            check=True,
        )
        with wave.open(str(mono_wav), "rb") as wf:
            raw = wf.readframes(wf.getnframes())
        v_pcm = np.frombuffer(raw, dtype=np.int16).astype(np.float32) / 32768.0

    if v_pcm.size == 0:
        return sfx_mono, 0.0

    hop = max(1, int(sr * 0.02))  # 20ms 帧长
    n_frames = max(1, int(math.ceil(n_target / hop)))
    pad_len = n_frames * hop
    if v_pcm.size < pad_len:
        v_pad = np.pad(v_pcm, (0, pad_len - v_pcm.size))
    else:
        v_pad = v_pcm[:pad_len]

    frames = v_pad.reshape(n_frames, hop)
    rms = np.sqrt(np.mean(frames * frames, axis=1))
    active = (rms >= rms_thresh).astype(np.float32)

    # 前探 2 帧(40ms) + 尾延 6 帧(120ms) 膨胀并滑动平均平滑，防止增益突变咔哒声
    dilated = np.copy(active)
    for shift in (-2, -1, 1, 2, 3, 4, 5, 6):
        if shift < 0:
            dilated[:shift] = np.maximum(dilated[:shift], active[-shift:])
        else:
            dilated[shift:] = np.maximum(dilated[shift:], active[:-shift])
    kernel = np.ones(5, dtype=np.float32) / 5.0
    smooth_act = np.convolve(dilated, kernel, mode="same")
    frame_gains = 1.0 - (1.0 - float(duck_gain)) * np.clip(smooth_act, 0.0, 1.0)

    # 线性插值回采样点级包络
    centers = np.minimum(n_target - 1, np.arange(n_frames, dtype=np.float32) * hop + hop * 0.5)
    sample_idx = np.arange(n_target, dtype=np.float32)
    sample_gains = np.interp(sample_idx, centers, frame_gains).astype(np.float32)
    voiced_ratio = float(np.mean(active > 0.5))
    return (sfx_mono * sample_gains).astype(np.float32), voiced_ratio


def main() -> int:
    presets = load_voice_presets()
    default_profile = presets.get("defaultProfile", "longform")
    valid_profiles = sorted((presets.get("profiles") or {}).keys())

    ap = argparse.ArgumentParser(
        description="IP 视频多皮肤 SFX 混音器（播客暖声润色＋皮肤派生 SFX；默认纯配音＋音效，仅显式传 --bgm 时才混入 BGM 与闪避）"
    )
    ap.add_argument("--events", required=True, help="events.json 路径")
    ap.add_argument("--voice", default=None, help="可选：连贯人声音频路径（省略时进入无旁白模式：传 --bgm 为音乐＋拟音，不传 --bgm 为纯材质动作拟音直出）")
    ap.add_argument("--out", required=True, help="输出混音 wav 路径")
    ap.add_argument("--bgm", default=None, help="可选：显式指定 BGM 文件（不传时不垫乐）")
    ap.add_argument(
        "--voice-profile",
        default=default_profile,
        choices=valid_profiles,
        help=f"人声润色档位（唯一真源 assets/voice-presets.json，默认 {default_profile}）",
    )
    ap.add_argument("--skin", default=None, help="可选：覆盖 events.json 中的皮肤音色 ID")
    ap.add_argument("--seed", type=int, default=None, help="可选：覆盖随机种子（默认取 events.json.seed）")
    ap.add_argument("--no-voice-duck", action="store_true", help="关闭人声说话期 SFX -6dB 自动避让")
    args = ap.parse_args()

    events_path = Path(args.events).expanduser().resolve()
    data = json.loads(events_path.read_text(encoding="utf-8"))
    voice_path = Path(args.voice).expanduser().resolve() if args.voice else None
    if voice_path is not None and not voice_path.is_file():
        print(f"❌ 指定的人声音频不存在: {voice_path}", file=sys.stderr)
        return 1
    bgm_path: Path | None = None
    if args.bgm:
        bgm_path = Path(args.bgm).expanduser().resolve()
        if not bgm_path.is_file():
            print(f"❌ 指定的 BGM 不存在: {bgm_path}", file=sys.stderr)
            return 1
    if voice_path is None and bgm_path is None:
        if not data.get("duration"):
            print("❌ 无旁白纯拟音模式（未传 --voice 与 --bgm）时，events.json 必须包含 duration 字段", file=sys.stderr)
            return 1
        duration = float(data["duration"])
    else:
        ref_audio = voice_path if voice_path is not None else bgm_path
        assert ref_audio is not None
        duration = float(data.get("duration") or probe_duration(ref_audio))

    out_path = Path(args.out).expanduser().resolve()
    out_path.parent.mkdir(parents=True, exist_ok=True)

    errs, warns = validate_sfx_events(data, base_dir=events_path.parent, require_custom_files=True)
    for w in warns:
        print(f"⚠ {w}")
    if errs:
        print("❌ 音效校验未通过：", file=sys.stderr)
        for e in errs:
            print(f"  - {e}", file=sys.stderr)
        return 1

    sfx_mono, receipt = render_sfx_track(
        data,
        duration=duration,
        base_dir=events_path.parent,
        skin_override=args.skin,
        seed_override=args.seed,
    )

    duck_tag = ""
    if voice_path is not None and not getattr(args, "no_voice_duck", False):
        sfx_mono, v_act_ratio = apply_voice_ducking_to_sfx(sfx_mono, voice_path, duration=duration, sr=SR, duck_gain=0.50)
        duck_tag = f"｜人声期退让=-6.0dB(活跃{v_act_ratio:.0%})"

    sfx_tmp = out_path.with_suffix(".sfx.wav")
    write_stereo_wav(sfx_tmp, sfx_mono, stereo_spread=True)

    if voice_path is not None:
        voice_chain, ln = build_voice_chain(args.voice_profile, duration)
        if bgm_path is not None:
            fade_out_st = max(0.0, duration - 1.5)
            fc = (
                f"[0:a]{voice_chain},asplit=2[vo][vo_sc];"
                f"[1:a]aloop=loop=-1:size=4000000,atrim=0:{duration},asetpts=PTS-STARTPTS,"
                f"volume=0.17,afade=t=in:st=0:d=0.6,afade=t=out:st={fade_out_st}:d=1.4[bgm];"
                f"[bgm][vo_sc]sidechaincompress=threshold=0.024:ratio=6:attack=18:release=260[bgm_d];"
                f"[vo][bgm_d][2:a]amix=inputs=3:duration=first:dropout_transition=0:normalize=0,"
                f"loudnorm=I={ln['I']}:TP={ln['TP']}:LRA={ln['LRA']}[out]"
            )
            cmd = [
                FFMPEG, "-y", "-v", "error",
                "-i", str(voice_path), "-i", str(bgm_path), "-i", str(sfx_tmp),
                "-filter_complex", fc, "-map", "[out]",
                "-t", str(duration), "-ar", str(SR), "-ac", "2", str(out_path),
            ]
            bgm_status = f"开启({bgm_path.name})"
        else:
            # 默认干净两路滤镜：人声润色 + 多皮肤 SFX（零隐式垫乐）
            fc = (
                f"[0:a]{voice_chain}[vo];"
                f"[vo][1:a]amix=inputs=2:duration=first:dropout_transition=0:normalize=0,"
                f"loudnorm=I={ln['I']}:TP={ln['TP']}:LRA={ln['LRA']}[out]"
            )
            cmd = [
                FFMPEG, "-y", "-v", "error",
                "-i", str(voice_path), "-i", str(sfx_tmp),
                "-filter_complex", fc, "-map", "[out]",
                "-t", str(duration), "-ar", str(SR), "-ac", "2", str(out_path),
            ]
            bgm_status = "关闭(纯配音+音效)"
        voice_label = args.voice_profile
    elif bgm_path is not None:
        # 无旁白纯视觉踩点模式（含配乐）：BGM 主音乐轨 + 皮肤派生与动作拟音 SFX 双轨混音（-14 LUFS 在线视频响度）
        fade_out_st = max(0.0, duration - 1.3)
        fc = (
            f"[0:a]aloop=loop=-1:size=4000000,atrim=0:{duration},asetpts=PTS-STARTPTS,"
            f"volume=0.68,afade=t=in:st=0:d=0.45,afade=t=out:st={fade_out_st}:d=1.3[bgm];"
            f"[1:a]volume=1.15[sfx];"
            f"[bgm][sfx]amix=inputs=2:duration=first:dropout_transition=0:normalize=0,"
            f"loudnorm=I=-14.0:TP=-1.5:LRA=9.0[out]"
        )
        cmd = [
            FFMPEG, "-y", "-v", "error",
            "-i", str(bgm_path), "-i", str(sfx_tmp),
            "-filter_complex", fc, "-map", "[out]",
            "-t", str(duration), "-ar", str(SR), "-ac", "2", str(out_path),
        ]
        bgm_status = f"纯视觉主轨({bgm_path.name})+拟音"
        voice_label = "none(纯视觉)"
    else:
        # 无旁白零 BGM 纯材质动作拟音直出模式：严禁跑积分 loudnorm（防稀疏拟音被暴力放大炸麦），采用定值清脆增益＋峰值安全限幅
        cmd = [
            FFMPEG, "-y", "-v", "error",
            "-i", str(sfx_tmp),
            "-af", "volume=1.35,alimiter=limit=0.89:attack=5:release=50",
            "-t", str(duration), "-ar", str(SR), "-ac", "2", str(out_path),
        ]
        bgm_status = "关闭(纯材质拟音直出)"
        voice_label = "none(纯视觉纯拟音)"

    subprocess.run(cmd, check=True)
    act_str = ", ".join(f"{k}×{v}" for k, v in receipt["action_counts"].items()) or "无"
    cust_str = ", ".join(receipt["custom_files"]) if receipt["custom_files"] else "无"
    damped_str = f"｜连发防机枪递减={receipt['burst_damped']}次" if receipt.get("burst_damped") else ""
    print(
        f"OK: {out_path} ({duration:.2f}s)｜人声={voice_label}｜音色={receipt['profile_id']}({receipt['profile_label']})｜"
        f"种子={receipt['seed']}｜动作({receipt['placed']}个): {act_str}{damped_str}{duck_tag}｜自定义={cust_str}｜BGM={bgm_status}"
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
