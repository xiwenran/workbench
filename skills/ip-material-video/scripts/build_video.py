#!/usr/bin/env python3
"""
ip-material-video 两步极速总控脚手架（build_video.py）
薄编排层，不锁死任何画面创意（支持 --stage 传自定义 HTML / 144 动效组件），把 10+ 轮零散命令收口为 3 个确定性入口：

  1. prep：一键转 48kHz WAV + mlx-whisper 离线词级对齐（自动复用本机完整缓存，缺文件自动切 hf-mirror）+ 输出精简句级时间戳 sentences.txt
     python3 build_video.py prep --audio narration.mp3 --out-dir ./video

  2. render：一键串联「lint_flow 质检 -> 2 秒联系表与 3:4 空洞检测 ->（有音频时）柔和苹果默认 BGM 混音 -> render_fast 极速渲染 -> 生成 subtitles.srt」
     # 15 秒短样（同一份 plan.json，批准后去掉 --sample 15 直接出全片，零重写）
     python3 build_video.py render --plan plan.json --out-dir ./video --audio narration.wav --sample 15 [--draft]
     # 正式全片（或无旁白纯配乐视觉片）
     python3 build_video.py render --plan plan.json --out-dir ./video [--audio narration.wav] [--bgm custom.mp3] [--stage custom.html]

  3. remux-audio：1 秒无损换轨（重新混音后 -c:v copy 直换音轨，永不重渲画面）
     python3 build_video.py remux-audio --video final.mp4 --voice narration.wav --events events.json --bgm new_bgm.wav --out final-v2.mp4
"""
import argparse
import json
import os
import shutil
import subprocess
import sys
from pathlib import Path

SKILL_DIR = Path(__file__).resolve().parent.parent
SCRIPTS_DIR = SKILL_DIR / "scripts"
DEFAULT_STAGE_HTML = SKILL_DIR / "templates" / "keynote-stage.html"
DEFAULT_SOFT_BGM = SKILL_DIR / "assets" / "narrative-reference" / "audio" / "music.wav"

WORKBENCH_FFMPEG_PATHS = [
    "/Applications/工作台.app/Contents/Resources/app/resources/bin/ffmpeg",
    "/Applications/工作台.app/Contents/Resources/bin/ffmpeg",
]


def find_ffmpeg() -> str:
    for p in WORKBENCH_FFMPEG_PATHS:
        if Path(p).exists():
            return p
    return shutil.which("ffmpeg") or "/opt/homebrew/bin/ffmpeg"


def fmt_srt_time(sec: float) -> str:
    ms_total = max(0, int(round(sec * 1000)))
    h, rem = divmod(ms_total, 3600000)
    m, rem = divmod(rem, 60000)
    s, ms = divmod(rem, 1000)
    return f"{h:02d}:{m:02d}:{s:02d},{ms:03d}"


def write_srt(subtitles: list[dict], out_srt: Path, max_dur: float | None = None) -> int:
    rows = []
    idx = 1
    for sub in subtitles:
        text = (sub.get("text") or "").strip()
        if not text:
            continue
        st = float(sub.get("start", 0))
        ed = float(sub.get("end", 0))
        if max_dur is not None:
            if st >= max_dur:
                continue
            ed = min(ed, max_dur)
        if ed <= st:
            continue
        rows.append(f"{idx}\n{fmt_srt_time(st)} --> {fmt_srt_time(ed)}\n{text}\n")
        idx += 1
    out_srt.write_text("\n".join(rows), encoding="utf-8")
    return idx - 1


def find_local_whisper_snapshot() -> str | None:
    hub_root = Path.home() / ".cache" / "huggingface" / "hub"
    candidates = [
        "models--mlx-community--whisper-large-v3-turbo",
        "models--mlx-community--whisper-medium-mlx",
        "models--mlx-community--whisper-small-mlx",
    ]
    weight_names = ("weights.safetensors", "weights.npz", "model.safetensors")
    for repo_dir in candidates:
        hub = hub_root / repo_dir / "snapshots"
        if not hub.is_dir():
            continue
        for snap in sorted(hub.iterdir(), reverse=True):
            if not snap.is_dir():
                continue
            cfg = snap / "config.json"
            if not cfg.exists():
                continue
            for wn in weight_names:
                weights = snap / wn
                if not weights.exists():
                    continue
                # 确认软链目标真实可读，避免断链报错
                try:
                    if cfg.resolve().stat().st_size > 10 and weights.resolve().stat().st_size > 10_000_000:
                        return str(snap)
                except OSError:
                    continue
    return None


