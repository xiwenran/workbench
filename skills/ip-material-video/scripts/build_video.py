#!/usr/bin/env python3
"""
ip-material-video 极速总控脚手架（build_video.py）
薄编排层，不锁死画面创意（支持 --stage 传自定义 HTML / 144 动效组件），把制作链路收口为 4 个确定性入口：

  1. doctor：分级依赖体检（核心必选 vs 按需可选模块，不误卡无旁白/无小人出片）
     python3 build_video.py doctor [--require-avatar] [--require-whisper]

  2. prep：一键转 48kHz WAV + mlx-whisper 离线词级对齐 + 输出精简句表 sentences.txt
     python3 build_video.py prep --audio narration.mp3 --out-dir ./video

  3. render：一键串联「按需体检 -> lint_flow 静态质检 -> 账号线小人同舞台注入 -> stills_sheet 运行态联系表与零碰撞检测 -> 柔和 BGM 混音 -> render_fast 极速渲染 -> 导出 SRT」
     python3 build_video.py render --plan plan.json --out-dir ./video --audio narration.wav [--brief ../brief.md] [--avatar auto|on|off] [--sample 28] [--draft]

  4. remux-audio：1 秒无损换轨（-c:v copy 零重渲画面）
     python3 build_video.py remux-audio --video final.mp4 --voice narration.wav --events events.json --bgm new_bgm.wav --out final-v2.mp4
"""
import argparse
import copy
import json
import os
import re
import shutil
import subprocess
import tempfile
import wave
import sys
from pathlib import Path
from urllib.parse import unquote

SKILL_DIR = Path(__file__).resolve().parent.parent
SCRIPTS_DIR = SKILL_DIR / "scripts"
DEFAULT_STAGE_HTML = SKILL_DIR / "templates" / "keynote-stage.html"
DEFAULT_SOFT_BGM = SKILL_DIR / "assets" / "narrative-reference" / "audio" / "music.wav"
AVATAR_ASSETS_DIR = SKILL_DIR / "assets" / "avatar"
AVATAR_ANCHORS_JSON = AVATAR_ASSETS_DIR / "anchors.json"
AVATAR_RIG_JS = SCRIPTS_DIR / "avatar_rig.js"
MOTION_PROMPT_CLI = SKILL_DIR.parent.parent / "vendor" / "animation-effects" / "scripts" / "motion-prompt.mjs"

WORKBENCH_FFMPEG_PATHS = [
    "/Applications/工作台.app/Contents/Resources/app/resources/bin/ffmpeg",
    "/Applications/工作台.app/Contents/Resources/bin/ffmpeg",
]


