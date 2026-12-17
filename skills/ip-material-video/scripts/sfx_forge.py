#!/usr/bin/env python3
"""
IP 视频现场音效生成器（sfx_forge.py）
采用「命名声学底模 + 3 个硬钳位安全旋钮」模式，不收自由声学 JSON，避免模型生成啸叫/爆音/静音。
输出单条 48kHz WAV 至当前选题目录（默认 ./video/custom_sfx/<name>.wav），供 plan.json 以 custom:<name> 显式引用。

用法示例：
  python3 sfx_forge.py --list
  python3 sfx_forge.py --name heavy_stamp --base stamp_thud --skin warm-cream --pitch 0.85 --bright 0.45 --dur-mul 1.2 --out ./video/custom_sfx
"""
from __future__ import annotations

import argparse
import hashlib
import random
import re
import sys
from pathlib import Path

SCRIPTS_DIR = Path(__file__).resolve().parent
if str(SCRIPTS_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPTS_DIR))

from sfx_mixer import (  # type: ignore
    ALL_SYNTH_BASES,
    FORGE_EXTRA_BASES,
    VALID_SFX,
    get_skin_sfx_profile,
    inspect_wav_file,
    synth_np,
    write_stereo_wav,
)

SLUG_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{0,47}$")

PITCH_RANGE = (0.65, 1.50)
BRIGHT_RANGE = (0.10, 0.95)
DUR_MUL_RANGE = (0.60, 1.80)

BASE_DESCRIPTIONS = {
    "key_tap": "轻敲机械键/短促触控点击",
    "data_tick": "清脆数字跳动/指标递增",
    "ui_pop": "现代 UI 卡片/气泡弹出",
    "switch_toggle": "实体双段开关拨片",
    "slider_glide": "滑块/曲线丝滑扫频滑动",
    "shimmer_sweep": "柔和泛音微光扫过",
    "toast_ding": "温润双音提示/完成确认",
    "sub_impact": "紧实低频落锤/节奏重音",
    "whoosh_deep": "深沉低中频转场气流",
    "whoosh_crisp": "利落短促切镜气流",
    "stamp_thud": "实体盖红章/木柄纸面落印",
    "marker_stroke": "荧光笔/马克笔划纸摩擦",
    "error_buzz": "克制复古报错双降音",
    "peel_zip": "撕标签/揭秘快速剥离扫频",
    "typewriter_bell": "老式打字机回车清脆叮铃",
    "camera_shutter": "双段机械相机快门定格",
    "paper_flip": "纸张翻页切卡沙沙轻响",
    "tension_riser": "反转揭晓前短促上扬铺垫",
}


def _check_range(val: float, bounds: tuple[float, float], label: str) -> float:
    lo, hi = bounds
    if not (lo <= val <= hi):
        raise ValueError(f"{label}={val} 超出安全钳位区间 [{lo}, {hi}]，拒绝生成")
    return val


def main() -> int:
    ap = argparse.ArgumentParser(
        description="IP 视频现场音效生成器（命名底模 + 3 个安全钳位旋钮，落盘至选题 custom_sfx/）"
    )
    ap.add_argument("--list", action="store_true", help="列出全部可用命名底模")
    ap.add_argument("--name", default=None, help="输出音效标识（小写字母/数字/-/_，引用时写 custom:<name>）")
    ap.add_argument("--base", default=None, help="命名声学底模（运行 --list 查看枚举）")
    ap.add_argument("--out", default="./video/custom_sfx", help="输出目录（默认 ./video/custom_sfx）")
    ap.add_argument("--skin", default=None, help="可选：以指定皮肤的 sfxProfile 为基底")
    ap.add_argument("--pitch", type=float, default=1.0, help=f"音高倍率，钳位范围 {PITCH_RANGE[0]}–{PITCH_RANGE[1]}")
    ap.add_argument("--bright", type=float, default=None, help=f"明暗度，钳位范围 {BRIGHT_RANGE[0]}–{BRIGHT_RANGE[1]}（省略则沿用皮肤默认值）")
    ap.add_argument("--dur-mul", type=float, default=1.0, help=f"时长倍率，钳位范围 {DUR_MUL_RANGE[0]}–{DUR_MUL_RANGE[1]}")
    ap.add_argument("--variant", type=int, choices=(0, 1, 2), default=0, help="包络变体（0 / 1 / 2）")
    ap.add_argument("--seed", type=int, default=None, help="可选随机种子（省略则按 name+base 确定性派生）")
    args = ap.parse_args()

    if args.list:
        print("内置现役 14 类底模：")
        for k in sorted(VALID_SFX):
            print(f"  - {k:16s} {BASE_DESCRIPTIONS.get(k, '')}")
        print("\n扩展现场生成 4 类底模：")
        for k in sorted(FORGE_EXTRA_BASES):
            print(f"  - {k:16s} {BASE_DESCRIPTIONS.get(k, '')}")
        return 0

    if not args.name or not args.base:
        ap.error("生成模式必须传入 --name 与 --base（或用 --list 查看底模枚举）")
    if not SLUG_RE.match(args.name):
        print(f"❌ --name 非法: {args.name!r}（仅限小写字母/数字/-/_，最长 48 字符）", file=sys.stderr)
        return 1
    if args.base not in ALL_SYNTH_BASES:
        print(f"❌ --base 不在命名底模枚举内: {args.base!r}（请先运行 --list 查看）", file=sys.stderr)
        return 1

    try:
        pitch = _check_range(float(args.pitch), PITCH_RANGE, "--pitch")
        dur_mul = _check_range(float(args.dur_mul), DUR_MUL_RANGE, "--dur-mul")
        profile = dict(get_skin_sfx_profile(args.skin))
        profile["pitchMul"] = max(PITCH_RANGE[0], min(PITCH_RANGE[1], float(profile["pitchMul"]) * pitch))
        if args.bright is not None:
            profile["brightness"] = _check_range(float(args.bright), BRIGHT_RANGE, "--bright")
    except ValueError as exc:
        print(f"❌ 参数校验失败：{exc}", file=sys.stderr)
        return 1

    seed = args.seed
    if seed is None:
        digest = hashlib.sha256(f"{args.name}|{args.base}|{pitch}|{dur_mul}|{args.variant}".encode("utf-8")).digest()
        seed = int.from_bytes(digest[:4], "big") % 900_000_000 + 100_000_000

    rng = random.Random(seed)
    # 以 0.75 安全峰值落盘（清晰可独立试听；进 sfx_mixer 混音时会统一按 t1/t2/t3 重缩放）
    sig = synth_np(args.base, rng, amp=0.75, profile=profile, variant=args.variant, dur_mul=dur_mul)
    out_dir = Path(args.out).expanduser().resolve()
    out_dir.mkdir(parents=True, exist_ok=True)
    out_wav = out_dir / f"{args.name}.wav"
    write_stereo_wav(out_wav, sig, stereo_spread=True)

    # 写盘后回读验真（拒绝静音/坏文件）
    checked, errs = inspect_wav_file(out_wav)
    if errs:
        out_wav.unlink(missing_ok=True)
        print(f"❌ 生成后波形体检未通过：{'；'.join(errs)}", file=sys.stderr)
        return 1

    dur_sec = checked.size / 48000.0
    print(
        f"✅ 已生成自定义音效：{out_wav}（{dur_sec:.2f}s｜底模={args.base}｜皮肤基底={profile.get('id')}｜"
        f"pitch={pitch:.2f} / bright={profile['brightness']:.2f} / durMul={dur_mul:.2f}｜引用名：custom:{args.name}）"
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