def cmd_prep(args: argparse.Namespace) -> int:
    audio_in = Path(args.audio).expanduser().resolve()
    out_dir = Path(args.out_dir).expanduser().resolve()
    out_dir.mkdir(parents=True, exist_ok=True)
    if not audio_in.exists():
        print(f"未找到音频文件：{audio_in}", file=sys.stderr)
        return 1

    ffmpeg = find_ffmpeg()
    wav_out = out_dir / "narration.wav"
    if audio_in != wav_out:
        subprocess.run(
            [ffmpeg, "-y", "-loglevel", "error", "-i", str(audio_in), "-ar", "48000", "-ac", "2", str(wav_out)],
            check=True,
        )
    print(f"✅ 已准备标准 48kHz WAV：{wav_out}")

    local_snap = find_local_whisper_snapshot()
    model_repo = local_snap or "mlx-community/whisper-large-v3-turbo"
    if not local_snap:
        os.environ.setdefault("HF_ENDPOINT", "https://hf-mirror.com")
    print(f"正在离线词级对齐（模型：{model_repo}）...")

    try:
        import mlx_whisper  # type: ignore
    except ImportError:
        print("❌ 当前 Python 环境未安装 mlx_whisper，请先安装或指定正确 Python 环境", file=sys.stderr)
        return 1

    res = mlx_whisper.transcribe(str(wav_out), path_or_hf_repo=model_repo, language="zh", word_timestamps=True)
    words_out = out_dir / "words.json"
    words_out.write_text(json.dumps(res, ensure_ascii=False, indent=2), encoding="utf-8")

    # 输出几十行精简句级时间戳表，避免把 100KB+ words.json 直接灌进上下文
    sent_lines = []
    for i, seg in enumerate(res.get("segments") or [], 1):
        st = float(seg.get("start", 0))
        ed = float(seg.get("end", 0))
        txt = (seg.get("text") or "").strip()
        sent_lines.append(f"{i:02d} [{st:6.2f} -> {ed:6.2f}] {txt}")
    sent_out = out_dir / "sentences.txt"
    sent_out.write_text("\n".join(sent_lines) + "\n", encoding="utf-8")

    print(f"✅ 词级对齐完成：{words_out}（{len(sent_lines)} 句）")
    print(f"   精简句级时间表已写入：{sent_out}")
    print("\n".join(sent_lines[:20]))
    if len(sent_lines) > 20:
        print(f"... 共 {len(sent_lines)} 句，完整列表见 {sent_out}")
    return 0


def derive_sfx_events(plan: dict, duration: float) -> dict:
    """若剧本自带 events 则沿用；否则按 beats 自动生成克制轻柔的三级 SFX 触发点。"""
    if isinstance(plan.get("events"), list) and plan["events"]:
        evs = [e for e in plan["events"] if float(e.get("t", 0)) < duration]
        return {"duration": duration, "events": evs}

    evs: list[dict] = []
    beats = plan.get("beats") or []
    for idx, b in enumerate(beats):
        st = float(b.get("start", 0))
        if st >= duration:
            continue
        if idx > 0:
            tr = b.get("transition") or b.get("carry") or "ribbon-slide"
            sfx = "whoosh_deep" if tr in ("zoom-through", "iris-open") else "whoosh_crisp"
            evs.append({"t": round(st, 2), "sfx": sfx, "tier": "t3"})
        kind = b.get("kind")
        if kind == "inline-switch":
            flip_t = st + float(b.get("flipAt", 0.85))
            if flip_t < duration:
                evs.append({"t": round(flip_t, 2), "sfx": "switch_toggle", "tier": "t2"})
        elif kind == "ui-press":
            click_t = st + float(b.get("clickAt", 0.95)) + 0.30
            if click_t < duration:
                evs.append({"t": round(click_t, 2), "sfx": "toast_ding", "tier": "t2"})
        elif kind == "split-compare":
            shimmer_t = st + 1.15
            if shimmer_t < duration:
                evs.append({"t": round(shimmer_t, 2), "sfx": "shimmer_sweep", "tier": "t1"})
        elif kind == "metric-tick":
            tick_t = st + 0.45
            if tick_t < duration:
                evs.append({"t": round(tick_t, 2), "sfx": "data_tick", "tier": "t1"})
    return {"duration": duration, "events": evs}