def atomic_write_text(path: Path, text: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(f".{path.name}.tmp.{os.getpid()}")
    with open(tmp, "w", encoding="utf-8") as f:
        f.write(text)
        f.flush()
        os.fsync(f.fileno())
    os.replace(tmp, path)


def find_ffmpeg() -> str | None:
    for p in WORKBENCH_FFMPEG_PATHS:
        if Path(p).exists():
            return p
    found = shutil.which("ffmpeg")
    if found:
        return found
    hb = Path("/opt/homebrew/bin/ffmpeg")
    return str(hb) if hb.exists() else None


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
    atomic_write_text(out_srt, "\n".join(rows))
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
                try:
                    if cfg.resolve().stat().st_size > 10 and weights.resolve().stat().st_size > 10_000_000:
                        return str(snap)
                except OSError:
                    continue
    return None


def check_avatar_ready() -> tuple[bool, list[str]]:
    missing: list[str] = []
    if not AVATAR_RIG_JS.exists():
        missing.append(str(AVATAR_RIG_JS))
    if not AVATAR_ANCHORS_JSON.exists():
        missing.append(str(AVATAR_ANCHORS_JSON))
    for pose in ("idle", "talk", "think", "point"):
        p = AVATAR_ASSETS_DIR / f"{pose}_nomouth.png"
        if not p.exists():
            missing.append(str(p))
    return (len(missing) == 0, missing)


def run_doctor(
    *,
    require_render_deps: bool = True,
    require_avatar: bool = False,
    require_whisper: bool = False,
    require_motion_lib: bool = False,
    verbose: bool = False,
) -> bool:
    """分级体检：核心必选始终硬拦；可选模块仅在本次启用时阻断，不误卡正常出片。"""
    core_errors: list[str] = []
    opt_errors: list[str] = []
    notes: list[str] = []

    if require_render_deps:
        import importlib

        for module in ("PIL.Image", "numpy", "playwright.sync_api"):
            try:
                importlib.import_module(module)
            except (ImportError, OSError) as exc:
                core_errors.append(f"无法导入渲染依赖 {module}：{exc}")
        if not core_errors:
            from playwright.sync_api import Error, sync_playwright

            try:
                with sync_playwright() as pw:
                    try:
                        browser = pw.chromium.launch()
                        channel = "Chromium"
                    except Error:
                        browser = pw.chromium.launch(channel="chrome")
                        channel = "Chrome"
                    browser.close()
                    notes.append(f"[核心就绪] {channel} 实际启动并关闭")
            except (Error, OSError) as exc:
                core_errors.append(f"渲染浏览器启动失败：{exc}")

    ffmpeg = find_ffmpeg()
    if not ffmpeg:
        core_errors.append("缺少 FFmpeg（未找到工作台内置或系统 ffmpeg）")
    else:
        notes.append(f"[核心就绪] FFmpeg: {ffmpeg}")

    stage_js = SCRIPTS_DIR / "keynote_stage.js"
    if not stage_js.exists():
        core_errors.append(f"缺少核心舞台引擎：{stage_js}")
    else:
        notes.append(f"[核心就绪] 舞台引擎: {stage_js.name}")

    if not DEFAULT_STAGE_HTML.exists():
        core_errors.append(f"缺少默认舞台模板：{DEFAULT_STAGE_HTML}")
    else:
        notes.append(f"[核心就绪] 舞台模板: {DEFAULT_STAGE_HTML.name}")

    skins_json = SKILL_DIR / "assets" / "skins" / "skins.json"
    skins_js = SCRIPTS_DIR / "skins.js"
    douyin_font = SKILL_DIR / "assets" / "fonts" / "DouyinSansBold.ttf"
    if not skins_json.exists() or not skins_js.exists():
        core_errors.append(f"缺少皮肤真源或派生脚本：{skins_json} / {skins_js}")
    else:
        notes.append(f"[核心就绪] 皮肤真源: {skins_json.name} + {skins_js.name}")
    if not douyin_font.exists():
        core_errors.append(f"缺少主力标题字体：{douyin_font}")
    else:
        notes.append(f"[核心就绪] 标题字体: {douyin_font.name}")

    av_ok, av_missing = check_avatar_ready()
    if av_ok:
        notes.append(f"[可选就绪] 同舞台小人资产: {AVATAR_ASSETS_DIR}")
    else:
        msg = f"同舞台小人资产缺失（{len(av_missing)} 项）：{av_missing[0]}"
        if require_avatar:
            opt_errors.append(msg)
        else:
            notes.append(f"[可选未就绪] {msg}")

    snap = find_local_whisper_snapshot()
    if snap:
        notes.append(f"[可选就绪] 本地 Whisper 缓存: {Path(snap).parent.parent.name}")
    else:
        msg = "未检测到本机 Whisper 快照缓存（prep 将走线上/镜像下载）"
        if require_whisper:
            opt_errors.append(msg)
        else:
            notes.append(f"[可选提示] {msg}")

    if MOTION_PROMPT_CLI.exists():
        notes.append(f"[可选就绪] 144 动效库 CLI: {MOTION_PROMPT_CLI}")
    else:
        msg = f"144 动效库 CLI 不存在：{MOTION_PROMPT_CLI}"
        if require_motion_lib:
            opt_errors.append(msg)
        else:
            notes.append(f"[可选未就绪] {msg}")

    if verbose:
        for line in notes:
            print(line)

    all_errors = core_errors + opt_errors
    if all_errors:
        print("❌ 前置体检未通过：", file=sys.stderr)
        for e in all_errors:
            print(f"  - {e}", file=sys.stderr)
        return False
    if verbose:
        print("✅ 前置体检通过")
    return True


def cmd_doctor(args: argparse.Namespace) -> int:
    ok = run_doctor(
        require_avatar=args.require_avatar,
        require_whisper=args.require_whisper,
        require_motion_lib=args.require_motion_lib,
        verbose=True,
    )
    return 0 if ok else 1


def parse_brief_meta(brief_path: Path) -> dict[str, str]:
    meta: dict[str, str] = {}
    lines = brief_path.read_text(encoding="utf-8-sig").splitlines()
    if not lines or lines[0].rstrip() != "---":
        return meta
    end = next((i for i in range(1, len(lines)) if lines[i].rstrip() == "---"), None)
    if end is None:
        return meta
    for line in lines[1:end]:
        m = re.match(r"^(content_line|account|slug)\s*:\s*([^#]+?)\s*(?:#.*)?$", line)
        if m:
            meta[m.group(1)] = m.group(2).strip().strip("\"'")
    return meta


def resolve_avatar_enabled(mode: str, brief_arg: str | None, plan: dict) -> tuple[bool, str]:
    """显式排他判定小人开关（不凭路径盲猜，按规则清晰汇报）。"""
    av = plan.get("avatar")
    if isinstance(av, dict) and "enabled" in av and not isinstance(av["enabled"], bool):
        raise ValueError("avatar.enabled 必须是 JSON 布尔值 true 或 false")
    if mode == "on":
        return True, "由 --avatar on 显式开启"
    if mode == "off":
        return False, "由 --avatar off 显式关闭"

    if brief_arg:
        bp = Path(brief_arg).expanduser().resolve()
        if not bp.exists():
            raise FileNotFoundError(f"指定的 --brief 文件不存在：{bp}")
        meta = parse_brief_meta(bp)
        roles = set()
        for field in ("content_line", "account"):
            value = meta.get(field, "").replace(" ", "")
            if any(tok in value for tok in ("个人IP", "西里Talk")):
                roles.add("personal")
            if any(tok in value for tok in ("商业变现", "豆包工作", "小西AI", "西里同学")):
                roles.add("biz")
        if len(roles) > 1:
            raise ValueError(f"{bp.name} 的账号归属冲突，请修正或显式传 --avatar on 或 --avatar off")
        if "personal" in roles:
            return True, f"从 {bp.name} 识别为个人 IP 线（西里Talk），自动开启小人"
        if "biz" in roles:
            return False, f"从 {bp.name} 识别为商业变现线，按账号隔离关闭小人"
        raise ValueError(f"无法从 {bp.name} 判定账号线（content_line='{meta.get('content_line', '')}'），请显式传 --avatar on 或 --avatar off")

    if isinstance(av, dict) and "enabled" in av:
        en = av["enabled"]
        return en, f"沿用 plan.json 显式声明 avatar.enabled={en}"

    return False, "--avatar auto 未传 --brief 且 plan.json 未声明 avatar.enabled，默认关闭（如需自动识别请传 --brief）"


def build_default_avatar_segments(beats: list[dict], duration: float) -> list[dict]:
    """默认 55%–65% 陪伴出场策略：开头亮身份、痛点转折思考、核心方法指点、收官出场；满屏精细展示拍自动暂隐。"""
    hide_kinds = {"crop-callout", "media-zoom", "multi-media", "media-hero"}
    think_kinds = {"before-after", "split-compare", "inline-switch"}
    point_kinds = {"left-anchor", "spotlight-list", "flow-relay", "metric-tick", "ui-press"}
    segs: list[dict] = []
    n = len(beats)
    for idx, b in enumerate(beats):
        st = float(b.get("start", 0))
        ed = float(b.get("end", 0))
        if ed <= st:
            continue
        kind = b.get("kind") or "seal"
        if idx == 0:
            segs.append({"start": st, "end": ed, "visible": True, "pose": "talk", "accent": "blue", "fadeIn": True, "fadeOut": False})
        elif idx == n - 1:
            segs.append({"start": st, "end": ed, "visible": True, "pose": "talk", "accent": "emerald", "fadeIn": True, "fadeOut": False})
        elif kind in hide_kinds:
            segs.append({"start": st, "end": ed, "visible": False, "pose": "idle", "accent": "blue", "fadeIn": False, "fadeOut": False})
        elif kind in think_kinds:
            segs.append({"start": st, "end": ed, "visible": True, "pose": "think", "accent": "amber", "fadeIn": True, "fadeOut": True})
        elif kind in point_kinds:
            segs.append({"start": st, "end": ed, "visible": True, "pose": "point", "accent": "emerald", "fadeIn": True, "fadeOut": True})
        else:
            # custom 拍默认按 beat.avatarVisible（未写时若前拍隐藏则出场，维持 55–65% 节奏）
            prev_vis = bool(segs[-1]["visible"]) if segs else False
            vis = b["avatarVisible"] if "avatarVisible" in b else (not prev_vis)
            segs.append({
                "start": st,
                "end": ed,
                "visible": bool(vis),
                "pose": b.get("avatarPose", "think" if idx < n // 2 else "point"),
                "accent": b.get("avatarAccent", "coral" if idx == 1 else "blue"),
                "fadeIn": True,
                "fadeOut": True,
            })
    if not segs:
        segs.append({"start": 0.0, "end": duration, "visible": True, "pose": "talk", "accent": "blue", "fadeIn": True, "fadeOut": False})
    return segs


def _resolve_uri(raw: str, base_dir: Path) -> str:
    if not raw or raw.startswith(("http://", "https://", "data:", "file://")):
        return raw
    p = Path(unquote(raw))
    if not p.is_absolute():
        p = (base_dir / p).resolve()
    return p.as_uri()


def normalize_plan_media_uris(plan: dict, plan_dir: Path) -> dict:
    """将剧本中相对路径素材统一转为 file:// 绝对 URI，保证任意位置舞台 HTML 都能 100% 加载。"""
    cloned = copy.deepcopy(plan)
    for b in cloned.get("beats") or []:
        for k in ("image", "media", "src", "img", "poster"):
            if isinstance(b.get(k), str) and b[k].strip():
                b[k] = _resolve_uri(b[k].strip(), plan_dir)
        if isinstance(b.get("images"), list):
            b["images"] = [
                _resolve_uri(x.strip(), plan_dir) if isinstance(x, str) else x
                for x in b["images"]
            ]
        if isinstance(b.get("html"), str) and b["html"]:
            def _repl(m: re.Match[str]) -> str:
                prefix, url, quote = m.group(1), m.group(2), m.group(3)
                return f"{prefix}{_resolve_uri(url.strip(), plan_dir)}{quote}"
            b["html"] = re.sub(r'(<img[^>]+src=["\'])([^"\']+)(["\'])', _repl, b["html"], flags=re.IGNORECASE)
    return cloned


def cmd_prep(args: argparse.Namespace) -> int:
    if not run_doctor(require_render_deps=False):
        return 1
    audio_in = Path(args.audio).expanduser().resolve()
    out_dir = Path(args.out_dir).expanduser().resolve()
    out_dir.mkdir(parents=True, exist_ok=True)
    if not audio_in.exists():
        print(f"未找到音频文件：{audio_in}", file=sys.stderr)
        return 1

    ffmpeg = find_ffmpeg()
    assert ffmpeg is not None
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
    atomic_write_text(words_out, json.dumps(res, ensure_ascii=False, indent=2))

    sent_lines = []
    for i, seg in enumerate(res.get("segments") or [], 1):
        st = float(seg.get("start", 0))
        ed = float(seg.get("end", 0))
        txt = (seg.get("text") or "").strip()
        sent_lines.append(f"{i:02d} [{st:6.2f} -> {ed:6.2f}] {txt}")
    sent_out = out_dir / "sentences.txt"
    atomic_write_text(sent_out, "\n".join(sent_lines) + "\n")

    print(f"✅ 词级对齐完成：{words_out}（{len(sent_lines)} 句）")
    print(f"   精简句级时间表已写入：{sent_out}")
    print("\n".join(sent_lines[:20]))
    if len(sent_lines) > 20:
        print(f"... 共 {len(sent_lines)} 句，完整列表见 {sent_out}")
    return 0


def derive_sfx_events(plan: dict, duration: float) -> dict:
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
        elif kind in ("split-compare", "before-after"):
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
    voice_path = Path(args.audio).expanduser().resolve() if args.audio else None
    if voice_path is not None and not voice_path.is_file():
        print(f"未找到音频文件：{voice_path}", file=sys.stderr)
        return 1

    plan = json.loads(plan_path.read_text(encoding="utf-8"))
    full_dur = float(plan.get("duration") or ((plan.get("beats") or [{}])[-1].get("end") or 15.0))
    target_dur = min(full_dur, float(args.sample)) if args.sample else full_dur
    tag = f"sample-{int(round(target_dur))}s" if args.sample else "final"

    try:
        avatar_enabled, avatar_reason = resolve_avatar_enabled(args.avatar, args.brief, plan)
    except Exception as exc:
        print(f"❌ 小人策略判定失败：{exc}", file=sys.stderr)
        return 1
    print(f"👤 小人策略：{avatar_reason}")

    # 0. 分级前置体检（仅在启用小人时强拦小人资产）
    if not run_doctor(require_avatar=avatar_enabled, require_whisper=False):
        return 1

    # 1. 构建运行时舞台剧本（注入同舞台小人配置与音频包络，不写脏原 plan.json）
    runtime_plan = normalize_plan_media_uris(plan, plan_path.parent)
    if avatar_enabled:
        sys.path.insert(0, str(SCRIPTS_DIR))
        from avatar_overlay import extract_voice_envelope  # type: ignore

        av_cfg = copy.deepcopy(runtime_plan.get("avatar") or {})
        av_cfg["enabled"] = True
        av_cfg["assetsDir"] = AVATAR_ASSETS_DIR.resolve().as_uri()
        av_cfg["anchors"] = json.loads(AVATAR_ANCHORS_JSON.read_text(encoding="utf-8"))
        av_cfg.setdefault("fps", 30)
        if not av_cfg.get("segments"):
            av_cfg["segments"] = build_default_avatar_segments(runtime_plan.get("beats") or [], full_dur)
        av_cfg["env"] = []
        if voice_path is not None:
            with tempfile.TemporaryDirectory() as tmp:
                source = voice_path
                try:
                    with wave.open(str(source), "rb") as wf:
                        pcm16 = wf.getsampwidth() == 2 and wf.getcomptype() == "NONE"
                except (wave.Error, EOFError):
                    pcm16 = False
                if not pcm16:
                    source = Path(tmp) / "voice.wav"
                    subprocess.run([find_ffmpeg(), "-y", "-loglevel", "error", "-i", str(voice_path),
                                    "-t", str(full_dur), "-ac", "1", "-c:a", "pcm_s16le", str(source)], check=True)
                av_cfg["env"] = extract_voice_envelope(source, fps=float(av_cfg["fps"]), max_dur=full_dur)
        runtime_plan["avatar"] = av_cfg
    else:
        runtime_plan["avatar"] = {"enabled": False}

    runtime_plan_path = out_dir / f".stage-plan-{tag}.json"
    atomic_write_text(runtime_plan_path, json.dumps(runtime_plan, ensure_ascii=False))

    # 1.5 0 Token 剧本静态质检（对 runtime_plan 校验，同步反映实际小人覆盖率与素材）
    if not args.skip_lint:
        lint_cmd = [sys.executable, str(SCRIPTS_DIR / "lint_flow.py"), "--plan", str(runtime_plan_path)]
        if args.sample:
            lint_cmd.append("--is-sample")
        if args.allow_text_heavy:
            lint_cmd.append("--allow-text-heavy")
        subprocess.run(lint_cmd, check=True)

    # 2. 2 秒运行态联系表预检 + 3:4 竖屏空洞/小人零碰撞检测
    sheet_out = out_dir / f"sheet-{tag}.png"
    sheet_cmd = [
        sys.executable,
        str(SCRIPTS_DIR / "stills_sheet.py"),
        str(stage_html),
        "--plan",
        str(runtime_plan_path),
        "--out",
        str(sheet_out),
    ]
    if args.sample:
        sheet_cmd.extend(["--max-dur", str(target_dur)])
    if args.include_transitions:
        sheet_cmd.append("--include-transitions")
    def sheet_files():
        return {p: p.stat().st_mtime_ns for p in [sheet_out, *out_dir.glob(f"sheet-{tag}-p*.png")] if p.is_file()}

    before = sheet_files()
    sheet_res = subprocess.run(sheet_cmd)
    written = [p for p, stamp in sheet_files().items() if before.get(p) != stamp]
    written.sort(key=lambda p: int(p.stem.rsplit("-p", 1)[1]) if p != sheet_out else 0)
    sheet_paths = " / ".join(map(str, written)) or "未生成"
    if sheet_res.returncode != 0 and not args.allow_inspect_warn:
        print(
            f"❌ 运行态联系表自检存在告警，已中止渲染。联系表：{sheet_paths}。详见上方输出",
            file=sys.stderr,
        )
        return sheet_res.returncode

    if args.sheet_only:
        print(f"✅ 仅预检模式完成，联系表：{sheet_paths}")
        return 0

    # 3. 音频混音
    mix_audio: Path | None = None
    ffmpeg = find_ffmpeg()
    assert ffmpeg is not None
    if voice_path is not None:
        events_data = derive_sfx_events(plan, target_dur)
        events_json = out_dir / f"sfx-events-{tag}.json"
        atomic_write_text(events_json, json.dumps(events_data, ensure_ascii=False, indent=2))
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

    # 4. 极速内存管道一次渲染（已原生含同舞台小人，零二次重编）
    mp4_out = out_dir / f"{tag}.mp4"
    render_cmd = [
        sys.executable,
        str(SCRIPTS_DIR / "render_fast.py"),
        str(stage_html),
        "--plan",
        str(runtime_plan_path),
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

    # 5. 自动导出 SRT 字幕
    subs = plan.get("subtitles") or []
    if subs:
        srt_out = out_dir / ("subtitles.srt" if not args.sample else f"subtitles-{tag}.srt")
        cnt = write_srt(subs, srt_out, max_dur=target_dur)
        print(f"✅ 字幕已导出：{srt_out}（{cnt} 条）")

    print(f"🎬 本轮构建完成：{mp4_out}\n   联系表：{sheet_paths}")
    return 0


def cmd_remux_audio(args: argparse.Namespace) -> int:
    if not run_doctor(require_render_deps=False):
        return 1
    video_in = Path(args.video).expanduser().resolve()
    out_mp4 = Path(args.out).expanduser().resolve()
    out_mp4.parent.mkdir(parents=True, exist_ok=True)
    ffmpeg = find_ffmpeg()
    assert ffmpeg is not None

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


def cmd_cover(args: argparse.Namespace) -> int:
    cmd = [
        sys.executable,
        str(SCRIPTS_DIR / "cover_gen.py"),
        "--spec",
        str(Path(args.spec).expanduser().resolve()),
        "--out",
        str(Path(args.out).expanduser().resolve()),
    ]
    if args.allow_title_warn:
        cmd.append("--allow-title-warn")
    res = subprocess.run(cmd)
    return res.returncode


def main() -> int:
    ap = argparse.ArgumentParser(description="IP 视频极速总控脚手架（doctor / prep / render / remux-audio / cover）")
    sub = ap.add_subparsers(dest="cmd", required=True)

    p_doc = sub.add_parser("doctor", help="分级依赖体检（核心必选 vs 按需可选模块）")
    p_doc.add_argument("--require-avatar", action="store_true", help="将同舞台小人资产视为必选")
    p_doc.add_argument("--require-whisper", action="store_true", help="将本机 Whisper 缓存视为必选")
    p_doc.add_argument("--require-motion-lib", action="store_true", help="将 144 动效库 CLI 视为必选")

    p_prep = sub.add_parser("prep", help="一键转 WAV + mlx-whisper 离线词级对齐 + 精简句表")
    p_prep.add_argument("--audio", required=True, help="配音音频路径（mp3/wav）")
    p_prep.add_argument("--out-dir", required=True, help="输出目录")

    p_ren = sub.add_parser("render", help="一键体检 + 静态质检 + 同舞台小人 + 运行态联系表 + 混音 + 极速渲染 + 导出 SRT")
    p_ren.add_argument("--plan", required=True, help="剧本 JSON 路径")
    p_ren.add_argument("--out-dir", required=True, help="输出目录")
    p_ren.add_argument("--stage", default=None, help="可选自定义舞台 HTML（默认用 templates/keynote-stage.html）")
    p_ren.add_argument("--audio", default=None, help="可选人声 WAV/MP3 路径（不传则为无旁白模式）")
    p_ren.add_argument("--bgm", default=None, help="可选自定义配乐路径（有旁白默认锁柔和苹果纯乐）")
    p_ren.add_argument("--brief", default=None, help="可选选题母本 brief.md 路径（配合 --avatar auto 按账号线自动开关小人）")
    p_ren.add_argument("--avatar", choices=("auto", "on", "off"), default="auto", help="同舞台小人策略：auto（按 --brief 或 plan.json）/ on / off")
    p_ren.add_argument("--sample", type=float, default=None, help="仅渲染前 N 秒短样（如 28），批准后去掉此参数直接出全片")
    p_ren.add_argument("--draft", action="store_true", help="草稿极速模式（720p24）")
    p_ren.add_argument("--workers", type=int, default=2, help="并发浏览器进程数（默认 2）")
    p_ren.add_argument("--sheet-only", action="store_true", help="只出联系表与运行态自检，暂不渲染 MP4")
    p_ren.add_argument("--skip-lint", action="store_true", help="跳过 lint_flow 静态质检")
    p_ren.add_argument("--allow-text-heavy", action="store_true", help="纯观点/数据片放行，豁免全片独立本地素材数下限")
    p_ren.add_argument("--include-transitions", action="store_true", help="联系表额外包含切页过渡中间帧")
    p_ren.add_argument("--allow-inspect-warn", action="store_true", help="运行态联系表有告警时仍继续渲染")

    p_rmx = sub.add_parser("remux-audio", help="1 秒无损换音轨（-c:v copy 零重渲画面）")
    p_rmx.add_argument("--video", required=True, help="已有成片 MP4")
    p_rmx.add_argument("--out", required=True, help="换轨后输出 MP4")
    p_rmx.add_argument("--voice", default=None, help="人声 WAV（与 --events 配合重混音）")
    p_rmx.add_argument("--events", default=None, help="SFX events.json")
    p_rmx.add_argument("--bgm", default=None, help="新配乐文件路径")

    p_cov = sub.add_parser("cover", help="生成 3:4 独立视频封面（1080×1440，纯色大字、零字幕条、零小人、上短下长）")
    p_cov.add_argument("--spec", required=True, help="封面配置 JSON 路径")
    p_cov.add_argument("--out", required=True, help="输出 PNG 路径")
    p_cov.add_argument("--allow-title-warn", action="store_true", help="放行两行宽度告警")

    args = ap.parse_args()
    if args.cmd == "doctor":
        return cmd_doctor(args)
    if args.cmd == "prep":
        return cmd_prep(args)
    if args.cmd == "render":
        return cmd_render(args)
    if args.cmd == "remux-audio":
        return cmd_remux_audio(args)
    if args.cmd == "cover":
        return cmd_cover(args)
    return 1


if __name__ == "__main__":
    raise SystemExit(main())