def cmd_render(args: argparse.Namespace) -> int:
    plan_path = Path(args.plan).expanduser().resolve()
    out_dir = Path(args.out_dir).expanduser().resolve()
    out_dir.mkdir(parents=True, exist_ok=True)
    stage_html = Path(args.stage).expanduser().resolve() if args.stage else DEFAULT_STAGE_HTML

    plan = json.loads(plan_path.read_text(encoding="utf-8"))
    full_dur = float(plan.get("duration") or 15.0)
    target_dur = min(full_dur, float(args.sample)) if args.sample else full_dur
    tag = f"sample-{int(round(target_dur))}s" if args.sample else "final"

    # 1. 0 Token 剧本自动质检
    if not args.skip_lint:
        lint_cmd = [sys.executable, str(SCRIPTS_DIR / "lint_flow.py"), "--plan", str(plan_path)]
        if args.sample:
            lint_cmd.append("--is-sample")
        if args.allow_text_heavy:
            lint_cmd.append("--allow-text-heavy")
        subprocess.run(lint_cmd, check=True)

    # 2. 2 秒联系表预检 + 3:4 竖屏上下空洞检测（默认每拍核心落稳帧、每页最多 9 帧分页）
    sheet_out = out_dir / f"sheet-{tag}.png"
    sheet_cmd = [
        sys.executable,
        str(SCRIPTS_DIR / "stills_sheet.py"),
        str(stage_html),
        "--plan",
        str(plan_path),
        "--out",
        str(sheet_out),
    ]
    if args.include_transitions:
        sheet_cmd.append("--include-transitions")
    sheet_res = subprocess.run(sheet_cmd)
    if sheet_res.returncode != 0 and not args.allow_inspect_warn:
        print(f"❌ 联系表自检存在告警（详见上方输出），已中止渲染；请先查看 {sheet_out} 修正后再渲，或加 --allow-inspect-warn 强制继续", file=sys.stderr)
        return sheet_res.returncode

    if args.sheet_only:
        print(f"✅ 仅预检模式完成，联系表：{sheet_out}")
        return 0

    # 3. 音频混音（有旁白默认锁柔和无重鼓点苹果纯乐；无旁白支持纯配乐或静音）
    mix_audio: Path | None = None
    ffmpeg = find_ffmpeg()
    if args.audio:
        voice_path = Path(args.audio).expanduser().resolve()
        events_data = derive_sfx_events(plan, target_dur)
        events_json = out_dir / f"sfx-events-{tag}.json"
        events_json.write_text(json.dumps(events_data, ensure_ascii=False, indent=2), encoding="utf-8")
        mix_audio = out_dir / f"mix-{tag}.wav"
        bgm_path = Path(args.bgm).expanduser().resolve() if args.bgm else DEFAULT_SOFT_BGM
        mixer_cmd = [
            sys.executable,
            str(SCRIPTS_DIR / "sfx_mixer.py"),
            "--events",
            str(events_json),
            "--voice",
            str(voice_path),
            "--out",
            str(mix_audio),
        ]
        if bgm_path.exists():
            mixer_cmd.extend(["--bgm", str(bgm_path)])
        subprocess.run(mixer_cmd, check=True)
    elif args.bgm:
        # 无旁白纯配乐模式：自动裁剪并淡入淡出
        bgm_src = Path(args.bgm).expanduser().resolve()
        mix_audio = out_dir / f"bgm-{tag}.wav"
        fade_out_st = max(0.0, target_dur - 1.2)
        subprocess.run(
            [
                ffmpeg, "-y", "-loglevel", "error",
                "-stream_loop", "-1", "-i", str(bgm_src),
                "-t", str(target_dur),
                "-af", f"afade=t=in:st=0:d=0.4,afade=t=out:st={fade_out_st}:d=1.2,loudnorm=I=-16:TP=-1.5",
                "-ar", "48000", "-ac", "2", str(mix_audio),
            ],
            check=True,
        )

    # 4. 极速内存管道渲染（默认 2 并发稳健出片）
    mp4_out = out_dir / f"{tag}.mp4"
    render_cmd = [
        sys.executable,
        str(SCRIPTS_DIR / "render_fast.py"),
        str(stage_html),
        "--plan",
        str(plan_path),
        "--out",
        str(mp4_out),
        "--dur",
        str(target_dur),
        "--workers",
        str(args.workers),
    ]
    if args.draft:
        render_cmd.append("--draft")
    if mix_audio and mix_audio.exists():
        render_cmd.extend(["--audio", str(mix_audio)])
    subprocess.run(render_cmd, check=True)

    # 5. 自动导出 SRT 字幕（若有字幕）
    subs = plan.get("subtitles") or []
    if subs:
        srt_out = out_dir / ("subtitles.srt" if not args.sample else f"subtitles-{tag}.srt")
        cnt = write_srt(subs, srt_out, max_dur=target_dur)
        print(f"✅ 字幕已导出：{srt_out}（{cnt} 条）")

    print(f"🎬 本轮构建完成：{mp4_out}\n   联系表：{sheet_out}")
    return 0


def cmd_remux_audio(args: argparse.Namespace) -> int:
    video_in = Path(args.video).expanduser().resolve()
    out_mp4 = Path(args.out).expanduser().resolve()
    out_mp4.parent.mkdir(parents=True, exist_ok=True)
    ffmpeg = find_ffmpeg()

    audio_track: Path
    if args.voice and args.events:
        audio_track = out_mp4.with_suffix(".remux.wav")
        cmd = [
            sys.executable,
            str(SCRIPTS_DIR / "sfx_mixer.py"),
            "--events",
            str(Path(args.events).expanduser().resolve()),
            "--voice",
            str(Path(args.voice).expanduser().resolve()),
            "--out",
            str(audio_track),
        ]
        if args.bgm:
            cmd.extend(["--bgm", str(Path(args.bgm).expanduser().resolve())])
        subprocess.run(cmd, check=True)
    elif args.bgm:
        audio_track = Path(args.bgm).expanduser().resolve()
    else:
        print("❌ remux-audio 需要传入 --bgm，或同时传入 --voice 与 --events 重新混音", file=sys.stderr)
        return 1

    subprocess.run(
        [
            ffmpeg, "-y", "-loglevel", "error",
            "-i", str(video_in),
            "-i", str(audio_track),
            "-map", "0:v:0", "-map", "1:a:0",
            "-c:v", "copy", "-c:a", "aac", "-b:a", "192k",
            "-shortest", "-movflags", "+faststart", str(out_mp4),
        ],
        check=True,
    )
    print(f"✅ 1 秒无损换轨完成（画面零重渲）：{out_mp4}")
    return 0


def main() -> int:
    ap = argparse.ArgumentParser(description="IP 视频两步极速总控脚手架（prep / render / remux-audio）")
    sub = ap.add_subparsers(dest="cmd", required=True)

    p_prep = sub.add_parser("prep", help="一键转 WAV + mlx-whisper 离线词级对齐 + 精简句表")
    p_prep.add_argument("--audio", required=True, help="配音音频路径（mp3/wav）")
    p_prep.add_argument("--out-dir", required=True, help="输出目录")

    p_ren = sub.add_parser("render", help="一键质检 + 联系表预检 + 混音 + 极速渲染 + 导出 SRT")
    p_ren.add_argument("--plan", required=True, help="剧本 JSON 路径")
    p_ren.add_argument("--out-dir", required=True, help="输出目录")
    p_ren.add_argument("--stage", default=None, help="可选自定义舞台 HTML（默认用 templates/keynote-stage.html）")
    p_ren.add_argument("--audio", default=None, help="可选人声 WAV/MP3 路径（不传则为无旁白模式）")
    p_ren.add_argument("--bgm", default=None, help="可选自定义配乐路径（有旁白默认锁柔和苹果纯乐）")
    p_ren.add_argument("--sample", type=float, default=None, help="仅渲染前 N 秒短样（如 15），批准后去掉此参数直接出全片")
    p_ren.add_argument("--draft", action="store_true", help="草稿极速模式（720p24）")
    p_ren.add_argument("--workers", type=int, default=2, help="并发浏览器进程数（默认 2）")
    p_ren.add_argument("--sheet-only", action="store_true", help="只出联系表与自检，暂不渲染 MP4")
    p_ren.add_argument("--skip-lint", action="store_true", help="跳过 lint_flow 质检")
    p_ren.add_argument("--allow-text-heavy", action="store_true", help="纯观点/数据片放行，豁免全片独立本地图片数下限")
    p_ren.add_argument("--include-transitions", action="store_true", help="联系表额外包含切页过渡中间帧（排查过渡穿帮时启用）")
    p_ren.add_argument("--allow-inspect-warn", action="store_true", help="联系表有告警时仍继续渲染")

    p_rmx = sub.add_parser("remux-audio", help="1 秒无损换音轨（-c:v copy 零重渲画面）")
    p_rmx.add_argument("--video", required=True, help="已有成片 MP4")
    p_rmx.add_argument("--out", required=True, help="换轨后输出 MP4")
    p_rmx.add_argument("--voice", default=None, help="人声 WAV（与 --events 配合重混音）")
    p_rmx.add_argument("--events", default=None, help="SFX events.json")
    p_rmx.add_argument("--bgm", default=None, help="新配乐文件路径")

    args = ap.parse_args()
    if args.cmd == "prep":
        return cmd_prep(args)
    if args.cmd == "render":
        return cmd_render(args)
    if args.cmd == "remux-audio":
        return cmd_remux_audio(args)
    return 1


if __name__ == "__main__":
    raise SystemExit(main())
