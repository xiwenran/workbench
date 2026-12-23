#!/usr/bin/env python3
"""
ip-material-video 极速总控脚手架（build_video.py）
薄编排层，不锁死画面创意（支持 --stage 传自定义 HTML / 144 动效组件），把制作链路收口为 4 个确定性入口：

  1. doctor：分级依赖体检（核心必选 vs 按需可选模块，不误卡无旁白/无小人出片）
     python3 build_video.py doctor [--require-avatar] [--require-whisper]

  2. prep：一键转 48kHz WAV + mlx-whisper 离线词级对齐 + 输出精简句表 sentences.txt
     python3 build_video.py prep --audio narration.mp3 --out-dir ./video

  3. render：一键串联「按需体检 -> lint_flow 静态质检 -> 账号线小人同舞台注入 -> stills_sheet 运行态联系表与零碰撞检测 -> 皮肤派生 SFX 混音（默认无 BGM） -> render_fast 极速渲染 -> 导出 SRT」
     python3 build_video.py render --plan plan.json --out-dir ./video --audio narration.wav [--brief ../brief.md] [--avatar auto|on|off] [--sample 28] [--draft]

  4. remux-audio：1 秒无损换轨（-c:v copy 零重渲画面）
     python3 build_video.py remux-audio --video final.mp4 --voice narration.wav --events events.json --bgm new_bgm.wav --out final-v2.mp4
"""
import argparse
import copy
import fcntl
import hashlib
import html as html_lib
import json
import math
import os
import random
import re
import shutil
import struct
import subprocess
import tempfile
import wave
import sys
from datetime import datetime, timezone
from pathlib import Path
from urllib.parse import unquote

SKILL_DIR = Path(__file__).resolve().parent.parent
SCRIPTS_DIR = SKILL_DIR / "scripts"
CUSTOM_SNIPPETS_DIR = SKILL_DIR / "templates" / "custom-snippets"
DEFAULT_STAGE_HTML = SKILL_DIR / "templates" / "keynote-stage.html"
VOICE_PRESETS_JSON = SKILL_DIR / "assets" / "voice-presets.json"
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


def find_ffprobe() -> str | None:
    ff = find_ffmpeg()
    if ff:
        cand = Path(ff).with_name("ffprobe")
        if cand.exists():
            return str(cand)
    found = shutil.which("ffprobe")
    if found:
        return found
    hb = Path("/opt/homebrew/bin/ffprobe")
    return str(hb) if hb.exists() else None


def load_voice_profile_choices() -> tuple[str, ...]:
    """从唯一真源 assets/voice-presets.json 动态派生 --voice-profile 合法值。"""
    try:
        presets = json.loads(VOICE_PRESETS_JSON.read_text(encoding="utf-8"))
        profiles = presets.get("profiles") or {}
        if isinstance(profiles, dict) and profiles:
            return ("auto", *sorted(profiles.keys()))
    except (OSError, ValueError):
        pass
    return ("auto", "legacy", "longform", "manbo", "short")


def resolve_voice_profile(
    explicit: str | None,
    plan: dict | None = None,
    video_path: Path | None = None,
    brief_arg: str | None = None,
) -> tuple[str, str]:
    presets = json.loads(VOICE_PRESETS_JSON.read_text(encoding="utf-8"))
    profiles = presets.get("profiles") or {}
    if explicit and explicit != "auto":
        if explicit not in profiles:
            raise ValueError(f"未知音色润色档位：{explicit}（合法值：{sorted(profiles.keys())}）")
        return explicit, f"{explicit}（显式指定：{profiles[explicit].get('label', explicit)}）"
    if plan:
        plan_prof = plan.get("voiceProfile")
        if isinstance(plan_prof, str) and plan_prof.strip():
            plan_prof = plan_prof.strip()
            if plan_prof not in profiles:
                raise ValueError(f"plan.voiceProfile '{plan_prof}' 无效（合法值：{sorted(profiles.keys())}）")
            return plan_prof, f"{plan_prof}（来自 plan.voiceProfile：{profiles[plan_prof].get('label', plan_prof)}）"
    if brief_arg:
        bp = Path(brief_arg).expanduser().resolve()
        if bp.is_file():
            meta = parse_brief_meta(bp)
            brief_prof = meta.get("voice_profile", "").strip()
            if brief_prof and brief_prof.lower() not in ("none", "off", "auto"):
                if brief_prof not in profiles:
                    raise ValueError(f"brief.md 中 voice_profile '{brief_prof}' 无效（合法值：{sorted(profiles.keys())} 或 none）")
                return brief_prof, f"{brief_prof}（来自 brief.md voice_profile：{profiles[brief_prof].get('label', brief_prof)}）"
            content_line = meta.get("content_line", "").strip()
            if content_line in ("商业变现", "办公 AI") and "manbo" in profiles:
                return "manbo", f"manbo（自动识别 brief.md 商业变现线：{profiles['manbo'].get('label')}）"
    if plan:
        aspect = str(plan.get("aspect") or "").strip().lower()
        if aspect in ("16:9", "landscape", "horizontal"):
            return "longform", f"longform（自动识别 16:9 横屏长视频：{profiles['longform'].get('label')}）"
        if aspect in ("3:4", "9:16", "portrait", "vertical"):
            return "short", f"short（自动识别 {aspect} 竖屏短视频：{profiles['short'].get('label')}）"
        w, h = plan.get("width"), plan.get("height")
        if isinstance(w, (int, float)) and isinstance(h, (int, float)) and w > 0 and h > 0:
            chosen = "longform" if w > h else "short"
            return chosen, f"{chosen}（按画幅 {int(w)}×{int(h)} 自动匹配：{profiles[chosen].get('label')}）"
    if video_path and video_path.exists():
        ffprobe = find_ffprobe()
        if ffprobe:
            res = subprocess.run(
                [ffprobe, "-v", "error", "-select_streams", "v:0", "-show_entries", "stream=width,height", "-of", "json", str(video_path)],
                capture_output=True, text=True, check=False,
            )
            if res.returncode == 0:
                try:
                    st = (json.loads(res.stdout).get("streams") or [{}])[0]
                    w, h = int(st.get("width") or 0), int(st.get("height") or 0)
                    if w > 0 and h > 0:
                        chosen = "longform" if w > h else "short"
                        return chosen, f"{chosen}（按成片分辨率 {w}×{h} 自动匹配：{profiles[chosen].get('label')}）"
                except Exception:
                    pass
    default_prof = presets.get("defaultProfile", "longform")
    return default_prof, f"{default_prof}（默认回退：{profiles[default_prof].get('label', default_prof)}）"


def fmt_srt_time(sec: float) -> str:
    ms_total = max(0, int(round(sec * 1000)))
    h, rem = divmod(ms_total, 3600000)
    m, rem = divmod(rem, 60000)
    s, ms = divmod(rem, 1000)
    return f"{h:02d}:{m:02d}:{s:02d},{ms:03d}"


def write_srt(subtitles: list[dict], out_srt: Path, max_dur: float | None = None, offset_sec: float = 0.0) -> int:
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
        rows.append(f"{idx}\n{fmt_srt_time(st + offset_sec)} --> {fmt_srt_time(ed + offset_sec)}\n{text}\n")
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
    sync_skins_py = SCRIPTS_DIR / "sync_skins.py"
    douyin_font = SKILL_DIR / "assets" / "fonts" / "DouyinSansBold.ttf"
    if not skins_json.exists() or not skins_js.exists():
        core_errors.append(f"缺少皮肤真源或派生脚本：{skins_json} / {skins_js}")
    elif sync_skins_py.exists():
        chk = subprocess.run([sys.executable, str(sync_skins_py), "--check"], capture_output=True, text=True)
        if chk.returncode != 0:
            core_errors.append(
                f"皮肤真源与派生脚本漂移（请先跑 python3 {sync_skins_py}）：{(chk.stderr or chk.stdout).strip()}"
            )
        else:
            notes.append(f"[核心就绪] 皮肤真源同步校验通过: {skins_json.name} == {skins_js.name}")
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
        m = re.match(r"^(content_line|account|slug|date|topic_date|voice_profile|drive_mode|narrative_arc|archetype|cover_domain)\s*:\s*([^#]+?)\s*(?:#.*)?$", line)
        if m:
            meta[m.group(1)] = m.group(2).strip().strip("\"'")
    return meta


def resolve_avatar_enabled(
    mode: str,
    brief_arg: str | None,
    plan: dict,
    *,
    has_voice: bool = True,
) -> tuple[bool, str]:
    """显式排他判定小人开关（不凭路径盲猜，按规则清晰汇报）。"""
    av = plan.get("avatar")
    if isinstance(av, dict) and "enabled" in av and not isinstance(av["enabled"], bool):
        raise ValueError("avatar.enabled 必须是 JSON 布尔值 true 或 false")
    if mode == "on":
        return True, "由 --avatar on 显式开启"
    if mode == "off":
        return False, "由 --avatar off 显式关闭"
    if not has_voice:
        return False, "无旁白音轨（纯视觉模式），--avatar auto 自动关闭同舞台小人防闭嘴静置（确需开启请传 --avatar on）"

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
    hide_kinds = {"crop-callout", "media-zoom", "multi-media", "media-hero", "video-clip"}
    think_kinds = {"before-after", "split-compare", "inline-switch", "code-debug-card"}
    point_kinds = {
        "left-anchor", "spotlight-list", "flow-relay", "metric-tick", "ui-press",
        "social-proof-counter", "terminal-command", "notebook-shield", "phone-switches", "curve-thermostat",
    }
    segs: list[dict] = []
    n = len(beats)
    hero_opener_kinds = {"soundwave-opener", "keyword-zoom", "keynote-pause", "inline-switch"}
    left_used = False
    for idx, b in enumerate(beats):
        st = float(b.get("start", 0))
        ed = float(b.get("end", 0))
        if ed <= st:
            continue
        kind = b.get("kind") or "seal"
        if b.get("bleed") or kind == "band-contrast":
            segs.append({"start": st, "end": ed, "visible": False, "pose": "idle", "accent": "blue", "dock": "right", "fadeIn": False, "fadeOut": False})
        elif idx == 0:
            d0 = str(b.get("avatarDock") or ("hero" if kind in hero_opener_kinds else "right"))
            segs.append({"start": st, "end": ed, "visible": True, "pose": "talk", "accent": "blue", "dock": d0, "fadeIn": True, "fadeOut": False})
        elif idx == n - 1:
            segs.append({"start": st, "end": ed, "visible": True, "pose": "talk", "accent": "emerald", "dock": str(b.get("avatarDock") or "right"), "fadeIn": True, "fadeOut": False})
        elif kind in hide_kinds:
            segs.append({"start": st, "end": ed, "visible": False, "pose": "idle", "accent": "blue", "dock": "right", "fadeIn": False, "fadeOut": False})
        elif kind in think_kinds:
            dk = str(b.get("avatarDock") or ("left" if not left_used and idx >= 2 else "right"))
            if dk == "left":
                left_used = True
            segs.append({"start": st, "end": ed, "visible": True, "pose": "think", "accent": "amber", "dock": dk, "fadeIn": True, "fadeOut": True})
        elif kind in point_kinds:
            segs.append({"start": st, "end": ed, "visible": True, "pose": "point", "accent": "emerald", "dock": str(b.get("avatarDock") or "right"), "fadeIn": True, "fadeOut": True})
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
                "dock": str(b.get("avatarDock") or "right"),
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


def _fill_snippet_placeholders(template_html: str, props: dict) -> str:
    def _repl(m: re.Match[str]) -> str:
        key = m.group(1).strip()
        val = props.get(key, "")
        return html_lib.escape(str(val if val is not None else ""))

    return re.sub(r"\{\{\s*([a-zA-Z0-9_.-]+)\s*\}\}", _repl, template_html)


def _hydrate_external_page_beat(b: dict, plan_dir: Path | None) -> None:
    """将 kind='custom' 的外部独立单镜 HTML 文件（pageFile）按确定性 frame(t) 契约内联为 html/css/snippetScript。"""
    page_ref = b.get("pageFile")
    if not page_ref or not isinstance(page_ref, str):
        return
    raw_p = page_ref.strip()
    clean_p = unquote(raw_p[7:]) if raw_p.startswith("file://") else unquote(raw_p)
    cand = Path(clean_p)
    if not cand.is_absolute():
        if plan_dir is None:
            raise ValueError(f"[{b.get('id')}] 相对 pageFile 需要 plan_dir 上下文：{page_ref}")
        cand = (plan_dir / cand).resolve()
    if not cand.is_file():
        raise FileNotFoundError(f"[{b.get('id')}] 未找到引用的独立单镜 pageFile：{page_ref}（查找路径：{cand}）")
    raw_src = cand.read_text(encoding="utf-8")

    styles = re.findall(r"<style[^>]*>([\s\S]*?)</style>", raw_src, flags=re.IGNORECASE)
    scripts = re.findall(r"<script[^>]*>([\s\S]*?)</script>", raw_src, flags=re.IGNORECASE)
    body_match = re.search(r"<body[^>]*>([\s\S]*?)</body>", raw_src, flags=re.IGNORECASE)
    body_html = body_match.group(1) if body_match else raw_src
    body_html = re.sub(r"<style[^>]*>[\s\S]*?</style>", "", body_html, flags=re.IGNORECASE)
    body_html = re.sub(r"<script[^>]*>[\s\S]*?</script>", "", body_html, flags=re.IGNORECASE)
    body_html = re.sub(r"</?(?:!doctype|html|head|meta|title)[^>]*>", "", body_html, flags=re.IGNORECASE).strip()

    # 以 pageFile 所在目录为基准解析 HTML <img src="..."> 与 CSS url(...) 相对路径
    def _img_repl(m: re.Match[str]) -> str:
        prefix, url, quote = m.group(1), m.group(2), m.group(3)
        return f"{prefix}{_resolve_uri(url.strip(), cand.parent)}{quote}"

    body_html = re.sub(r'(<img[^>]+src=["\'])([^"\']+)(["\'])', _img_repl, body_html, flags=re.IGNORECASE)

    bid_str = str(b.get("id") or f"pf-{cand.stem}")
    safe_bid = re.sub(r"[^a-zA-Z0-9_-]", "_", bid_str)
    esc_bid = bid_str.replace("\\", "\\\\").replace('"', '\\"')

    def _scope_page_css(raw_css: str) -> str:
        def _css_url_repl(m: re.Match[str]) -> str:
            q = m.group(1) or ""
            u = (m.group(2) or "").strip()
            if not u or u.startswith(("data:", "http://", "https://", "file://", "#")):
                return m.group(0)
            resolved = _resolve_uri(u, cand.parent)
            return f"url({q}{resolved}{q})"

        css_txt = re.sub(r"""url\(\s*(['"]?)([^'")]+)\1\s*\)""", _css_url_repl, raw_css, flags=re.IGNORECASE)
        # 提取并命名空间化 @keyframes，防止多镜同名关键帧互相覆盖
        kf_names: list[str] = []

        def _kf_decl_repl(m: re.Match[str]) -> str:
            at_kw, name = m.group(1), m.group(2)
            kf_names.append(name)
            return f"{at_kw} pf_{safe_bid}_{name}"

        css_txt = re.sub(r"(@(?:-webkit-)?keyframes)\s+([a-zA-Z_][a-zA-Z0-9_-]*)", _kf_decl_repl, css_txt)
        for kfn in set(kf_names):
            css_txt = re.sub(
                rf"(?<![a-zA-Z0-9_-]){re.escape(kfn)}(?![a-zA-Z0-9_-])",
                f"pf_{safe_bid}_{kfn}",
                css_txt,
            )
        # 将顶层 body / :root 选择器映射至当前拍根节点，其余规则包裹在 [data-beat-id="..."] 原生 CSS 嵌套作用域内
        css_txt = re.sub(r"(^|[},]\s*)(?:body|:root)(?=\s*\{)", r"\1&", css_txt, flags=re.MULTILINE)
        return f'[data-beat-id="{esc_bid}"] {{\n{css_txt}\n}}'

    if not b.get("layoutTag"):
        b["layoutTag"] = f"page:{cand.stem}"
    if not b.get("css") and styles:
        b["css"] = "\n".join(_scope_page_css(s.strip()) for s in styles if s.strip())
    if not b.get("html") and body_html:
        b["html"] = body_html
    if not b.get("snippetScript") and scripts:
        js_code = "\n".join(sc.strip() for sc in scripts if sc.strip())
        # 兼容 OpenFilm window.film = { frame(t) } 与直接声明 function frame(t, inner, beat, ctx)
        wrapper = (
            "const __localFilm = {};\n"
            "const window_film_prev = typeof window !== 'undefined' ? window.film : undefined;\n"
            f"{js_code}\n"
            "const __fn = (typeof frame === 'function' ? frame : "
            "((typeof window !== 'undefined' && window.film && typeof window.film.frame === 'function') ? window.film.frame : null));\n"
            "if (typeof window !== 'undefined' && window_film_prev === undefined && window.film) { delete window.film; }\n"
            "if (__fn) { __fn(ctx.local, inner, beat, ctx); }"
        )
        b["snippetScript"] = wrapper


def parse_video_clip_ref(raw_video: str, plan_dir: Path) -> tuple[Path, float | None, float | None]:
    """解析 video-clip 的路径与可选 OpenFilm 风格 #t=in,out 媒体片段参数。"""
    raw = raw_video.strip()
    frag_in: float | None = None
    frag_out: float | None = None
    if "#t=" in raw:
        base_part, frag = raw.split("#t=", 1)
        frag = frag.split("&", 1)[0].strip()
        parts = [x.strip() for x in frag.split(",")]
        if parts and parts[0]:
            frag_in = float(parts[0])
        if len(parts) >= 2 and parts[1]:
            frag_out = float(parts[1])
        raw = base_part.strip()
    clean = unquote(raw[7:]) if raw.startswith("file://") else unquote(raw)
    vp = Path(clean)
    if not vp.is_absolute():
        vp = (plan_dir / vp).resolve()
    return vp, frag_in, frag_out


def prepare_video_clips(plan: dict, plan_dir: Path, out_dir: Path, target_fps: int = 18) -> None:
    """为 kind='video-clip' 原片切片预解包确定性帧缓存，实现 0 异步卡顿与双层转场/手绘标注/联系表同舞台融合。"""
    beats = plan.get("beats") or []
    clip_beats = [b for b in beats if isinstance(b, dict) and b.get("kind") == "video-clip"]
    if not clip_beats:
        return
    ffmpeg = find_ffmpeg()
    if ffmpeg is None:
        raise RuntimeError("video-clip 需要本机或工作台内置 ffmpeg，当前未找到")
    aspect = plan.get("aspect", "3:4")
    default_max_w = 1280 if aspect == "3:4" else 1660
    cache_root = out_dir / ".vclip_cache"
    cache_root.mkdir(parents=True, exist_ok=True)

    for b in clip_beats:
        bid = b.get("id") or "vclip"
        needs_hd = bool(
            b.get("bleed")
            or b.get("focusRect")
            or b.get("camera")
            or float(b.get("zoomTo") or 1.0) > 1.15
        )
        beat_max_w = 1920 if needs_hd else default_max_w
        qv = "2" if needs_hd else "3"
        raw_v = b.get("video")
        if not raw_v or not isinstance(raw_v, str):
            raise ValueError(f"[{bid}] kind='video-clip' 缺少有效的 video 字段")
        vp, frag_in, frag_out = parse_video_clip_ref(raw_v, plan_dir)
        if not vp.is_file():
            raise FileNotFoundError(f"[{bid}] video-clip 引用的原片不存在：{vp}")
        b_dur = max(0.2, float(b.get("end", 0)) - float(b.get("start", 0)))
        speed = max(0.1, min(10.0, float(b.get("speed") or 1.0)))
        clip_in = float(b["clipIn"]) if b.get("clipIn") is not None else (frag_in if frag_in is not None else 0.0)
        if b.get("clipOut") is not None:
            clip_out = float(b["clipOut"])
        elif frag_out is not None:
            clip_out = frag_out
        else:
            clip_out = clip_in + b_dur * speed
        if clip_out <= clip_in:
            raise ValueError(f"[{bid}] video-clip 区间无效：clipIn={clip_in}, clipOut={clip_out}")
        src_span = clip_out - clip_in
        eff_fps = max(10, min(24, int(target_fps)))
        # 输出舞台侧每秒 eff_fps 帧，考虑 speed 倍速后对原片采样率为 eff_fps / speed
        src_extract_fps = max(2.0, eff_fps / speed)
        st_stat = vp.stat()
        sig = f"{vp}:{st_stat.st_mtime_ns}:{st_stat.st_size}:{clip_in:.3f}:{clip_out:.3f}:{speed:.3f}:{eff_fps}:{beat_max_w}"
        key = hashlib.sha1(sig.encode("utf-8")).hexdigest()[:14]
        cdir = cache_root / f"{vp.stem[:18]}-{key}"
        frames = sorted(cdir.glob("f_*.jpg"))
        if not frames:
            cdir.mkdir(parents=True, exist_ok=True)
            vf = f"fps={src_extract_fps:.4f},scale='min({beat_max_w},iw)':-2"
            subprocess.run(
                [
                    ffmpeg, "-y", "-loglevel", "error",
                    "-ss", f"{clip_in:.3f}",
                    "-t", f"{src_span:.3f}",
                    "-i", str(vp),
                    "-vf", vf,
                    "-q:v", qv,
                    str(cdir / "f_%04d.jpg"),
                ],
                check=True,
            )
            frames = sorted(cdir.glob("f_*.jpg"))
        if not frames:
            raise RuntimeError(f"[{bid}] video-clip 从 {vp.name} 抽取帧序列为空（区间 {clip_in:.2f}s–{clip_out:.2f}s）")
        uris = [f.resolve().as_uri() for f in frames]
        b["_vclipFrames"] = uris
        b["_vclipFps"] = eff_fps
        b["poster"] = uris[len(uris) // 2]


def hydrate_custom_snippets(plan: dict, plan_dir: Path | None = None) -> dict:
    """将 kind='custom' 声明的 snippet 或外部独立 pageFile 水合为可渲染的 html/css/snippetScript。"""
    cloned = copy.deepcopy(plan)
    for b in cloned.get("beats") or []:
        if b.get("kind") != "custom":
            continue
        if b.get("pageFile"):
            _hydrate_external_page_beat(b, plan_dir=plan_dir)
        snip_ref = b.get("snippet")
        if not snip_ref or not isinstance(snip_ref, str):
            continue
        cand = Path(snip_ref)
        if not cand.suffix:
            cand = CUSTOM_SNIPPETS_DIR / f"{snip_ref}.json"
        elif not cand.is_absolute():
            if (CUSTOM_SNIPPETS_DIR / cand).exists():
                cand = CUSTOM_SNIPPETS_DIR / cand
            elif plan_dir is not None:
                cand = (plan_dir / cand).resolve()
        if not cand.exists():
            raise FileNotFoundError(f"未找到引用的 custom snippet 片段：{snip_ref}（查找路径：{cand}）")
        snip = json.loads(cand.read_text(encoding="utf-8"))
        merged_props = copy.deepcopy(snip.get("defaultProps") or {})
        if isinstance(b.get("props"), dict):
            merged_props.update(b["props"])
        if not b.get("layoutTag") and snip.get("layoutTag"):
            b["layoutTag"] = snip["layoutTag"]
        if not b.get("html") and snip.get("html"):
            b["html"] = _fill_snippet_placeholders(str(snip["html"]), merged_props)
        if not b.get("css") and snip.get("css"):
            b["css"] = str(snip["css"])
        if not b.get("snippetScript") and snip.get("updateScript"):
            b["snippetScript"] = str(snip["updateScript"])
    return cloned


def normalize_plan_media_uris(plan: dict, plan_dir: Path) -> dict:
    """将剧本中相对路径素材统一转为 file:// 绝对 URI，并水合 custom-snippets 隐喻道具。"""
    cloned = hydrate_custom_snippets(plan, plan_dir=plan_dir)
    for b in cloned.get("beats") or []:
        for k in ("image", "media", "src", "img", "poster", "pageFile"):
            if isinstance(b.get(k), str) and b[k].strip():
                b[k] = _resolve_uri(b[k].strip(), plan_dir)
        if isinstance(b.get("video"), str) and b["video"].strip():
            raw_vid = b["video"].strip()
            if "#t=" in raw_vid:
                v_base, v_frag = raw_vid.split("#t=", 1)
                b["video"] = f"{_resolve_uri(v_base.strip(), plan_dir)}#t={v_frag}"
            else:
                b["video"] = _resolve_uri(raw_vid, plan_dir)
        if isinstance(b.get("images"), list):
            b["images"] = [
                _resolve_uri(x.strip(), plan_dir) if isinstance(x, str) else x
                for x in b["images"]
            ]
        if isinstance(b.get("hero"), dict) and isinstance(b["hero"].get("image"), str) and b["hero"]["image"].strip():
            b["hero"]["image"] = _resolve_uri(b["hero"]["image"].strip(), plan_dir)
        for side in ("left", "right"):
            if isinstance(b.get(side), dict) and isinstance(b[side].get("image"), str) and b[side]["image"].strip():
                b[side]["image"] = _resolve_uri(b[side]["image"].strip(), plan_dir)
        for arr_key in ("shots", "steps", "cards"):
            if isinstance(b.get(arr_key), list):
                for item in b[arr_key]:
                    if isinstance(item, dict) and isinstance(item.get("image"), str) and item["image"].strip():
                        item["image"] = _resolve_uri(item["image"].strip(), plan_dir)
        if isinstance(b.get("html"), str) and b["html"]:
            def _repl(m: re.Match[str]) -> str:
                prefix, url, quote = m.group(1), m.group(2), m.group(3)
                return f"{prefix}{_resolve_uri(url.strip(), plan_dir)}{quote}"
            b["html"] = re.sub(r'(<img[^>]+src=["\'])([^"\']+)(["\'])', _repl, b["html"], flags=re.IGNORECASE)
    return cloned


def align_whisper_to_script(
    whisper_res: dict,
    script_text: str | None,
    silence_gaps: list[tuple[float, float]],
    min_match_ratio: float = 0.80,
) -> dict:
    """将本机 mlx_whisper 真实物理词级时间戳与定稿原文强制对齐（字面认原稿零错字，秒数认本机模型+10ms声学静音波形）。"""
    import difflib

    raw_tokens: list[dict] = []
    for seg in whisper_res.get("segments") or []:
        if not isinstance(seg, dict):
            continue
        seg_words = seg.get("words")
        if isinstance(seg_words, list) and seg_words:
            for w in seg_words:
                if isinstance(w, dict) and w.get("word") is not None and w.get("start") is not None:
                    txt = str(w.get("word") or "").strip()
                    if txt:
                        raw_tokens.append({
                            "text": txt,
                            "start": float(w["start"]),
                            "end": float(w.get("end", w["start"])),
                        })
        elif seg.get("text") is not None and seg.get("start") is not None:
            txt = str(seg.get("text") or "").strip()
            if txt:
                raw_tokens.append({
                    "text": txt,
                    "start": float(seg["start"]),
                    "end": float(seg.get("end", seg["start"])),
                })

    # 先对 Whisper 原始词做声学静音槽上升沿校准，消除句首吞静音偏移
    cal_tokens = copy.deepcopy(raw_tokens)
    fixed_onset = 0
    for tok in cal_tokens:
        st, ed = float(tok["start"]), float(tok["end"])
        for g0, g1 in silence_gaps:
            if (st < g0 and ed >= g1 - 0.06) or (g0 - 0.04 <= st < g1 - 0.03):
                new_st = round(g1, 4)
                if new_st > st + 0.03:
                    tok["start"] = new_st
                    tok["end"] = round(max(ed, new_st + 0.06), 4)
                    fixed_onset += 1
                break

    if not script_text or not script_text.strip():
        sent_objs = []
        segs = [s for s in (whisper_res.get("segments") or []) if isinstance(s, dict) and (s.get("text") or "").strip()]
        cut_windows = []
        for idx, seg in enumerate(segs):
            st = round(float(seg.get("start", 0.0)), 4)
            ed = round(float(seg.get("end", st)), 4)
            nxt_st = round(float(segs[idx + 1].get("start", ed)), 4) if idx + 1 < len(segs) else ed
            gap = round(max(0.0, nxt_st - ed), 4)
            rec_cut = round(ed + gap * 0.5, 3) if gap > 0.02 else round(ed, 3)
            sent_objs.append({
                "index": idx + 1,
                "text": str(seg.get("text") or "").strip(),
                "start": st,
                "end": ed,
                "gapAfter": gap,
                "safeCutWindow": [round(ed, 3), round(max(ed, nxt_st), 3)],
                "recommendedCut": rec_cut,
            })
            if idx + 1 < len(segs):
                cut_windows.append({
                    "afterSentence": idx + 1,
                    "start": round(ed, 3),
                    "end": round(max(ed, nxt_st), 3),
                    "duration": gap,
                    "recommendedCut": rec_cut,
                })
        return {
            "alignmentSource": "local-mlx-whisper",
            "scriptAligned": False,
            "matchRatio": 1.0,
            "onsetCalibratedCount": fixed_onset,
            "silenceGapCount": len(silence_gaps),
            "words": [
                {"id": f"w{i+1}", "text": t["text"], "start": round(t["start"], 4), "end": round(t["end"], 4)}
                for i, t in enumerate(cal_tokens)
            ],
            "sentences": sent_objs,
            "cutWindows": cut_windows,
            "segments": whisper_res.get("segments") or [],
        }

    # 清洗定稿原文（去除 <#0.6#> 停顿码）并切分为自然句子 + 词元（英文/数字/斜杠词成块，中文单字成块）
    clean_script = re.sub(r"<#\d+(?:\.\d+)?#>", " ", script_text)
    raw_sents = [
        s.strip()
        for s in re.split(r"(?<=[。！？!?；;\n])\s*|\n+", clean_script)
        if _normalize_match_text(s)
    ]
    if not raw_sents:
        raise ValueError("传入的 --script 定稿原文不含有效正文字符")
    if not cal_tokens:
        raise ValueError("本机 mlx_whisper 未从音频中识别出任何语音词元，无法与原稿校对")

    # 展开 Whisper 字符级时间轴 w_chars: [(norm_ch, start, end)]
    w_chars: list[tuple[str, float, float]] = []
    for tok in cal_tokens:
        nt = _normalize_match_text(tok["text"])
        if not nt:
            continue
        st, ed = float(tok["start"]), max(float(tok["start"]) + 0.02, float(tok["end"]))
        span = (ed - st) / len(nt)
        for ci, ch in enumerate(nt):
            w_chars.append((ch, st + ci * span, st + (ci + 1) * span))

    if not w_chars:
        raise ValueError("本机 mlx_whisper 词元归一化后为空，无法对齐")

    # 将定稿每句拆成原子显示词元（保留 /plan、Gemini、4、中文单字的原稿精确拼写）
    token_pat = re.compile(r"/[A-Za-z0-9_-]+|[A-Za-z0-9]+(?:\.[A-Za-z0-9]+)*|[\u4e00-\u9fff]")
    script_units: list[dict] = []
    s_chars: list[tuple[str, int]] = []  # (norm_char, unit_idx)
    for s_idx, s_txt in enumerate(raw_sents):
        matches = list(token_pat.finditer(s_txt))
        for m in matches:
            surface = m.group(0)
            nt = _normalize_match_text(surface)
            if not nt:
                continue
            u_idx = len(script_units)
            script_units.append({"text": surface, "norm": nt, "sentIdx": s_idx, "charIndices": []})
            for ch in nt:
                c_idx = len(s_chars)
                s_chars.append((ch, u_idx))
                script_units[u_idx]["charIndices"].append(c_idx)

    s_str = "".join(c[0] for c in s_chars)
    w_str = "".join(c[0] for c in w_chars)
    matcher = difflib.SequenceMatcher(None, s_str, w_str, autojunk=False)
    ratio = round(float(matcher.ratio()), 4)
    if ratio < min_match_ratio:
        raise ValueError(
            f"定稿原文与本机 mlx_whisper 音频识别对齐率过低（{ratio:.1%} < {min_match_ratio:.0%} 硬底线），"
            "疑似传错文稿或音频漏段，已停止输出以防时间轴错位"
        )

    s_times: list[tuple[float, float]] = [(0.0, 0.0)] * len(s_chars)
    audio_end = w_chars[-1][2]
    opcodes = matcher.get_opcodes()
    for tag_op, i1, i2, j1, j2 in opcodes:
        if tag_op == "equal":
            for k in range(i2 - i1):
                _, wst, wed = w_chars[j1 + k]
                s_times[i1 + k] = (wst, wed)
        elif tag_op in ("replace", "insert"):
            n_s = i2 - i1
            if n_s <= 0:
                continue
            if j2 > j1:
                t0 = w_chars[j1][1]
                t1 = w_chars[j2 - 1][2]
            else:
                t0 = w_chars[j1 - 1][2] if j1 > 0 else (w_chars[0][1] if w_chars else 0.0)
                t1 = w_chars[j1][1] if j1 < len(w_chars) else audio_end
                if t1 < t0 + 0.04:
                    t1 = min(audio_end, t0 + 0.04 * n_s)
            step_t = max(0.01, (t1 - t0) / n_s)
            for k in range(n_s):
                st_k = t0 + k * step_t
                s_times[i1 + k] = (st_k, min(max(t1, st_k + 0.01), st_k + step_t))

    aligned_words: list[dict] = []
    last_ed = 0.0
    for u_i, unit in enumerate(script_units):
        c_idxs = unit["charIndices"]
        st = s_times[c_idxs[0]][0]
        ed = s_times[c_idxs[-1]][1]
        # 句首首词再次贴合声学静音槽上升沿，确保句间气口不被前句尾韵吞掉
        is_sent_head = (u_i == 0) or (script_units[u_i - 1]["sentIdx"] != unit["sentIdx"])
        if is_sent_head:
            for g0, g1 in silence_gaps:
                if (st < g0 and ed >= g1 - 0.05) or (g0 - 0.05 <= st < g1 - 0.02):
                    st = g1
                    ed = max(ed, st + 0.06)
                    break
        if st < last_ed:
            st = last_ed
        if ed <= st:
            ed = st + 0.04
        last_ed = ed
        aligned_words.append({
            "id": f"w{u_i + 1}",
            "text": unit["text"],
            "start": round(st, 4),
            "end": round(ed, 4),
            "sentIdx": unit["sentIdx"],
        })

    sent_objs = []
    cut_windows = []
    for s_idx, s_txt in enumerate(raw_sents):
        sw = [w for w in aligned_words if w["sentIdx"] == s_idx]
        if not sw:
            continue
        st = sw[0]["start"]
        ed = sw[-1]["end"]
        # 若句尾紧邻真实静音槽起点，收敛句尾到静音起点，留出干净气口
        for g0, g1 in silence_gaps:
            if ed - 0.14 <= g0 <= ed + 0.08 and g1 > g0 + 0.08:
                ed = round(max(st + 0.08, min(ed, g0 + 0.02)), 4)
                sw[-1]["end"] = ed
                break
        sent_objs.append({
            "index": s_idx + 1,
            "text": s_txt,
            "start": round(st, 4),
            "end": round(ed, 4),
        })

    for idx, sobj in enumerate(sent_objs):
        ed = sobj["end"]
        nxt_st = sent_objs[idx + 1]["start"] if idx + 1 < len(sent_objs) else ed
        gap = round(max(0.0, nxt_st - ed), 4)
        rec_cut = round(ed + gap * 0.5, 3) if gap >= 0.04 else round(ed, 3)
        sobj["gapAfter"] = gap
        sobj["safeCutWindow"] = [round(ed, 3), round(max(ed, nxt_st), 3)]
        sobj["recommendedCut"] = rec_cut
        if idx + 1 < len(sent_objs):
            cut_windows.append({
                "afterSentence": sobj["index"],
                "prevTail": sobj["text"][-10:],
                "nextHead": sent_objs[idx + 1]["text"][:10],
                "start": round(ed, 3),
                "end": round(max(ed, nxt_st), 3),
                "duration": gap,
                "recommendedCut": rec_cut,
            })

    clean_words = [
        {"id": w["id"], "text": w["text"], "start": w["start"], "end": w["end"]}
        for w in aligned_words
    ]
    return {
        "alignmentSource": "local-mlx-whisper",
        "scriptAligned": True,
        "matchRatio": ratio,
        "onsetCalibratedCount": fixed_onset,
        "silenceGapCount": len(silence_gaps),
        "words": clean_words,
        "sentences": sent_objs,
        "cutWindows": cut_windows,
        "segments": whisper_res.get("segments") or [],
    }


def cmd_prep(args: argparse.Namespace) -> int:
    if not run_doctor(require_render_deps=False):
        return 1
    audio_in = Path(args.audio).expanduser().resolve()
    out_dir = Path(args.out_dir).expanduser().resolve()
    out_dir.mkdir(parents=True, exist_ok=True)
    if not audio_in.exists():
        print(f"未找到音频文件：{audio_in}", file=sys.stderr)
        return 1

    script_txt: str | None = None
    if getattr(args, "script", None):
        sp = Path(args.script).expanduser().resolve()
        if not sp.is_file():
            print(f"❌ 指定的定稿原文 --script 不存在：{sp}", file=sys.stderr)
            return 1
        script_txt = sp.read_text(encoding="utf-8")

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
    print(f"正在运行本机 mlx_whisper 物理时间轴校对（模型：{model_repo}）...")

    try:
        import mlx_whisper  # type: ignore
    except ImportError:
        print("❌ 当前 Python 环境未安装 mlx_whisper，请先安装或指定正确 Python 环境", file=sys.stderr)
        return 1

    res = mlx_whisper.transcribe(str(wav_out), path_or_hf_repo=model_repo, language="zh", word_timestamps=True)
    sil_gaps = extract_audio_silence_gaps(wav_out)
    min_ratio = float(getattr(args, "min_match_ratio", 0.80) or 0.80)
    try:
        payload = align_whisper_to_script(res, script_txt, sil_gaps, min_match_ratio=min_ratio)
    except ValueError as exc:
        print(f"❌ 本机语音与原稿校对失败：{exc}", file=sys.stderr)
        return 1

    words_out = out_dir / "words.json"
    atomic_write_text(words_out, json.dumps(payload, ensure_ascii=False, indent=2) + "\n")

    cut_out = out_dir / "cut_windows.json"
    atomic_write_text(cut_out, json.dumps(payload.get("cutWindows") or [], ensure_ascii=False, indent=2) + "\n")

    sent_lines = []
    for sobj in payload.get("sentences") or []:
        st = float(sobj["start"])
        ed = float(sobj["end"])
        gap = float(sobj.get("gapAfter", 0.0))
        rcut = float(sobj.get("recommendedCut", ed))
        txt = sobj["text"]
        sent_lines.append(
            f"{int(sobj['index']):02d} [{st:6.2f} -> {ed:6.2f}] (气口 {gap:.2f}s | 建议切点 {rcut:6.2f}s) {txt}"
        )
    sent_out = out_dir / "sentences.txt"
    atomic_write_text(sent_out, "\n".join(sent_lines) + "\n")

    mode_str = f"原稿强制校对(匹配率 {payload['matchRatio']:.1%})" if payload["scriptAligned"] else "纯语音离线识别"
    print(f"✅ 本机词级时间轴校对完成 [{mode_str}]：{words_out}（{len(payload['words'])} 词 / {len(sent_lines)} 句）")
    print(f"   句级时间与建议切镜气口表：{sent_out}（静音槽 {len(sil_gaps)} 处 -> {cut_out.name}）")
    print("\n".join(sent_lines[:24]))
    if len(sent_lines) > 24:
        print(f"... 共 {len(sent_lines)} 句，完整列表见 {sent_out}")
    return 0


SWIFT_VISION_OCR_SRC = r'''
import Foundation
import Vision
import AppKit

let args = CommandLine.arguments
guard args.count >= 2 else {
    fputs("missing image path\n", stderr)
    exit(2)
}
let imgPath = args[1]
let queries = Array(args.dropFirst(2))
let url = URL(fileURLWithPath: imgPath)

var outItems: [[String: Any]] = []
let req = VNRecognizeTextRequest { request, error in
    if let err = error {
        fputs("vision error: \(err)\n", stderr)
        exit(1)
    }
    guard let obsList = request.results as? [VNRecognizedTextObservation] else { return }
    for obs in obsList {
        guard let top = obs.topCandidates(1).first else { continue }
        let fullStr = top.string
        let fullBox = obs.boundingBox
        // 左下原点转左上原点归一化 [0, 1]
        let fx = max(0.0, min(1.0, Double(fullBox.origin.x)))
        let fy = max(0.0, min(1.0, Double(1.0 - fullBox.origin.y - fullBox.size.height)))
        let fw = max(0.001, min(1.0 - fx, Double(fullBox.size.width)))
        let fh = max(0.001, min(1.0 - fy, Double(fullBox.size.height)))
        var matchedSubs: [[String: Any]] = []
        for q in queries where !q.isEmpty {
            if let r = fullStr.range(of: q, options: [.caseInsensitive]) {
                if let subObs = try? top.boundingBox(for: r) {
                    let b = subObs.boundingBox
                    let sx = max(0.0, min(1.0, Double(b.origin.x)))
                    let sy = max(0.0, min(1.0, Double(1.0 - b.origin.y - b.size.height)))
                    let sw = max(0.001, min(1.0 - sx, Double(b.size.width)))
                    let sh = max(0.001, min(1.0 - sy, Double(b.size.height)))
                    matchedSubs.append(["query": q, "x": sx, "y": sy, "w": sw, "h": sh])
                } else {
                    matchedSubs.append(["query": q, "x": fx, "y": fy, "w": fw, "h": fh])
                }
            }
        }
        outItems.append([
            "text": fullStr,
            "confidence": Double(top.confidence),
            "x": fx, "y": fy, "w": fw, "h": fh,
            "subMatches": matchedSubs
        ])
    }
}
req.recognitionLevel = .accurate
req.recognitionLanguages = ["zh-Hans", "en-US"]
req.usesLanguageCorrection = true

let handler = VNImageRequestHandler(url: url, options: [:])
do {
    try handler.perform([req])
    let data = try JSONSerialization.data(withJSONObject: outItems, options: [])
    if let s = String(data: data, encoding: .utf8) {
        print(s)
    }
} catch {
    fputs("perform failed: \(error)\n", stderr)
    exit(1)
}
'''


def format_ocr_box_presets(x: float, y: float, w: float, h: float, text: str, query: str | None = None) -> dict:
    """将左上原点 [0..1] OCR 包围盒同时格式化为 focusRect(0..1)、circle(0..100中心) 与 highlight(0..100左上) 三套即插即用配置。"""
    cx_pct = (x + w * 0.5) * 100.0
    cy_pct = (y + h * 0.5) * 100.0
    cw_pct = min(96.0, max(6.0, w * 100.0 + 3.4))
    ch_pct = min(96.0, max(4.2, h * 100.0 + 2.6))
    hx_pct = max(0.0, x * 100.0 - 0.6)
    hy_pct = max(0.0, y * 100.0 - 0.35)
    hw_pct = min(100.0 - hx_pct, w * 100.0 + 1.2)
    hh_pct = min(100.0 - hy_pct, max(2.2, h * 100.0 + 0.7))
    res = {
        "text": text,
        "focusRect": {
            "x": round(x, 4),
            "y": round(y, 4),
            "w": round(w, 4),
            "h": round(h, 4),
        },
        "annotationCircle": {
            "type": "circle",
            "space": "media",
            "x": round(cx_pct, 2),
            "y": round(cy_pct, 2),
            "w": round(cw_pct, 2),
            "h": round(ch_pct, 2),
        },
        "annotationHighlight": {
            "type": "highlight",
            "space": "media",
            "x": round(hx_pct, 2),
            "y": round(hy_pct, 2),
            "w": round(hw_pct, 2),
            "h": round(hh_pct, 2),
        },
    }
    if query is not None:
        res["matchedQuery"] = query
    return res


def run_vision_locate(image_path: Path, queries: list[str] | None = None) -> dict:
    swift_bin = shutil.which("swift") or "/usr/bin/swift"
    if not Path(swift_bin).exists():
        raise RuntimeError("当前系统未找到 /usr/bin/swift，无法调用 macOS 原生 Vision OCR")
    if not image_path.is_file():
        raise FileNotFoundError(f"未找到待定位图片：{image_path}")
    q_list = [q.strip() for q in (queries or []) if q and q.strip()]
    proc = subprocess.run(
        [swift_bin, "-e", SWIFT_VISION_OCR_SRC, str(image_path), *q_list],
        capture_output=True,
        text=True,
        timeout=60,
    )
    if proc.returncode != 0:
        raise RuntimeError(f"macOS Vision OCR 执行失败：{proc.stderr.strip()}")
    raw_items = json.loads(proc.stdout.strip() or "[]")
    all_lines = []
    hits = []
    for item in raw_items:
        txt = str(item.get("text") or "")
        preset = format_ocr_box_presets(float(item["x"]), float(item["y"]), float(item["w"]), float(item["h"]), txt)
        preset["confidence"] = round(float(item.get("confidence", 1.0)), 3)
        all_lines.append(preset)
        for sm in item.get("subMatches") or []:
            hits.append(
                format_ocr_box_presets(
                    float(sm["x"]), float(sm["y"]), float(sm["w"]), float(sm["h"]), txt, query=str(sm.get("query") or "")
                )
            )
    return {
        "image": str(image_path),
        "lineCount": len(all_lines),
        "queries": q_list,
        "matches": hits if q_list else all_lines,
        "allLines": all_lines if q_list else None,
    }


def cmd_locate(args: argparse.Namespace) -> int:
    img_p = Path(args.image).expanduser().resolve()
    try:
        res = run_vision_locate(img_p, args.query or [])
    except Exception as exc:
        print(f"❌ {exc}", file=sys.stderr)
        return 1
    out_obj = {k: v for k, v in res.items() if v is not None}
    js = json.dumps(out_obj, ensure_ascii=False, indent=2)
    if getattr(args, "out", None):
        out_p = Path(args.out).expanduser().resolve()
        out_p.parent.mkdir(parents=True, exist_ok=True)
        atomic_write_text(out_p, js + "\n")
        print(f"✅ Vision OCR 坐标已写入：{out_p}（共识别 {res['lineCount']} 行，命中 {len(res['matches'])} 处）")
    else:
        print(js)
    return 0


def derive_sfx_events(plan: dict, duration: float) -> dict:
    sys.path.insert(0, str(SCRIPTS_DIR))
    from sfx_mixer import compute_deterministic_seed, get_skin_sfx_profile, variant_for_beat  # type: ignore

    skin_id = str(plan.get("skin") or "").strip() or None
    profile = get_skin_sfx_profile(skin_id)
    seed = int(plan.get("sfxSeed")) if plan.get("sfxSeed") is not None else compute_deterministic_seed(plan)

    if isinstance(plan.get("events"), list) and plan["events"]:
        evs = [e for e in plan["events"] if float(e.get("t", 0)) < duration]
        return {
            "duration": duration,
            "skin": skin_id or profile.get("skin", "default"),
            "sfxProfile": profile,
            "seed": seed,
            "events": evs,
        }

    evs: list[dict] = []
    beats = plan.get("beats") or []

    def add_ev(t_val: float, sfx_name: str, tier: str, bid: str) -> None:
        if 0.0 <= t_val < duration:
            evs.append(
                {
                    "t": round(t_val, 2),
                    "sfx": sfx_name,
                    "tier": tier,
                    "beat_id": bid,
                    "variant": variant_for_beat(bid, sfx_name, len(evs)),
                }
            )

    for idx, b in enumerate(beats):
        if not isinstance(b, dict):
            continue
        bid = str(b.get("id") or f"b{idx + 1:02d}")
        st = float(b.get("start", 0))
        if st >= duration:
            continue
        if idx > 0:
            tr = b.get("transition") or b.get("carry") or "cut"
            if tr not in ("none", "cut", "dissolve"):
                sfx = "whoosh_deep" if tr in ("zoom-through", "iris-open") else "whoosh_crisp"
                add_ev(st, sfx, "t2", bid)

        # 单拍显式覆盖（支持直接写 "sfx": "custom:xxx" 或任意合法内置动作，无需重写整张 events 表）
        # Foley 铁律：无真实物理动作的静态画面不盲塞噪音（已移除 bleed 盲塞重低音与对比卡盲塞报错音）
        explicit_sfx = b.get("sfx")
        if explicit_sfx:
            at_rel = float(b.get("sfxAt", 0.45))
            tier_ov = str(b.get("sfxTier") or "t2")
            add_ev(st + at_rel, str(explicit_sfx), tier_ov, bid)
        else:
            kind = b.get("kind")
            if kind == "inline-switch":
                add_ev(st + float(b.get("flipAt", 0.85)), "switch_toggle", "t2", bid)
            elif kind == "ui-press":
                add_ev(st + float(b.get("clickAt", 0.95)) + 0.30, "toast_ding", "t2", bid)
            elif kind == "metric-tick":
                add_ev(st + 0.45, "data_tick", "t1", bid)
            elif kind == "social-proof-counter":
                add_ev(st + 0.42, "data_tick", "t1", bid)
            elif kind in ("terminal-command", "code-debug-card"):
                for k_i in range(3):
                    add_ev(st + 0.36 + k_i * 0.22, "key_tap", "t1", bid)
            elif kind == "phone-switches":
                add_ev(st + 0.56, "switch_toggle", "t1", bid)
                add_ev(st + 1.32, "toast_ding", "t1", bid)
            elif kind == "curve-thermostat":
                add_ev(st + 0.48, "slider_glide", "t1", bid)
            elif kind in ("big-stat-hook", "metrics-matrix", "cyber-dashboard", "soundwave-opener"):
                add_ev(st + 0.42, "data_tick", "t1", bid)
            elif kind == "verdict-stamp":
                add_ev(st + 0.62, "stamp_thud", "t2", bid)
            elif kind == "contrast-beat":
                add_ev(st + 0.14, "sub_impact", "t2", bid)
            elif kind == "custom" and b.get("snippet"):
                sn = str(b.get("snippet"))
                if sn == "snippet-retro-crash":
                    add_ev(st + 0.72, "error_buzz", "t2", bid)
                elif sn == "snippet-badge-peel":
                    add_ev(st + 0.65, "peel_zip", "t2", bid)

        # 多焦区推镜 focusSteps / camera 关键帧自动配光学滑推拟音 slider_glide
        for step_arr_key in ("focusSteps", "camera"):
            step_arr = b.get(step_arr_key)
            if isinstance(step_arr, list) and len(step_arr) >= 2:
                for s_i, st_item in enumerate(step_arr[1:], start=1):
                    if not isinstance(st_item, dict):
                        continue
                    raw_at = st_item.get("_resolvedLocalAt")
                    if raw_at is None:
                        raw_at = st_item.get("at") if st_item.get("at") is not None else st_item.get("time")
                    if raw_at is not None:
                        try:
                            add_ev(st + float(raw_at), "slider_glide", "t1", bid)
                        except (TypeError, ValueError):
                            pass

        for anno in (b.get("annotations") or []):
            if not isinstance(anno, dict):
                continue
            atype = str(anno.get("type") or "")
            at_s = st + float(anno.get("at", 0.5))
            if anno.get("sfx"):
                add_ev(at_s, str(anno["sfx"]), str(anno.get("sfxTier") or "t2"), bid)
            elif atype == "stamp":
                add_ev(at_s, "stamp_thud", "t3", bid)
            elif atype in ("highlight", "arrow", "circle"):
                add_ev(at_s, "marker_stroke", "t1", bid)
            elif atype == "callout":
                add_ev(at_s, "ui_pop", "t1", bid)

    return {
        "duration": duration,
        "skin": skin_id or profile.get("skin", "default"),
        "sfxProfile": profile,
        "seed": seed,
        "events": evs,
    }


def run_freeze_gate(ffmpeg: str, mp4_path: Path, draft: bool, max_freeze_sec: float = 5.0) -> tuple[bool, list[dict]]:
    """对出片跑可执行参数的 ffmpeg freezedetect 死停门禁（草稿 n=0.002，精渲 n=0.001，默认 5.0s，高于 4.5s 静态拍上限防误杀）。"""
    noise = "0.002" if draft else "0.001"
    cmd = [
        ffmpeg,
        "-i",
        str(mp4_path),
        "-vf",
        f"freezedetect=n={noise}:d={max_freeze_sec:.2f}",
        "-f",
        "null",
        "-",
    ]
    res = subprocess.run(cmd, capture_output=True, text=True)
    events: list[dict] = []
    cur: dict = {}
    for line in (res.stderr or "").splitlines():
        if "lavfi.freezedetect.freeze_start:" in line:
            cur = {"start": float(line.split("freeze_start:")[-1].strip())}
        elif "lavfi.freezedetect.freeze_duration:" in line:
            cur["duration"] = float(line.split("freeze_duration:")[-1].strip())
        elif "lavfi.freezedetect.freeze_end:" in line:
            cur["end"] = float(line.split("freeze_end:")[-1].strip())
            events.append(cur)
            cur = {}
    if cur and "start" in cur:
        events.append(cur)
    return len(events) == 0, events


def resolve_montage_config(args: argparse.Namespace, plan: dict) -> dict | None:
    """可选开场高能快剪蒙太奇开关（默认关闭；仅显式 --montage 或 plan.montage.enabled=true 时开启）。"""
    if getattr(args, "no_montage", False):
        return None
    raw_cfg = plan.get("montage")
    plan_enabled = isinstance(raw_cfg, dict) and bool(raw_cfg.get("enabled"))
    cli_enabled = bool(getattr(args, "montage", False))
    if not (cli_enabled or plan_enabled):
        return None
    cfg = copy.deepcopy(raw_cfg) if isinstance(raw_cfg, dict) else {}
    cfg["enabled"] = True
    if getattr(args, "montage_sec", None) is not None:
        cfg["targetSec"] = float(args.montage_sec)
    return cfg


def select_montage_slices(plan: dict, main_dur: float, cfg: dict) -> list[dict]:
    """从正片高能镜段抽取 5–8 个 0.8–1.1s 切片，总时长默认约 6–8s。"""
    explicit = cfg.get("slices")
    if isinstance(explicit, list) and explicit:
        out = []
        for idx, item in enumerate(explicit):
            if not isinstance(item, dict):
                continue
            st = max(0.0, min(float(item.get("start", 0.0)), max(0.0, main_dur - 0.5)))
            du = max(0.4, min(float(item.get("dur", 0.95)), main_dur - st))
            if du >= 0.4:
                out.append({"beatId": item.get("beatId") or f"slice-{idx+1}", "start": round(st, 3), "dur": round(du, 3)})
        return out

    beats = [
        b for b in (plan.get("beats") or [])
        if float(b.get("start", 0.0)) < main_dur - 0.8
    ]
    target_sec = max(4.0, min(9.0, float(cfg.get("targetSec", 6.0))))
    clip_dur = max(0.8, min(1.1, float(cfg.get("clipDur", 0.98))))
    desired = int(cfg.get("clips") or max(5, min(8, round(target_sec / clip_dur))))
    desired = max(5, min(8, desired))

    candidates: list[dict] = []
    for b in beats:
        s = float(b.get("start", 0.0))
        e = min(main_dur, float(b.get("end", s)))
        dur = e - s
        if dur < 1.05:
            continue
        eff_clip = min(clip_dur, max(0.8, dur - 0.28))
        trans_pad = float(b.get("transitionDur", 0.50)) * 0.72 if s > 0 else 0.12
        # 优先切在入场推进与动态高光区，避免切进尾段低动区
        pick_s = min(e - eff_clip - 0.06, s + max(trans_pad, min(0.55, dur * 0.16)))
        pick_s = max(s + 0.08, pick_s)
        candidates.append({"beatId": b.get("id") or "beat", "start": round(pick_s, 3), "dur": round(eff_clip, 3)})

    if not candidates:
        step = max(0.9, main_dur / desired)
        for i in range(desired):
            st = min(max(0.0, main_dur - clip_dur), i * step)
            candidates.append({"beatId": f"auto-{i+1}", "start": round(st, 3), "dur": round(min(clip_dur, main_dur - st), 3)})
        return candidates

    if len(candidates) > desired:
        idxs = [round(i * (len(candidates) - 1) / (desired - 1)) for i in range(desired)]
        chosen = [candidates[i] for i in idxs]
    else:
        chosen = list(candidates)
        # 若正片拍数少于期望片数，从较长镜头补抽尾段高潮，保证 5-8 段节奏饱满
        for b in sorted(beats, key=lambda x: float(x.get("end", 0)) - float(x.get("start", 0)), reverse=True):
            if len(chosen) >= desired:
                break
            s = float(b.get("start", 0.0))
            e = min(main_dur, float(b.get("end", s)))
            if e - s < clip_dur * 2.1:
                continue
            pick_s = max(s + 0.2, e - clip_dur - 0.15)
            chosen.append({"beatId": f"{b.get('id') or 'beat'}-b", "start": round(pick_s, 3), "dur": round(clip_dur, 3)})
        chosen.sort(key=lambda x: x["start"])
    return chosen[:8]


def _has_audio_stream(ffmpeg: str, media_path: Path) -> bool:
    ffprobe = shutil.which("ffprobe") or str(Path(ffmpeg).with_name("ffprobe"))
    if Path(ffprobe).exists():
        res = subprocess.run(
            [ffprobe, "-v", "error", "-select_streams", "a", "-show_entries", "stream=index", "-of", "csv=p=0", str(media_path)],
            capture_output=True,
            text=True,
        )
        return bool(res.stdout.strip())
    res = subprocess.run([ffmpeg, "-i", str(media_path)], capture_output=True, text=True)
    return "Audio:" in res.stderr


def build_montage_audio(
    slices: list[dict],
    out_wav: Path,
    ffmpeg: str,
    bgm_path: Path | None = None,
    profile: dict | None = None,
) -> float:
    """生成踩鼓点开场快剪伴音（每刀切点落 sub_impact 鼓点 + whoosh_crisp 推进气流，吃当前皮肤音色，不私自兜底未核许可 BGM）。"""
    sys.path.insert(0, str(SCRIPTS_DIR))
    from sfx_mixer import SR, synth  # type: ignore

    total_dur = sum(float(s["dur"]) for s in slices)
    n_samples = max(1, int(round(total_dur * SR)))
    buf = [0.0] * n_samples
    rng = random.Random(20261216)

    def mix_at(t_sec: float, samples: list[float]) -> None:
        i0 = int(round(t_sec * SR))
        for k, v in enumerate(samples):
            idx = i0 + k
            if 0 <= idx < n_samples:
                buf[idx] += v

    cursor = 0.0
    for idx, sl in enumerate(slices):
        dur = float(sl["dur"])
        # 每刀落点踩低频鼓点
        mix_at(cursor, synth("sub_impact", rng, 0.22 if idx == 0 else 0.17, profile=profile, variant=idx % 3))
        if idx > 0:
            mix_at(max(0.0, cursor - 0.09), synth("whoosh_crisp", rng, 0.12, profile=profile, variant=idx % 3))
        # 半拍轻脆节拍点
        if dur >= 0.7:
            mix_at(cursor + dur * 0.5, synth("data_tick", rng, 0.075, profile=profile, variant=idx % 3))
        cursor += dur
    # 末尾切入正片前的深气流转场
    mix_at(max(0.0, total_dur - 0.22), synth("whoosh_deep", rng, 0.15, profile=profile))

    raw_sfx = out_wav.with_suffix(".sfx.wav")
    with wave.open(str(raw_sfx), "wb") as wf:
        wf.setnchannels(2)
        wf.setsampwidth(2)
        wf.setframerate(SR)
        frames = bytearray()
        for v in buf:
            clamped = max(-0.96, min(0.96, v))
            s16 = int(round(clamped * 32767))
            frames.extend(struct.pack("<hh", s16, s16))
        wf.writeframes(bytes(frames))

    if bgm_path and bgm_path.exists():
        fade_out = max(0.0, total_dur - 0.35)
        subprocess.run(
            [
                ffmpeg, "-y", "-loglevel", "error",
                "-i", str(raw_sfx),
                "-stream_loop", "-1", "-i", str(bgm_path),
                "-filter_complex",
                f"[1:a]atrim=0:{total_dur:.3f},asetpts=PTS-STARTPTS,volume=0.22,afade=t=in:st=0:d=0.18,afade=t=out:st={fade_out:.3f}:d=0.35[bg];"
                f"[0:a][bg]amix=inputs=2:duration=first:normalize=0,alimiter=limit=0.95[out]",
                "-map", "[out]", "-ar", str(SR), "-ac", "2", str(out_wav),
            ],
            check=True,
        )
        raw_sfx.unlink(missing_ok=True)
    else:
        os.replace(raw_sfx, out_wav)
    return total_dur


def prepend_opening_montage(
    *,
    ffmpeg: str,
    stage_html: Path,
    main_mp4: Path,
    plan: dict,
    main_dur: float,
    montage_cfg: dict,
    out_dir: Path,
    tag: str,
    draft: bool,
    bgm_path: Path | None = None,
) -> tuple[float, list[dict]]:
    """把高能快剪蒙太奇拼装并插在正片开头，返回 (montage_dur, slices)。有字幕时默认无字幕直出预告切片。"""
    slices = select_montage_slices(plan, main_dur, montage_cfg)
    if not slices:
        return 0.0, []

    fps = 24 if draft else 30
    has_visible_subs = any(
        isinstance(s, dict) and s.get("text") and not s.get("hide_sub")
        for s in (plan.get("subtitles") or [])
    )
    hide_subs = bool(montage_cfg.get("hideSubtitles", True)) and has_visible_subs

    with tempfile.TemporaryDirectory() as tmpdir:
        tmp = Path(tmpdir)
        mont_v = tmp / "montage_video.mp4"
        mont_a = tmp / "montage_audio.wav"
        sys.path.insert(0, str(SCRIPTS_DIR))
        from sfx_mixer import get_skin_sfx_profile  # type: ignore

        mont_profile = get_skin_sfx_profile(str(plan.get("skin") or "").strip() or None)
        mont_dur = build_montage_audio(slices, mont_a, ffmpeg, bgm_path=bgm_path, profile=mont_profile)

        if hide_subs:
            mont_plan = copy.deepcopy(plan)
            mont_plan["hideSubtitleBar"] = True
            mont_plan_path = tmp / "montage-plan.json"
            slices_path = tmp / "montage-slices.json"
            atomic_write_text(mont_plan_path, json.dumps(mont_plan, ensure_ascii=False))
            atomic_write_text(slices_path, json.dumps(slices, ensure_ascii=False))
            mont_render_cmd = [
                sys.executable,
                str(SCRIPTS_DIR / "render_fast.py"),
                str(stage_html),
                "--plan",
                str(mont_plan_path),
                "--slices-json",
                str(slices_path),
                "--out",
                str(mont_v),
                "--workers",
                "1",
            ]
            if draft:
                mont_render_cmd.append("--draft")
            subprocess.run(mont_render_cmd, check=True)
        else:
            v_parts = []
            v_labels = []
            for idx, sl in enumerate(slices):
                v_parts.append(
                    f"[0:v]trim=start={sl['start']:.3f}:duration={sl['dur']:.3f},setpts=PTS-STARTPTS[mv{idx}]"
                )
                v_labels.append(f"[mv{idx}]")
            v_filter = ";".join(v_parts) + f";{''.join(v_labels)}concat=n={len(slices)}:v=1:a=0[vout]"
            subprocess.run(
                [
                    ffmpeg, "-y", "-loglevel", "error",
                    "-i", str(main_mp4),
                    "-filter_complex", v_filter,
                    "-map", "[vout]",
                    "-r", str(fps), "-c:v", "libx264", "-preset", "fast", "-crf", "18", "-pix_fmt", "yuv420p",
                    str(mont_v),
                ],
                check=True,
            )

        main_has_audio = _has_audio_stream(ffmpeg, main_mp4)
        merged_tmp = main_mp4.with_name(f".{main_mp4.stem}.montage.mp4")
        if main_has_audio:
            subprocess.run(
                [
                    ffmpeg, "-y", "-loglevel", "error",
                    "-i", str(mont_v),
                    "-i", str(mont_a),
                    "-i", str(main_mp4),
                    "-filter_complex",
                    "[0:v]setsar=1[v0];[2:v]setsar=1[v1];"
                    "[1:a]aresample=48000,aformat=channel_layouts=stereo[a0];"
                    "[2:a]aresample=48000,aformat=channel_layouts=stereo[a1];"
                    "[v0][a0][v1][a1]concat=n=2:v=1:a=1[v][a]",
                    "-map", "[v]", "-map", "[a]",
                    "-c:v", "libx264", "-preset", "fast", "-crf", "18", "-pix_fmt", "yuv420p",
                    "-c:a", "aac", "-b:a", "192k", "-movflags", "+faststart",
                    str(merged_tmp),
                ],
                check=True,
            )
        else:
            subprocess.run(
                [
                    ffmpeg, "-y", "-loglevel", "error",
                    "-i", str(mont_v),
                    "-i", str(mont_a),
                    "-i", str(main_mp4),
                    "-f", "lavfi", "-t", f"{main_dur:.3f}", "-i", "anullsrc=r=48000:cl=stereo",
                    "-filter_complex",
                    "[0:v]setsar=1[v0];[2:v]setsar=1[v1];"
                    "[1:a]aresample=48000,aformat=channel_layouts=stereo[a0];"
                    "[3:a]aresample=48000,aformat=channel_layouts=stereo[a1];"
                    "[v0][a0][v1][a1]concat=n=2:v=1:a=1[v][a]",
                    "-map", "[v]", "-map", "[a]",
                    "-c:v", "libx264", "-preset", "fast", "-crf", "18", "-pix_fmt", "yuv420p",
                    "-c:a", "aac", "-b:a", "192k", "-movflags", "+faststart",
                    str(merged_tmp),
                ],
                check=True,
            )
        os.replace(merged_tmp, main_mp4)

    meta_out = out_dir / f"montage-meta-{tag}.json"
    atomic_write_text(
        meta_out,
        json.dumps(
            {
                "enabled": True,
                "hideSubtitles": hide_subs,
                "montageDuration": round(mont_dur, 3),
                "clips": len(slices),
                "slices": slices,
            },
            ensure_ascii=False,
            indent=2,
        ),
    )
    print(f"⚡ 已拼装开场高能快剪蒙太奇：{len(slices)} 刀 / {mont_dur:.2f}s（回执：{meta_out.name}）")
    return mont_dur, slices


def _normalize_match_text(text: str) -> str:
    """去除空白与常见标点并转小写，供跨 token 词级卡点确定性匹配。"""
    import re
    return re.sub(r"[\s，。！？：；、,.!?:;\"'“”‘’（）()\[\]【】《》—…\-]+", "", str(text or "")).lower()


def load_word_tokens(words_path: Path) -> list[dict]:
    """统一解析 MiniMax 扁平词表与 mlx_whisper 嵌套词表为 [{text, start, end}]。"""
    raw = json.loads(words_path.read_text(encoding="utf-8"))
    tokens: list[dict] = []

    def _push(item: dict) -> None:
        txt = item.get("text") if item.get("text") is not None else item.get("word")
        st = item.get("start")
        ed = item.get("end")
        if txt is None or st is None:
            return
        tokens.append({
            "text": str(txt),
            "start": float(st),
            "end": float(ed if ed is not None else st),
        })

    if isinstance(raw, list):
        for item in raw:
            if isinstance(item, dict):
                _push(item)
    elif isinstance(raw, dict):
        if isinstance(raw.get("words"), list) and raw["words"]:
            for w in raw["words"]:
                if isinstance(w, dict):
                    _push(w)
        elif isinstance(raw.get("segments"), list):
            for seg in raw["segments"]:
                if not isinstance(seg, dict):
                    continue
                seg_words = seg.get("words")
                if isinstance(seg_words, list) and seg_words:
                    for w in seg_words:
                        if isinstance(w, dict):
                            _push(w)
                elif seg.get("text") is not None and seg.get("start") is not None:
                    _push(seg)
        else:
            raise ValueError(f"无法识别的 words.json 格式（既非数组，也无 words/segments 键）：{words_path}")
    else:
        raise ValueError(f"无法识别的 words.json 顶层类型：{type(raw).__name__}")

    if not tokens:
        raise ValueError(f"words.json 未解析出任何词级时间戳：{words_path}")
    return tokens


def plan_has_trigger_words(plan: dict) -> bool:
    found = False

    def _walk(obj: object) -> None:
        nonlocal found
        if found:
            return
        if isinstance(obj, dict):
            if obj.get("triggerWord") or obj.get("lineTriggers"):
                found = True
                return
            for v in obj.values():
                _walk(v)
        elif isinstance(obj, list):
            for x in obj:
                _walk(x)

    _walk(plan.get("beats") or [])
    return found


def resolve_beat_title_lines(beat: dict) -> list[str]:
    """与 keynote_stage.js:renderTitleLines 完全同口径的标题行解析（含无换行单行 title）。"""
    tl = beat.get("titleLines")
    if isinstance(tl, list):
        return [str(x).strip() for x in tl if str(x or "").strip()]
    raw_title = str(beat.get("title") or "")
    return [x.strip() for x in raw_title.split("\n") if x.strip()]


def is_words_file_locally_calibrated(words_path: Path) -> bool:
    """校验 words.json 是否由本机 mlx_whisper 产出（拦截直接拿配音平台原始扁平 timestamped_words 排镜的假时间戳）。"""
    raw = json.loads(words_path.read_text(encoding="utf-8"))
    if isinstance(raw, dict):
        if raw.get("alignmentSource") == "local-mlx-whisper" or raw.get("source") == "local-mlx-whisper":
            return True
        if isinstance(raw.get("segments"), list):
            return True
    return False


def inject_beat_word_timelines(plan: dict, word_tokens: list[dict]) -> None:
    """为每个 beat 注入本拍内的实测词时间表 _wordTimeline，供自由 HTML frame(t) 画布 ctx.wordAt('关键词') 毫秒级直读。"""
    for beat in plan.get("beats") or []:
        if not isinstance(beat, dict):
            continue
        b_start = float(beat.get("start") or 0.0)
        b_end = float(beat.get("end") or b_start)
        wt = []
        for tok in word_tokens:
            if tok["end"] >= b_start - 0.06 and tok["start"] <= b_end + 0.06:
                nt = _normalize_match_text(tok["text"])
                if not nt:
                    continue
                wt.append({
                    "text": tok["text"],
                    "norm": nt,
                    "startLocal": round(max(0.0, tok["start"] - b_start), 4),
                    "endLocal": round(max(0.0, tok["end"] - b_start), 4),
                })
        beat["_wordTimeline"] = wt


def resolve_words_path(
    words_arg: str | None,
    out_dir: Path,
    plan_path: Path,
    voice_path: Path | None,
    has_triggers: bool,
) -> Path | None:
    if words_arg:
        p = Path(words_arg).expanduser().resolve()
        if not p.is_file():
            raise FileNotFoundError(f"显式传入的 --words 文件不存在：{p}")
        return p
    if not has_triggers and voice_path is None:
        return None
    candidates: list[Path] = [
        out_dir / "words.json",
        plan_path.parent / "words.json",
    ]
    if voice_path is not None:
        candidates.append(voice_path.parent / "words.json")
    for cand in candidates:
        if cand.is_file():
            return cand.resolve()
    if not has_triggers:
        return None
    searched = " / ".join(str(c) for c in candidates)
    raise FileNotFoundError(
        f"剧本声明了 triggerWord，但未找到 words.json（已依次查找：{searched}）。请显式传入 --words <words.json 路径>"
    )


def extract_audio_silence_gaps(
    audio_path: Path,
    frame_sec: float = 0.01,
    rms_thresh: float = 0.006,
    min_gap_sec: float = 0.08,
) -> list[tuple[float, float]]:
    """读取音频 10ms RMS 能量包络，提取所有持续 >= min_gap_sec 的纯静音槽 [(sil_start, sil_end)]。"""
    import math
    import struct

    def _read_pcm16_mono(wav_file: Path) -> tuple[int, list[int]]:
        with wave.open(str(wav_file), "rb") as wf:
            if wf.getsampwidth() != 2 or wf.getcomptype() != "NONE":
                raise wave.Error("not pcm16")
            sr = wf.getframerate()
            ch = wf.getnchannels()
            n = wf.getnframes()
            raw = wf.readframes(n)
        samples = struct.unpack(f"<{n * ch}h", raw)
        return sr, list(samples[::ch]) if ch > 1 else list(samples)

    try:
        sr, mono = _read_pcm16_mono(audio_path)
    except Exception:
        ffmpeg = find_ffmpeg()
        if not ffmpeg:
            return []
        with tempfile.TemporaryDirectory() as tmp:
            tmp_wav = Path(tmp) / "mono.wav"
            subprocess.run(
                [ffmpeg, "-y", "-loglevel", "error", "-i", str(audio_path), "-ar", "16000", "-ac", "1", "-c:a", "pcm_s16le", str(tmp_wav)],
                check=True,
            )
            sr, mono = _read_pcm16_mono(tmp_wav)

    step = max(1, int(sr * frame_sec))
    total_frames = len(mono) // step
    gaps: list[tuple[float, float]] = []
    in_sil = False
    sil_start = 0.0
    for fi in range(total_frames):
        seg = mono[fi * step : (fi + 1) * step]
        rms = math.sqrt(sum(x * x for x in seg) / len(seg)) / 32768.0 if seg else 0.0
        t = fi * frame_sec
        if rms < rms_thresh:
            if not in_sil:
                in_sil = True
                sil_start = t
        else:
            if in_sil:
                if t - sil_start >= min_gap_sec:
                    gaps.append((round(sil_start, 4), round(t, 4)))
                in_sil = False
    if in_sil:
        end_t = total_frames * frame_sec
        if end_t - sil_start >= min_gap_sec:
            gaps.append((round(sil_start, 4), round(end_t, 4)))
    return gaps


def calibrate_tokens_with_audio(
    tokens: list[dict],
    audio_path: Path | None,
) -> tuple[list[dict], int, list[tuple[float, float]]]:
    """用真实音频静音槽上升沿自动校准 MiniMax/Whisper 句首吞静音偏移（零错别字、默认自动开启）。"""
    if audio_path is None or not audio_path.is_file():
        return copy.deepcopy(tokens), 0, []
    gaps = extract_audio_silence_gaps(audio_path)
    if not gaps:
        return copy.deepcopy(tokens), 0, []

    calibrated = copy.deepcopy(tokens)
    fixed_count = 0
    for tok in calibrated:
        nt = _normalize_match_text(tok.get("text", ""))
        if not nt:
            continue
        st = float(tok["start"])
        ed = float(tok["end"])
        for g0, g1 in gaps:
            # 命中条件：该词横跨一个纯静音槽（前字尾音+停顿被吞进本词），或起点落在静音槽内
            if (st < g0 and ed >= g1 - 0.06) or (g0 - 0.04 <= st < g1 - 0.03):
                new_st = round(g1, 4)
                if new_st > st + 0.03:
                    tok["start"] = new_st
                    tok["end"] = round(max(ed, new_st + 0.08), 4)
                    fixed_count += 1
                break
    return calibrated, fixed_count, gaps


def calibrate_subtitles_with_silences(plan: dict, silence_gaps: list[tuple[float, float]]) -> int:
    """同步用音频静音槽校准底栏字幕起止，消除句间停顿导致的字幕提前半秒抢跑。"""
    subs = plan.get("subtitles")
    if not isinstance(subs, list) or not silence_gaps:
        return 0
    fixed = 0
    for idx, sub in enumerate(subs):
        if not isinstance(sub, dict) or sub.get("start") is None or sub.get("end") is None:
            continue
        st = float(sub["start"])
        ed = float(sub["end"])
        for g0, g1 in silence_gaps:
            if g0 - 0.16 <= st < g1 - 0.03 and ed > g1 + 0.15:
                sub["start"] = round(g1, 3)
                if idx > 0 and isinstance(subs[idx - 1], dict) and subs[idx - 1].get("end") is not None:
                    prev_ed = float(subs[idx - 1]["end"])
                    if prev_ed > g0 + 0.06:
                        subs[idx - 1]["end"] = round(min(prev_ed, g0 + 0.06), 3)
                fixed += 1
                break
    return fixed


def compile_trigger_words(plan: dict, word_tokens: list[dict]) -> tuple[dict, int]:
    """将拍内任意 triggerWord 与拍级 lineTriggers 确定性编译为 _resolvedLocalAt / _resolvedLineWindows，缺词即停报错。"""
    compiled = copy.deepcopy(plan)
    errors: list[str] = []
    transition_notes: list[str] = []
    resolved_count = 0
    heavy_mask_transitions = {"iris-open", "zoom-through"}

    for beat in compiled.get("beats") or []:
        if not isinstance(beat, dict):
            continue
        bid = str(beat.get("id") or "unknown")
        b_start = float(beat.get("start") or 0.0)
        b_end = float(beat.get("end") or b_start)
        b_trans = str(beat.get("transition") or "")
        win_tokens = [
            tok for tok in word_tokens
            if tok["end"] >= b_start - 0.15 and tok["start"] <= b_end + 0.05
        ]
        # 拼成连续规范化字符表，并记录每个字符对应的原始 token.start / token.end
        norm_chars: list[str] = []
        char_starts: list[float] = []
        char_ends: list[float] = []
        for tok in win_tokens:
            nt = _normalize_match_text(tok["text"])
            for ch in nt:
                norm_chars.append(ch)
                char_starts.append(tok["start"])
                char_ends.append(tok["end"])
        joined = "".join(norm_chars)
        preview = "".join(t["text"] for t in win_tokens)

        # 1. 编译拍级同步轨 lineTriggers → _resolvedLineWindows（保留每行真实起止秒数）
        line_triggers = beat.get("lineTriggers")
        if line_triggers is not None:
            t_lines = resolve_beat_title_lines(beat)
            if not isinstance(line_triggers, list) or len(line_triggers) != len(t_lines):
                errors.append(
                    f"[{bid}] lineTriggers 长度({len(line_triggers) if isinstance(line_triggers, list) else '非列表'})"
                    f"与标题行数({len(t_lines)})不一致"
                )
            else:
                windows: list[dict] = []
                search_from = 0
                for li, raw_lt in enumerate(line_triggers):
                    needle = _normalize_match_text(str(raw_lt or ""))
                    if not needle:
                        errors.append(f"[{bid}] lineTriggers[{li}] 为空或仅含标点：{raw_lt!r}")
                        continue
                    pos = joined.find(needle, search_from)
                    if pos == -1:
                        pos = joined.find(needle)
                    if pos == -1:
                        errors.append(
                            f"[{bid}] lineTriggers[{li}]='{raw_lt}' 在窗口 [{b_start:.2f}s, {b_end:.2f}s] 未命中；"
                            f"本拍实录词串='{preview}'"
                        )
                        continue
                    end_pos = min(len(char_ends) - 1, pos + len(needle) - 1)
                    st_local = round(max(0.0, char_starts[pos] - b_start), 4)
                    ed_local = round(max(st_local + 0.16, char_ends[end_pos] - b_start), 4)
                    char_map = [
                        [norm_chars[ci], round(max(0.0, char_starts[ci] - b_start), 4)]
                        for ci in range(pos, end_pos + 1)
                    ]
                    windows.append({
                        "startLocal": st_local,
                        "endLocal": ed_local,
                        "word": str(raw_lt),
                        "charMap": char_map,
                    })
                    search_from = end_pos + 1
                    resolved_count += 1
                    if st_local < 0.15 and b_trans in heavy_mask_transitions:
                        transition_notes.append(
                            f"[{bid}] lineTriggers[{li}]='{raw_lt}' 在开拍 {st_local:.2f}s 触发，当前切页为强遮罩 '{b_trans}'，建议改用 ribbon-slide / camera-pan / mask-wipe"
                        )
                if len(windows) == len(line_triggers):
                    beat["_resolvedLineWindows"] = windows

        # 2. 递归编译任意子对象与 beat.highlightTrigger 的 triggerWord（声学校准后默认 offset=0.0）
        def _walk(obj: object, path_hint: str) -> None:
            nonlocal resolved_count
            if isinstance(obj, dict):
                tw = obj.get("triggerWord")
                if tw:
                    needle = _normalize_match_text(str(tw))
                    if not needle:
                        errors.append(f"[{bid}] {path_hint}.triggerWord 为空或仅含标点：{tw!r}")
                    else:
                        pos = joined.find(needle)
                        if pos == -1:
                            errors.append(
                                f"[{bid}] {path_hint}.triggerWord='{tw}' 在窗口 [{b_start:.2f}s, {b_end:.2f}s] 未命中；"
                                f"本拍实录词串='{preview}'"
                            )
                        else:
                            offset = float(obj.get("triggerOffset") if obj.get("triggerOffset") is not None else 0.0)
                            local_at = round(max(0.0, char_starts[pos] - b_start + offset), 4)
                            obj["_resolvedLocalAt"] = local_at
                            obj["_resolvedWord"] = str(tw)
                            resolved_count += 1
                            if local_at < 0.15 and b_trans in heavy_mask_transitions:
                                transition_notes.append(
                                    f"[{bid}] {path_hint}.triggerWord='{tw}' 在开拍 {local_at:.2f}s 触发，当前切页为强遮罩 '{b_trans}'，建议改用 ribbon-slide / camera-pan / mask-wipe"
                                )
                for k, v in obj.items():
                    if k.startswith("_") or k == "lineTriggers":
                        continue
                    _walk(v, f"{path_hint}.{k}")
            elif isinstance(obj, list):
                for idx, item in enumerate(obj):
                    _walk(item, f"{path_hint}[{idx}]")

        _walk(beat, "beat")

    if errors:
        detail = "\n  - ".join(errors)
        raise ValueError(f"词级卡点 triggerWord / lineTriggers 编译失败（严格失败即停，禁止静默兜底）：\n  - {detail}")
    for note in transition_notes:
        print(f"💡 切页提示：{note}")
    return compiled, resolved_count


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
    if args.sample is not None:
        sample_sec = float(args.sample)
        if not math.isfinite(sample_sec) or sample_sec <= 0:
            print(f"❌ --sample 必须为正数秒（如 20），当前值无效：{args.sample}", file=sys.stderr)
            return 1
        target_dur = min(full_dur, sample_sec)
    else:
        target_dur = full_dur
    is_sample_mode = (args.sample is not None) and (target_dur < full_dur - 1e-6)
    tag = f"sample-{int(round(target_dur))}s" if is_sample_mode else "final"

    # 代码级全片精渲审样闸门：凡非 --sheet-only 且实际渲染时长达到全片，一律要求显式批准与已有样片产物
    is_full_render = (not args.sheet_only) and (not is_sample_mode)
    if is_full_render:
        if not getattr(args, "approved_by_user", False):
            print(
                "❌ 审样门禁拦截：禁止跳过样片直接全片精渲（含 --sample >= 全片时长的情况）。\n"
                "   请先跑 --sheet-only 全片联系表与 --sample 20 --draft 短样，推送预览栏等待用户明确回复确认后，"
                "再显式传 --approved-by-user 启动全片精渲。",
                file=sys.stderr,
            )
            return 2
        has_preview_artifact = any(out_dir.glob("sheet-*.png")) or any(out_dir.glob("sample-*.mp4"))
        if not has_preview_artifact:
            print(
                f"❌ 审样门禁拦截：已传 --approved-by-user，但输出目录 {out_dir} 下未找到任何已生成的联系表（sheet-*.png）或短样（sample-*.mp4）。\n"
                "   请先运行 --sheet-only 或 --sample 产出样片给用户审看。",
                file=sys.stderr,
            )
            return 2

    try:
        avatar_enabled, avatar_reason = resolve_avatar_enabled(
            args.avatar,
            args.brief,
            plan,
            has_voice=(voice_path is not None),
        )
    except Exception as exc:
        print(f"❌ 小人策略判定失败：{exc}", file=sys.stderr)
        return 1
    print(f"👤 小人策略：{avatar_reason}")

    # 0. 分级前置体检（仅在启用小人时强拦小人资产）
    if not run_doctor(require_avatar=avatar_enabled, require_whisper=False):
        return 1

    # 1. 构建运行时舞台剧本（注入同舞台小人配置、词级卡点、video-clip 切片帧缓存与音频包络，不写脏原 plan.json）
    runtime_plan = normalize_plan_media_uris(plan, plan_path.parent)
    try:
        prepare_video_clips(runtime_plan, plan_path.parent, out_dir, target_fps=15 if args.draft else 20)
    except Exception as exc:
        print(f"❌ video-clip 原片切片预处理失败：{exc}", file=sys.stderr)
        return 1
    has_triggers = plan_has_trigger_words(runtime_plan)
    words_file: Path | None = None
    try:
        words_file = resolve_words_path(
            getattr(args, "words", None),
            out_dir,
            plan_path,
            voice_path,
            has_triggers=has_triggers,
        )
        if words_file is not None:
            if (
                voice_path is not None
                and not getattr(args, "allow_uncalibrated_words", False)
                and not is_words_file_locally_calibrated(words_file)
            ):
                raise ValueError(
                    f"检测到未经本机 mlx_whisper 校对的配音平台原始词表：{words_file}\n"
                    f"   平台自带词表易吞句间停顿并导致切镜劈在字中间；请先运行：\n"
                    f"   python3 {Path(__file__).name} prep --audio {voice_path} --script <定稿文案.txt> --out-dir {out_dir}"
                )
            tokens = load_word_tokens(words_file)
            tokens, fixed_toks, sil_gaps = calibrate_tokens_with_audio(tokens, voice_path)
            fixed_subs = calibrate_subtitles_with_silences(runtime_plan, sil_gaps)
            inject_beat_word_timelines(runtime_plan, tokens)
            if has_triggers:
                runtime_plan, hit_n = compile_trigger_words(runtime_plan, tokens)
                print(
                    f"🎯 词级卡点编译完成：{hit_n} 处已锁定｜声学静音槽校准 {fixed_toks} 词 / 字幕 {fixed_subs} 条"
                    f"（词表：{words_file}）"
                )
            elif fixed_subs > 0 or fixed_toks > 0:
                print(f"🎙️ 已加载本机校对词表并注入画布 wordAt 时间轴｜静音槽微调 {fixed_toks} 词 / 字幕 {fixed_subs} 条")
        elif voice_path is not None and runtime_plan.get("subtitles"):
            sil_gaps = extract_audio_silence_gaps(voice_path)
            fixed_subs = calibrate_subtitles_with_silences(runtime_plan, sil_gaps)
            if fixed_subs > 0:
                print(f"🎙️ 声学静音槽校准底栏字幕：{fixed_subs} 条已对齐真实开口")
    except Exception as exc:
        print(f"❌ {exc}", file=sys.stderr)
        return 1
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

    # 1.5 0 Token 剧本静态质检（对 runtime_plan 校验，同步反映实际小人覆盖率、旁白态与素材）
    if not args.skip_lint:
        lint_cmd = [sys.executable, str(SCRIPTS_DIR / "lint_flow.py"), "--plan", str(runtime_plan_path)]
        if voice_path is not None:
            lint_cmd.append("--has-audio")
        if words_file is not None and words_file.is_file():
            lint_cmd.extend(["--words", str(words_file)])
        if is_sample_mode:
            lint_cmd.append("--is-sample")
        if args.allow_text_heavy:
            lint_cmd.append("--allow-text-heavy")
        proj_root = plan_path.parent.parent if plan_path.parent.name == "video" else plan_path.parent
        brief_for_lint = getattr(args, "brief", None)
        if not brief_for_lint and (proj_root / "brief.md").is_file():
            brief_for_lint = str(proj_root / "brief.md")
        if brief_for_lint:
            lint_cmd.extend(["--brief", str(Path(brief_for_lint).expanduser().resolve())])
        recent_dirs = list(getattr(args, "recent_dir", None) or [])
        if getattr(args, "no_recent_check", False):
            lint_cmd.append("--no-recent-check")
        else:
            if not recent_dirs:
                # 自动推导同级视频项目根目录（如 video-projects/），用于跨片防连撞
                cand = proj_root.parent
                if cand.exists() and cand != proj_root:
                    recent_dirs.append(str(cand))
            ledger_arg = getattr(args, "ledger", None)
            if not ledger_arg:
                cand_ledger = proj_root.parent / "style-ledger.json"
                if cand_ledger.is_file():
                    ledger_arg = str(cand_ledger)
            if ledger_arg:
                lint_cmd.extend(["--ledger", str(Path(ledger_arg).expanduser().resolve())])
            for rd in recent_dirs:
                lint_cmd.extend(["--recent-dir", str(rd)])
        subprocess.run(lint_cmd, check=True)

    # 2. 2 秒运行态联系表预检 + 同次浏览器直出 2×2 高清代表样张板
    sheet_out = out_dir / f"sheet-{tag}.png"
    hd_quad_out = out_dir / (f"sheet-{tag}-hd-quad.png" if is_sample_mode else "sheet-hd-quad.png")
    sheet_cmd = [
        sys.executable,
        str(SCRIPTS_DIR / "stills_sheet.py"),
        str(stage_html),
        "--plan",
        str(runtime_plan_path),
        "--out",
        str(sheet_out),
        "--hd-quad-out",
        str(hd_quad_out),
    ]
    if is_sample_mode:
        sheet_cmd.extend(["--max-dur", str(target_dur)])
    if args.include_transitions:
        sheet_cmd.append("--include-transitions")
    if getattr(args, "sheet_range", None):
        sheet_cmd.extend(["--range", str(args.sheet_range)])
    sheet_audio = voice_path if voice_path is not None else (Path(args.bgm).expanduser().resolve() if args.bgm else None)
    if sheet_audio is not None and sheet_audio.is_file() and (getattr(args, "sheet_range", None) or getattr(args, "sheet_waveform", False)):
        sheet_cmd.extend(["--audio", str(sheet_audio)])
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

    # 3. 音频混音（默认纯配音＋皮肤派生音效；仅显式传 --bgm 才加第三轨；无旁白未传 --bgm 硬阻断）
    mix_audio: Path | None = None
    ffmpeg = find_ffmpeg()
    assert ffmpeg is not None
    if voice_path is not None:
        try:
            voice_profile, voice_reason = resolve_voice_profile(
                getattr(args, "voice_profile", "auto"),
                plan=plan,
                brief_arg=getattr(args, "brief", None),
            )
        except ValueError as exc:
            print(f"❌ 音色润色档位解析失败：{exc}", file=sys.stderr)
            return 1
        print(f"🎙️ 音色润色档位：{voice_reason}")
        events_data = derive_sfx_events(plan, target_dur)
        sys.path.insert(0, str(SCRIPTS_DIR))
        from sfx_mixer import validate_sfx_events  # type: ignore

        sfx_errs, sfx_warns = validate_sfx_events(
            events_data,
            plan=plan,
            base_dir=out_dir,
            require_custom_files=True,
        )
        for sw in sfx_warns:
            print(f"⚠ {sw}")
        if sfx_errs:
            print("❌ 混音前音效校验未通过（--skip-lint 不可绕过）：", file=sys.stderr)
            for se in sfx_errs:
                print(f"  - {se}", file=sys.stderr)
            return 1

        events_json = out_dir / f"sfx-events-{tag}.json"
        atomic_write_text(events_json, json.dumps(events_data, ensure_ascii=False, indent=2))
        mix_audio = out_dir / f"mix-{tag}.wav"
        mixer_cmd = [
            sys.executable,
            str(SCRIPTS_DIR / "sfx_mixer.py"),
            "--events",
            str(events_json),
            "--voice",
            str(voice_path),
            "--voice-profile",
            voice_profile,
            "--out",
            str(mix_audio),
        ]
        if args.bgm:
            bgm_path = Path(args.bgm).expanduser().resolve()
            if not bgm_path.is_file():
                print(f"❌ 指定的 --bgm 文件不存在：{bgm_path}", file=sys.stderr)
                return 1
            mixer_cmd.extend(["--bgm", str(bgm_path)])
        subprocess.run(mixer_cmd, check=True)
    else:
        bgm_src: Path | None = None
        if args.bgm:
            bgm_src = Path(args.bgm).expanduser().resolve()
            if not bgm_src.is_file():
                print(f"❌ 指定的 --bgm 文件不存在：{bgm_src}", file=sys.stderr)
                return 1
        events_data = derive_sfx_events(plan, target_dur)
        sys.path.insert(0, str(SCRIPTS_DIR))
        from sfx_mixer import validate_sfx_events  # type: ignore

        sfx_errs, sfx_warns = validate_sfx_events(
            events_data,
            plan=plan,
            base_dir=out_dir,
            require_custom_files=True,
        )
        for sw in sfx_warns:
            print(f"⚠ {sw}")
        if sfx_errs:
            print("❌ 无旁白混音前音效校验未通过（--skip-lint 不可绕过）：", file=sys.stderr)
            for se in sfx_errs:
                print(f"  - {se}", file=sys.stderr)
            return 1
        events_json = out_dir / f"sfx-events-{tag}.json"
        atomic_write_text(events_json, json.dumps(events_data, ensure_ascii=False, indent=2))
        mix_audio = out_dir / f"mix-{tag}.wav"
        mixer_cmd = [
            sys.executable,
            str(SCRIPTS_DIR / "sfx_mixer.py"),
            "--events",
            str(events_json),
            "--out",
            str(mix_audio),
        ]
        if bgm_src is not None:
            mixer_cmd.extend(["--bgm", str(bgm_src)])
        subprocess.run(mixer_cmd, check=True)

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

    # 4.5 可选开场高能快剪蒙太奇（默认关闭；仅 --montage 或 plan.montage.enabled=true 时启用；与主轨同口径不私自兜底 music.wav）
    montage_offset = 0.0
    montage_cfg = resolve_montage_config(args, plan)
    if montage_cfg:
        mont_bgm = Path(args.bgm).expanduser().resolve() if args.bgm else None
        montage_offset, _ = prepend_opening_montage(
            ffmpeg=ffmpeg,
            stage_html=stage_html,
            main_mp4=mp4_out,
            plan=runtime_plan,
            main_dur=target_dur,
            montage_cfg=montage_cfg,
            out_dir=out_dir,
            tag=tag,
            draft=bool(args.draft),
            bgm_path=mont_bgm,
        )

    # 4.8 画面死停硬门禁（ffmpeg freezedetect：草稿 n=0.002，精渲 n=0.001，默认 d=5.0s 防渲染卡死或超长无推进死镜）
    freeze_d = float(getattr(args, "max_freeze_sec", 5.0) or 5.0)
    freeze_ok, freeze_hits = run_freeze_gate(ffmpeg, mp4_out, draft=bool(args.draft), max_freeze_sec=freeze_d)
    noise_label = "n=0.002" if args.draft else "n=0.001"
    if not freeze_ok:
        detail = ", ".join(
            f"{h.get('start', 0):.2f}s–{h.get('end', h.get('start', 0)):.2f}s({h.get('duration', 0):.2f}s)"
            for h in freeze_hits
        )
        msg = f"freezedetect({noise_label}, d={freeze_d:.2f}s) 检出 {len(freeze_hits)} 段异常死停：{detail}"
        if not getattr(args, "allow_freeze_warn", False):
            print(f"❌ 死停门禁拦截：{msg}\n   请检查是否存在渲染卡死、漏配多段推进（at/focusSteps/annotations）或超长静态拍（调试可加 --allow-freeze-warn）", file=sys.stderr)
            return 3
        print(f"⚠️ 死停告警（已按 --allow-freeze-warn 放行）：{msg}", file=sys.stderr)
    else:
        print(f"✅ 死停门禁通过：freezedetect({noise_label}, d={freeze_d:.2f}s) 0 死停")

    # 5. 自动导出 SRT 字幕（开启开场快剪时自动顺延时间戳）
    subs = plan.get("subtitles") or []
    if subs:
        srt_out = out_dir / ("subtitles.srt" if not is_sample_mode else f"subtitles-{tag}.srt")
        cnt = write_srt(subs, srt_out, max_dur=target_dur, offset_sec=montage_offset)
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
        if args.replace_full_track:
            print("❌ --replace-full-track 不能与 --voice/--events 同时使用", file=sys.stderr)
            return 1
        voice_profile, voice_reason = resolve_voice_profile(getattr(args, "voice_profile", "auto"), video_path=video_in)
        print(f"🎙️ 音色润色档位：{voice_reason}")
        audio_track = out_mp4.with_suffix(".remux.wav")
        cmd = [
            sys.executable,
            str(SCRIPTS_DIR / "sfx_mixer.py"),
            "--events",
            str(Path(args.events).expanduser().resolve()),
            "--voice",
            str(Path(args.voice).expanduser().resolve()),
            "--voice-profile",
            voice_profile,
            "--out",
            str(audio_track),
        ]
        if args.bgm:
            bgm_p = Path(args.bgm).expanduser().resolve()
            if not bgm_p.is_file():
                print(f"❌ 指定的 --bgm 文件不存在：{bgm_p}", file=sys.stderr)
                return 1
            cmd.extend(["--bgm", str(bgm_p)])
        subprocess.run(cmd, check=True)
    elif args.events and args.bgm and not args.voice:
        if args.replace_full_track:
            print("❌ --replace-full-track 不能与 --events 同时使用", file=sys.stderr)
            return 1
        bgm_p = Path(args.bgm).expanduser().resolve()
        if not bgm_p.is_file():
            print(f"❌ 指定的 --bgm 文件不存在：{bgm_p}", file=sys.stderr)
            return 1
        audio_track = out_mp4.with_suffix(".remux.wav")
        subprocess.run(
            [
                sys.executable,
                str(SCRIPTS_DIR / "sfx_mixer.py"),
                "--events",
                str(Path(args.events).expanduser().resolve()),
                "--bgm",
                str(bgm_p),
                "--out",
                str(audio_track),
            ],
            check=True,
        )
    elif args.replace_full_track and args.bgm:
        audio_track = Path(args.bgm).expanduser().resolve()
        if not audio_track.is_file():
            print(f"❌ 指定的 --bgm 文件不存在：{audio_track}", file=sys.stderr)
            return 1
    elif args.bgm:
        print(
            "❌ 拒绝只传 --bgm 执行 remux-audio（这会整轨替换并抹掉原有配音与音效！）。\n"
            "   - 给配音片补加/更换 BGM 床：请同时传 --voice <人声.wav> --events <sfx-events.json> --bgm <曲目>\n"
            "   - 无旁白纯音乐片整轨替换：请显式加 --replace-full-track",
            file=sys.stderr,
        )
        return 1
    else:
        print(
            "❌ remux-audio 需要同时传入 --voice 与 --events 重混（可选叠加 --bgm），"
            "或显式传入 --replace-full-track --bgm <整轨音频>",
            file=sys.stderr,
        )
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
    spec_resolved = Path(args.spec).expanduser().resolve()
    cmd = [
        sys.executable,
        str(SCRIPTS_DIR / "cover_gen.py"),
        "--spec",
        str(spec_resolved),
        "--out",
        str(Path(args.out).expanduser().resolve()),
    ]
    if args.allow_title_warn:
        cmd.append("--allow-title-warn")
    if getattr(args, "allow_domain_repeat", False):
        cmd.append("--allow-domain-repeat")
    ledger_arg = getattr(args, "ledger", None)
    if not ledger_arg and not getattr(args, "no_ledger_check", False):
        proj_dir = spec_resolved.parent.parent if spec_resolved.parent.name == "video" else spec_resolved.parent
        cand_ledger = proj_dir.parent / "style-ledger.json"
        if cand_ledger.is_file():
            ledger_arg = str(cand_ledger)
    if ledger_arg:
        cmd.extend(["--ledger", str(Path(ledger_arg).expanduser().resolve())])
    if getattr(args, "compare_ref", None):
        cmd.extend(["--compare-ref", str(Path(args.compare_ref).expanduser().resolve())])
    if getattr(args, "compare_out", None):
        cmd.extend(["--compare-out", str(Path(args.compare_out).expanduser().resolve())])
    res = subprocess.run(cmd)
    return res.returncode


LEGACY_SKIN_MAP: dict[str, tuple[str, str]] = {
    "apple-dark": ("dark-tech", "dark"),
    "apple-light": ("bento-soft", "light"),
}

COVER_DOMAIN_MAP: dict[str, str] = {
    "poster-bleed": "D_POSTER",
    "split-poster": "D_POSTER",
    "typo-giant": "D_POSTER",
    "phone-float": "D_DEVICE",
    "shot-stamp": "D_DEVICE",
    "compare-bento": "D_CARD",
    "metric-shot": "D_CARD",
    "bento-grid": "D_CARD",
}

MEDIA_EXEMPT_DECOR_KINDS = {
    "video-clip", "crop-callout", "media-zoom", "multi-media", "media-hero",
    "hero-stage", "spotlight-focus", "dual-shot-hook", "phone-float-hero", "custom",
    "band-contrast", "keynote-pause", "chapter-num-left", "keyword-zoom",
    "divider-verdict", "question-flip", "contrast-beat",
    "checklist-close", "verdict-stamp", "outcome-gallery",
    "gain-summary", "cheatsheet-card", "minimal-signoff",
}


def _sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        while True:
            chunk = f.read(1024 * 1024)
            if not chunk:
                break
            h.update(chunk)
    return h.hexdigest()


def _is_sample_deliverable_name(path: Path) -> bool:
    return bool(re.search(r"(?:^|[-_.])sample(?:[-_.\d]|$)", path.stem, re.IGNORECASE))


def _dedup_existing_paths(paths: list[Path]) -> list[Path]:
    seen: set[Path] = set()
    existing: list[Path] = []
    for p in paths:
        rp = p.resolve()
        if rp in seen or not p.exists():
            continue
        seen.add(rp)
        existing.append(p)
    return existing


def _safe_trash(paths: list[Path], dry_run: bool = False) -> list[str]:
    existing = _dedup_existing_paths(paths)
    if not existing:
        return []
    strs = [str(p) for p in existing]
    if dry_run:
        return strs
    trash_bin = "/usr/bin/trash"
    if not Path(trash_bin).is_file():
        raise RuntimeError("未找到 macOS 原生 /usr/bin/trash，按安全红线拒绝永久删除文件")
    subprocess.run([trash_bin, *strs], check=True)
    return strs


def _beat_has_real_media(beat: dict) -> bool:
    if beat.get("kind") == "video-clip" and beat.get("video"):
        return True
    for k in ("media", "src", "image", "images", "img", "poster", "hero", "left", "right", "shots", "cards", "steps"):
        v = beat.get(k)
        if isinstance(v, str) and v.strip():
            return True
        if isinstance(v, dict) and any(isinstance(v.get(sk), str) and v.get(sk).strip() for sk in ("src", "media", "image", "img")):
            return True
        if isinstance(v, list):
            for it in v:
                if isinstance(it, str) and it.strip():
                    return True
                if isinstance(it, dict) and any(isinstance(it.get(sk), str) and it.get(sk).strip() for sk in ("src", "media", "image", "img")):
                    return True
    return False


def extract_style_ledger_entry(project_dir: Path, skins_data: dict) -> dict | None:
    plan_p = project_dir / "plan.json"
    if not plan_p.is_file():
        plan_p = project_dir / "video" / ".stage-plan-final.json"
    if not plan_p.is_file():
        return None
    pdata = json.loads(plan_p.read_text(encoding="utf-8"))
    beats = pdata.get("beats") or []
    if not beats:
        return None

    skin_id = str(pdata.get("skin") or "warm-cream").strip()
    skins_map = skins_data.get("skins") or {}
    legacy_skin = False
    if skin_id in skins_map:
        sk_obj = skins_map[skin_id]
        archetype = str(sk_obj.get("archetype") or "bento-soft")
        skin_mode = str(sk_obj.get("mode") or "light")
    elif skin_id in LEGACY_SKIN_MAP:
        archetype, skin_mode = LEGACY_SKIN_MAP[skin_id]
        legacy_skin = True
    else:
        archetype, skin_mode = ("bento-soft", "light")
        legacy_skin = True

    cover_layout: str | None = None
    cover_domain: str | None = None
    cov_p = project_dir / "cover.json"
    if cov_p.is_file():
        try:
            cdata = json.loads(cov_p.read_text(encoding="utf-8"))
            cover_layout = str(cdata.get("layout") or "phone-float").strip()
            cover_domain = COVER_DOMAIN_MAP.get(cover_layout, "D_DEVICE")
        except (OSError, ValueError):
            pass

    drive_mode = "unknown"
    narrative_arc = "unknown"
    brief_p = project_dir / "brief.md"
    if brief_p.is_file():
        bmeta = parse_brief_meta(brief_p)
        drive_mode = bmeta.get("drive_mode") or ("narrative_voice" if pdata.get("subtitles") else "action_flow")
        narrative_arc = bmeta.get("narrative_arc") or "unknown"
    else:
        drive_mode = "narrative_voice" if pdata.get("subtitles") else "action_flow"

    kinds = [str(b.get("kind") or "seal") for b in beats]
    if narrative_arc == "unknown":
        if "chapter-num-left" in kinds:
            narrative_arc = "chapter_essay"
        elif beats and beats[0].get("kind") == "video-clip" and beats[0].get("bleed"):
            narrative_arc = "cold_proof"

    ace_decor = sorted({k for k in kinds if k not in MEDIA_EXEMPT_DECOR_KINDS})
    media_beats = sum(1 for b in beats if _beat_has_real_media(b))
    vclip_cnt = sum(1 for k in kinds if k == "video-clip")
    final_mp4 = project_dir / "video" / "final.mp4"
    mtime_ts = final_mp4.stat().st_mtime if final_mp4.is_file() else plan_p.stat().st_mtime
    arch_iso = datetime.fromtimestamp(mtime_ts, tz=timezone.utc).astimezone().isoformat(timespec="seconds")

    entry = {
        "projectId": project_dir.name,
        "archivedAt": arch_iso,
        "aspect": str(pdata.get("aspect") or "3:4"),
        "driveMode": drive_mode,
        "narrativeArc": narrative_arc,
        "archetype": archetype,
        "skin": skin_id,
        "skinMode": skin_mode,
        "coverLayout": cover_layout,
        "coverDomain": cover_domain,
        "openerKind": kinds[0],
        "transitionsHead3": [str(b.get("transition") or "none") for b in beats[:3]],
        "usedChapterNumLeft": "chapter-num-left" in kinds,
        "aceDecorKinds": ace_decor,
        "totalBeats": len(beats),
        "mediaBeatCount": media_beats,
        "mediaBeatRatio": round(media_beats / max(1, len(beats)), 3),
        "videoClipCount": vclip_cnt,
    }
    if legacy_skin:
        entry["legacySkin"] = True
    return entry


def _update_style_ledger_locked(ledger_path: Path, new_entries: list[dict], dry_run: bool = False) -> dict:
    ledger_path.parent.mkdir(parents=True, exist_ok=True)
    lock_path = ledger_path.with_name(".style-ledger.lock")
    with open(lock_path, "a+", encoding="utf-8") as lf:
        fcntl.flock(lf.fileno(), fcntl.LOCK_EX)
        try:
            if ledger_path.is_file():
                raw = json.loads(ledger_path.read_text(encoding="utf-8"))
            else:
                raw = {"schemaVersion": 1, "entries": []}
            by_id: dict[str, dict] = {
                str(e["projectId"]): e for e in (raw.get("entries") or []) if isinstance(e, dict) and e.get("projectId")
            }
            for ne in new_entries:
                by_id[str(ne["projectId"])] = ne
            merged = sorted(by_id.values(), key=lambda x: (str(x.get("archivedAt") or ""), str(x.get("projectId") or "")))
            out_data = {
                "schemaVersion": 1,
                "updatedAt": datetime.now(timezone.utc).astimezone().isoformat(timespec="seconds"),
                "entries": merged,
            }
            if not dry_run:
                tmp_p = ledger_path.with_name(f".{ledger_path.name}.tmp.{os.getpid()}")
                with open(tmp_p, "w", encoding="utf-8") as tf:
                    tf.write(json.dumps(out_data, ensure_ascii=False, indent=2) + "\n")
                    tf.flush()
                    os.fsync(tf.fileno())
                os.replace(tmp_p, ledger_path)
            return out_data
        finally:
            fcntl.flock(lf.fileno(), fcntl.LOCK_UN)


PUBLISH_COPY_META_PATTERNS: tuple[tuple[str, re.Pattern[str]], ...] = (
    (
        "候选/备选标题标签",
        re.compile(r"^\s*(?:[#*>\-]+\s*)*(?:候选标题|标题备选|备选\s*(?:标题)?\s*[A-Za-z0-9一二三四五六七八九十]*)(?:\*{1,2})?\s*(?:[（(][^）)\n]*[）)])?\s*[：:]"),
    ),
    (
        "候选/备选标题行",
        re.compile(r"^\s*(?:[#*>\-]+\s*)*(?:候选标题|标题备选|备选\s*(?:标题)?\s*[A-Za-z0-9一二三四五六七八九十]+)(?:\*{1,2})?\s*$"),
    ),
    (
        "标题/正文/标签前缀",
        re.compile(r"^\s*(?:[#*>\-]+\s*)*(?:标题|短标题|主标题|首行钩子|标题\s*/\s*首行钩子|正文|正文简介|文案正文|发布正文|标签|话题标签)(?:\*{1,2})?\s*(?:[（(][^）)\n]*[）)])?\s*[：:]"),
    ),
    (
        "平台方括号头",
        re.compile(r"^\s*【[^】\n]*(?:发布文案|推荐标题|候选标题|标题|正文|正文简介|标签|同步|视频号|小红书|抖音|B\s*站)[^】\n]*】\s*$"),
    ),
    (
        "平台分隔线",
        re.compile(r"^\s*(?:={3,}|-{3,})\s*$"),
    ),
)


def validate_publish_copy(proj_dir: Path) -> tuple[list[Path], list[str]]:
    """校验视频工程发布文案落位与纯净度：必须位于 video/发布文案*.txt 且不含元标签。"""
    errors: list[str] = []
    for root_copy in sorted(proj_dir.glob("发布文案*")):
        if root_copy.is_file():
            errors.append(
                f"工程根目录存在错位文案 {root_copy.name}，请移入 video/ 并存为纯净 .txt（如 video/发布文案.txt 或 video/发布文案-视频号.txt）"
            )

    video_dir = proj_dir / "video"
    valid_copies: list[Path] = []
    if video_dir.is_dir():
        for copy_file in sorted(video_dir.glob("发布文案*")):
            if not copy_file.is_file():
                continue
            if copy_file.suffix.lower() != ".txt":
                errors.append(f"video/{copy_file.name} 须统一保存为纯净 .txt 文件")
                continue
            valid_copies.append(copy_file)
            try:
                content = copy_file.read_text(encoding="utf-8-sig")
            except OSError as exc:
                errors.append(f"无法读取 video/{copy_file.name}：{exc}")
                continue
            lines = content.splitlines()
            if not any(line.strip() for line in lines):
                errors.append(f"video/{copy_file.name} 内容为空")
                continue
            for idx, line in enumerate(lines, start=1):
                for label, pat in PUBLISH_COPY_META_PATTERNS:
                    if pat.search(line):
                        snippet = line.strip()[:60]
                        errors.append(
                            f"video/{copy_file.name}:{idx} 命中禁用元标签（{label}）：{snippet}"
                        )
                        break
    return valid_copies, errors


def _derive_slug_and_date(project_name: str) -> tuple[str, str]:
    m = re.match(r"^(.+?)-(?:3x4|16x9)-(\d{4})(\d{2})(\d{2})$", project_name)
    if m:
        return m.group(1), f"{m.group(2)}-{m.group(3)}-{m.group(4)}"
    m2 = re.match(r"^(.+?)-(\d{4})(\d{2})(\d{2})$", project_name)
    if m2:
        return m2.group(1), f"{m2.group(2)}-{m2.group(3)}-{m2.group(4)}"
    today = datetime.now().strftime("%Y-%m-%d")
    return project_name, today


def _resolve_deliver_dirs(
    proj_dir: Path,
    deliver_dir_arg: str | None,
    *,
    downloads_root: Path | None = None,
) -> tuple[Path, Path]:
    """解析同选题交付根目录与视频子目录（显式契约 + 同 slug 精确匹配，多日期歧义即停）。"""
    if deliver_dir_arg:
        explicit = Path(deliver_dir_arg).expanduser().resolve()
        if explicit.name == "视频":
            return explicit.parent, explicit
        return explicit, explicit / "视频"

    root = (downloads_root if downloads_root is not None else (Path.home() / "Downloads" / "IP内容")).expanduser().resolve()
    slug, proj_date = _derive_slug_and_date(proj_dir.name)
    brief_date: str | None = None
    brief_p = proj_dir / "brief.md"
    if brief_p.is_file():
        meta = parse_brief_meta(brief_p)
        if meta.get("slug"):
            slug = meta["slug"]
        raw_date = meta.get("topic_date") or meta.get("date") or ""
        if raw_date:
            if not re.match(r"^\d{4}-\d{2}-\d{2}$", raw_date):
                raise ValueError(f"brief.md 的 topic_date/date 格式不合法（须 YYYY-MM-DD）：{raw_date}")
            brief_date = raw_date

    if brief_date:
        topic_dir = root / f"{brief_date}-{slug}"
        return topic_dir, topic_dir / "视频"

    exact_pat = re.compile(rf"^\d{{4}}-\d{{2}}-\d{{2}}-{re.escape(slug)}$")
    matches = [d for d in sorted(root.iterdir()) if d.is_dir() and exact_pat.match(d.name)] if root.is_dir() else []
    if len(matches) == 1:
        topic_dir = matches[0]
        return topic_dir, topic_dir / "视频"
    if len(matches) > 1:
        names = ", ".join(m.name for m in matches)
        raise ValueError(
            f"{root} 下存在多个同 slug（{slug}）日期目录：{names}；请在 brief.md 填写 topic_date 或显式传 --deliver-dir 消歧"
        )
    topic_dir = root / f"{proj_date}-{slug}"
    return topic_dir, topic_dir / "视频"


def _collect_archive_extras(proj_dir: Path, copy_files: list[Path]) -> list[Path]:
    video_dir = proj_dir / "video"
    if not video_dir.is_dir():
        return []
    extras: list[Path] = []
    sub_p = video_dir / "subtitles.srt"
    if sub_p.is_file():
        extras.append(sub_p)
    for pattern in ("cover-3x4.*", "cover-16x9.*"):
        for cp in sorted(video_dir.glob(pattern)):
            if cp.is_file() and cp.suffix.lower() in {".png", ".jpg", ".jpeg", ".webp"}:
                extras.append(cp)
    extras.extend(copy_files)
    receipt_md = video_dir / "素材与音频来源回执.md"
    if receipt_md.is_file():
        extras.append(receipt_md)
    return _dedup_existing_paths(extras)


def cmd_archive(args: argparse.Namespace) -> int:
    skins_json = SKILL_DIR / "assets" / "skins" / "skins.json"
    skins_data = json.loads(skins_json.read_text(encoding="utf-8")) if skins_json.is_file() else {"skins": {}}
    dry_run = bool(getattr(args, "dry_run", False))

    if getattr(args, "init_ledger", False):
        if not args.projects_root:
            print("❌ --init-ledger 模式必须显式传入 --projects-root <video-projects目录>", file=sys.stderr)
            return 1
        root_dir = Path(args.projects_root).expanduser().resolve()
        if not root_dir.is_dir():
            print(f"❌ --projects-root 目录不存在：{root_dir}", file=sys.stderr)
            return 1
        ledger_p = Path(args.ledger).expanduser().resolve() if args.ledger else (root_dir / "style-ledger.json")
        cand_dirs = [d for d in sorted(root_dir.iterdir()) if d.is_dir() and not d.name.startswith((".", "_"))]
        arch_sub = root_dir / "_archive"
        if arch_sub.is_dir():
            cand_dirs.extend([d for d in sorted(arch_sub.iterdir()) if d.is_dir() and not d.name.startswith(".")])

        extracted: list[dict] = []
        skipped_legacy: list[str] = []
        skipped_unfinished: list[str] = []
        for d in cand_dirs:
            has_schema = (d / "plan.json").is_file() or (d / "video" / ".stage-plan-final.json").is_file()
            if not has_schema:
                skipped_legacy.append(d.name)
                continue
            final_mp4 = d / "video" / "final.mp4"
            has_receipt = (d / "archive-receipt.json").is_file()
            if not (final_mp4.is_file() and final_mp4.stat().st_size > 0) and not has_receipt:
                skipped_unfinished.append(d.name)
                continue
            ent = extract_style_ledger_entry(d, skins_data)
            if ent:
                extracted.append(ent)

        out_data = _update_style_ledger_locked(ledger_p, extracted, dry_run=dry_run)
        mode_tag = "[DRY-RUN] " if dry_run else ""
        print(
            f"✅ {mode_tag}跨期视觉账本已回填：{ledger_p}｜已收录现役完结片 {len(extracted)} 期（账本总计 {len(out_data['entries'])} 期）｜"
            f"跳过在产未成片 {len(skipped_unfinished)} 个 {skipped_unfinished}｜诚实跳过旧架构工程 {len(skipped_legacy)} 个"
        )
        return 0

    if not args.project_dir:
        print("❌ 单期归档请显式传入 --project-dir <视频工程目录>", file=sys.stderr)
        return 1
    proj_dir = Path(args.project_dir).expanduser().resolve()
    if not proj_dir.is_dir():
        print(f"❌ --project-dir 不存在：{proj_dir}", file=sys.stderr)
        return 1
    if proj_dir.parent.name == "_archive":
        print(f"❌ {proj_dir} 已位于 _archive 冷区内，无需重复搬移", file=sys.stderr)
        return 1

    projects_root = proj_dir.parent
    cold_root = projects_root / "_archive"
    cold_dst = cold_root / proj_dir.name
    if cold_dst.exists():
        print(f"❌ 冷归档目标已存在：{cold_dst}（拒绝重复归档以避免半归档破坏副作用）", file=sys.stderr)
        return 1

    copy_files, copy_errors = validate_publish_copy(proj_dir)
    if copy_errors:
        print("❌ 发布文案门禁未通过（零元标签 & 固定落位 video/发布文案*.txt）：", file=sys.stderr)
        for err in copy_errors:
            print(f"   - {err}", file=sys.stderr)
        return 1

    try:
        topic_dir, video_deliver_dir = _resolve_deliver_dirs(proj_dir, args.deliver_dir)
    except ValueError as exc:
        print(f"❌ 交付目录解析失败：{exc}", file=sys.stderr)
        return 1

    final_mp4 = proj_dir / "video" / "final.mp4"
    search_dirs: list[Path] = []
    if video_deliver_dir.is_dir():
        search_dirs.append(video_deliver_dir)
    if topic_dir != video_deliver_dir and topic_dir.is_dir():
        search_dirs.append(topic_dir)

    has_local_final = final_mp4.is_file() and final_mp4.stat().st_size > 0
    receipt_p = proj_dir / "archive-receipt.json"
    fallback_delivered_mp4: Path | None = None
    expected_receipt_sha: str | None = None
    if not has_local_final and receipt_p.is_file():
        try:
            prev_rc = json.loads(receipt_p.read_text(encoding="utf-8"))
            raw_sha = str(prev_rc.get("finalMp4Sha256") or "").strip().lower()
            if len(raw_sha) == 64:
                expected_receipt_sha = raw_sha
        except (OSError, ValueError):
            expected_receipt_sha = None

    if not has_local_final:
        if expected_receipt_sha:
            for sd in search_dirs:
                for cand_mp4 in sorted(sd.glob("*.mp4")):
                    if (
                        cand_mp4.is_file()
                        and cand_mp4.stat().st_size > 0
                        and not _is_sample_deliverable_name(cand_mp4)
                        and _sha256_file(cand_mp4) == expected_receipt_sha
                    ):
                        fallback_delivered_mp4 = cand_mp4
                        break
                if fallback_delivered_mp4:
                    break
        if fallback_delivered_mp4 is None:
            print(f"❌ 完结态核验失败：{proj_dir} 缺少正式精渲成片 video/final.mp4（严禁归档未验收半成品）", file=sys.stderr)
            return 1

    entry = extract_style_ledger_entry(proj_dir, skins_data)
    if entry is None:
        print(f"❌ 剧本核验失败：{proj_dir} 缺少有效 plan.json 或 video/.stage-plan-final.json", file=sys.stderr)
        return 1

    ledger_p = Path(args.ledger).expanduser().resolve() if args.ledger else (projects_root / "style-ledger.json")
    final_sha = _sha256_file(final_mp4) if has_local_final else str(expected_receipt_sha)

    reused_mp4: Path | None = None
    src_mp4_to_copy: Path | None = final_mp4 if has_local_final else fallback_delivered_mp4
    if has_local_final:
        # 仅在目标 视频/ 子目录内查重复用，严禁因外层 topic_dir 残留旧平铺 MP4 而跳过拷入 视频/ 导致交付包分裂
        if video_deliver_dir.is_dir():
            for cand_mp4 in sorted(video_deliver_dir.glob("*.mp4")):
                if (
                    cand_mp4.is_file()
                    and not _is_sample_deliverable_name(cand_mp4)
                    and cand_mp4.stat().st_size == final_mp4.stat().st_size
                ):
                    if _sha256_file(cand_mp4) == final_sha:
                        reused_mp4 = cand_mp4
                        break
    elif fallback_delivered_mp4 is not None and fallback_delivered_mp4.parent == video_deliver_dir:
        reused_mp4 = fallback_delivered_mp4

    copied_files: list[str] = []
    extra_files = _collect_archive_extras(proj_dir, copy_files)
    if not dry_run:
        video_deliver_dir.mkdir(parents=True, exist_ok=True)
        if reused_mp4 is None:
            assert src_mp4_to_copy is not None
            dst_mp4 = video_deliver_dir / "final.mp4"
            shutil.copy2(src_mp4_to_copy, dst_mp4)
            if _sha256_file(dst_mp4) != final_sha:
                raise RuntimeError(f"交付成品 SHA-256 校验不一致：{dst_mp4}")
            copied_files.append(str(dst_mp4))
        for ep in extra_files:
            dst_e = video_deliver_dir / ep.name
            if not dst_e.exists() or _sha256_file(dst_e) != _sha256_file(ep):
                shutil.copy2(ep, dst_e)
                copied_files.append(str(dst_e))
    else:
        if reused_mp4 is None:
            copied_files.append(str(video_deliver_dir / "final.mp4"))
        for ep in extra_files:
            dst_e = video_deliver_dir / ep.name
            if not dst_e.exists() or _sha256_file(dst_e) != _sha256_file(ep):
                copied_files.append(str(dst_e))

    # 清重留轻：仅清理纯派生中间层 + 已在交付区完成 SHA-256 验真的重复 final.mp4；强制保留冷区唯一人声主干音！
    has_root_plan = (proj_dir / "plan.json").is_file()
    trash_targets: list[Path] = [
        *proj_dir.glob("video/sample-*.mp4"),
        *proj_dir.glob("video/mix-*.wav"),
        *proj_dir.glob("video/mix-*.sfx.wav"),
    ]
    vcache = proj_dir / "video" / ".vclip_cache"
    if vcache.exists():
        trash_targets.append(vcache)
    for sp in proj_dir.glob("video/.stage-plan-*.json"):
        if has_root_plan or sp.name != ".stage-plan-final.json":
            trash_targets.append(sp)

    # 若存在多份重录候选音频（如 narration_595.wav），只保留主干音 narration.wav，严禁把唯一人声干音扔进废纸篓
    primary_voice = (proj_dir / "audio" / "narration.wav") if (proj_dir / "audio" / "narration.wav").is_file() else (proj_dir / "narration.wav")
    if primary_voice.is_file():
        for extra_wav in proj_dir.glob("audio/narration_*.wav"):
            if extra_wav.resolve() != primary_voice.resolve():
                trash_targets.append(extra_wav)

    if not getattr(args, "keep_deliverables_in_cold", False):
        trash_targets.append(final_mp4)

    pending_trash = _dedup_existing_paths(trash_targets)
    receipt = {
        "projectId": proj_dir.name,
        "archivedAt": datetime.now(timezone.utc).astimezone().isoformat(timespec="seconds"),
        "finalMp4Sha256": final_sha,
        "topicDir": str(topic_dir),
        "deliverDir": str(video_deliver_dir),
        "reusedExistingDeliverable": str(reused_mp4) if reused_mp4 else None,
        "copiedFiles": copied_files,
        "keptPrimaryVoice": str(primary_voice.relative_to(proj_dir)) if primary_voice.is_file() else None,
        "trashedDerivedCount": len(pending_trash),
        "coldPath": str(cold_dst),
    }
    if not dry_run:
        # 先落盘 SHA-256 归档回执与视觉账本，再清理本地派生件，确保任意时刻中断均可凭回执幂等续跑
        atomic_write_text(receipt_p, json.dumps(receipt, ensure_ascii=False, indent=2) + "\n")
    _update_style_ledger_locked(ledger_p, [entry], dry_run=dry_run)
    trashed = _safe_trash(pending_trash, dry_run=dry_run)
    if not dry_run:
        cold_root.mkdir(parents=True, exist_ok=True)
        shutil.move(str(proj_dir), str(cold_dst))

    mode_tag = "[DRY-RUN] " if dry_run else ""
    if not copy_files:
        print(f"⚠️ {mode_tag}未发现 video/发布文案*.txt（若需附带发布文案请按纯净格式放入 video/）")
    reuse_str = f"复用已有同哈希交付 {reused_mp4.name}（附属件已同步至 {video_deliver_dir}）" if reused_mp4 else f"已导出至 {video_deliver_dir}"
    print(
        f"✅ {mode_tag}定稿冷归档完成：{proj_dir.name} -> {cold_dst}｜{reuse_str}｜"
        f"清理派生件 {len(trashed)} 项（已保留主干音与复利底稿）｜账本已更新 {ledger_p.name}"
    )
    return 0


def main() -> int:
    ap = argparse.ArgumentParser(description="IP 视频极速总控脚手架（doctor / prep / render / remux-audio / cover）")
    sub = ap.add_subparsers(dest="cmd", required=True)

    p_doc = sub.add_parser("doctor", help="分级依赖体检（核心必选 vs 按需可选模块）")
    p_doc.add_argument("--require-avatar", action="store_true", help="将同舞台小人资产视为必选")
    p_doc.add_argument("--require-whisper", action="store_true", help="将本机 Whisper 缓存视为必选")
    p_doc.add_argument("--require-motion-lib", action="store_true", help="将 144 动效库 CLI 视为必选")

    p_prep = sub.add_parser("prep", help="一键转 WAV + 本机 mlx-whisper 真实物理时间轴校对 + 原稿对齐与安全切镜气口表")
    p_prep.add_argument("--audio", required=True, help="配音音频路径（mp3/wav）")
    p_prep.add_argument("--out-dir", required=True, help="输出目录")
    p_prep.add_argument("--script", default=None, help="可选（强烈推荐）：定稿文案纯文本路径，执行原文字面 100% 保留 + 本机 Whisper 物理秒数强制对齐")
    p_prep.add_argument("--min-match-ratio", type=float, default=0.80, help="原稿与本机 Whisper 识别最低对齐率阈值（默认 0.80，低于即报错防错配）")

    p_loc = sub.add_parser("locate", help="macOS 原生 Swift Vision OCR 截图文字精准定位（同时输出 focusRect 0..1 与 annotations 0..100 三套坐标）")
    p_loc.add_argument("--image", required=True, help="待定位截图路径（png/jpg/webp）")
    p_loc.add_argument("--query", action="append", default=[], help="可选：要精准框选的目标文字子串（可多次传入；省略则输出全图所有文字行）")
    p_loc.add_argument("--out", default=None, help="可选：将定位结果写入 JSON 文件")

    voice_profile_choices = load_voice_profile_choices()

    p_ren = sub.add_parser("render", help="一键体检 + 静态质检 + 同舞台小人 + 运行态联系表 + 混音 + 极速渲染 + 导出 SRT")
    p_ren.add_argument("--plan", required=True, help="剧本 JSON 路径")
    p_ren.add_argument("--out-dir", required=True, help="输出目录")
    p_ren.add_argument("--stage", default=None, help="可选自定义舞台 HTML（默认用 templates/keynote-stage.html）")
    p_ren.add_argument("--audio", default=None, help="可选人声 WAV/MP3 路径（不传则为无旁白模式）")
    p_ren.add_argument("--words", default=None, help="本机 mlx_whisper 校对后的 words.json 路径（用于防字中切镜、triggerWord 与自由 HTML ctx.wordAt）")
    p_ren.add_argument("--allow-uncalibrated-words", action="store_true", help="仅测试用：允许加载未经本机 mlx_whisper 校对的外部扁平词表")
    p_ren.add_argument("--bgm", default=None, help="可选自定义配乐路径（有旁白默认纯配音+音效无 BGM，显式传入才混配乐；无旁白模式必传）")
    p_ren.add_argument("--voice-profile", choices=voice_profile_choices, default="auto", help=f"人声润色档位（唯一真源 assets/voice-presets.json）：{' / '.join(voice_profile_choices)}")
    p_ren.add_argument("--brief", default=None, help="可选选题母本 brief.md 路径（配合 --avatar auto 与 voice_profile frontmatter 读取）")
    p_ren.add_argument("--avatar", choices=("auto", "on", "off"), default="auto", help="同舞台小人策略：auto（按 --brief 或 plan.json）/ on / off")
    p_ren.add_argument("--sample", type=float, default=None, help="仅渲染前 N 秒短样（如 20），批准后去掉此参数并加 --approved-by-user 出全片")
    p_ren.add_argument("--approved-by-user", action="store_true", help="显式确认用户已审过联系表与短样并批准全片精渲（全片精渲必填门禁）")
    p_ren.add_argument("--draft", action="store_true", help="草稿极速模式（720p24）")
    p_ren.add_argument("--workers", type=int, default=2, help="并发浏览器进程数（默认 2）")
    p_ren.add_argument("--sheet-only", action="store_true", help="只出联系表与运行态自检，暂不渲染 MP4")
    p_ren.add_argument("--skip-lint", action="store_true", help="跳过 lint_flow 静态质检")
    p_ren.add_argument("--allow-text-heavy", action="store_true", help="纯观点/数据片放行，豁免全片独立本地素材数下限")
    p_ren.add_argument("--include-transitions", action="store_true", help="联系表额外包含切页过渡中间帧")
    p_ren.add_argument("--sheet-range", default=None, help="可选：区间密集动作抽帧（如 2.0-5.5），配合音频自动在联系表底部叠画声波对齐条")
    p_ren.add_argument("--sheet-waveform", action="store_true", help="在常规联系表底部叠画真实音频波形与抽帧游标线")
    p_ren.add_argument("--allow-inspect-warn", action="store_true", help="运行态联系表有告警时仍继续渲染")
    p_ren.add_argument("--allow-freeze-warn", action="store_true", help="freezedetect 检出异常死停时仍返回 0（仅调试用，正式禁开）")
    p_ren.add_argument("--max-freeze-sec", type=float, default=5.0, help="freezedetect 死停阻断时长阈值（秒，默认 5.0）")
    p_ren.add_argument("--recent-dir", action="append", default=[], help="可选：跨片防撞扫描目录（默认自动推同级根目录）")
    p_ren.add_argument("--ledger", default=None, help="可选：显式指定跨期视觉指纹账本 style-ledger.json 路径")
    p_ren.add_argument("--no-recent-check", action="store_true", help="跳过自动跨片防撞目录与账本推导")
    p_ren.add_argument("--montage", action="store_true", help="可选：开启开场 6–8 秒高能快剪蒙太奇预告（默认关闭）")
    p_ren.add_argument("--no-montage", action="store_true", help="强制关闭开场快剪蒙太奇（即使 plan.json 已声明开启）")
    p_ren.add_argument("--montage-sec", type=float, default=None, help="可选：开场快剪蒙太奇目标总时长（秒，默认 6.0）")

    p_rmx = sub.add_parser("remux-audio", help="1 秒无损换音轨（-c:v copy 零重渲画面；补 BGM 须传 --voice+--events，整轨替换须显式 --replace-full-track）")
    p_rmx.add_argument("--video", required=True, help="已有成片 MP4")
    p_rmx.add_argument("--out", required=True, help="换轨后输出 MP4")
    p_rmx.add_argument("--voice", default=None, help="人声 WAV（与 --events 配合重混音，可选叠加 --bgm 补床）")
    p_rmx.add_argument("--events", default=None, help="SFX events.json")
    p_rmx.add_argument("--bgm", default=None, help="新配乐文件路径")
    p_rmx.add_argument("--replace-full-track", action="store_true", help="显式确认整轨替换原音频（仅用于无旁白纯配乐片，不保留原人声）")
    p_rmx.add_argument("--voice-profile", choices=voice_profile_choices, default="auto", help=f"人声润色档位（唯一真源 assets/voice-presets.json）：{' / '.join(voice_profile_choices)}")

    p_cov = sub.add_parser("cover", help="生成 3:4 独立视频封面（8 版式 × 3 构图域，纯色大字、零字幕条、零小人、上短下长）")
    p_cov.add_argument("--spec", required=True, help="封面配置 JSON 路径")
    p_cov.add_argument("--out", required=True, help="输出 PNG 路径")
    p_cov.add_argument("--allow-title-warn", action="store_true", help="放行两行宽度告警")
    p_cov.add_argument("--ledger", default=None, help="可选：跨期视觉指纹账本 style-ledger.json 路径")
    p_cov.add_argument("--no-ledger-check", action="store_true", help="跳过自动账本跨期封面冷却校验")
    p_cov.add_argument("--allow-domain-repeat", action="store_true", help="放行同构图域不同版式（仍禁同 layout 连撞）")
    p_cov.add_argument("--compare-ref", default=None, help="可选：外部正向标杆封面参考图路径")
    p_cov.add_argument("--compare-out", default=None, help="可选：并排对照图输出路径")

    p_arc = sub.add_parser("archive", help="定稿冷热归档：SHA-256 核验导出交付包 + 排他锁写 style-ledger.json + 保干音清派生 + 迁入 _archive/ 冷区")
    p_arc.add_argument("--project-dir", default=None, help="单期已完结视频工程目录")
    p_arc.add_argument("--deliver-dir", default=None, help="可选交付选题目录（默认 ~/Downloads/IP内容/{YYYY-MM-DD}-{slug}，视频成品统一落其下 视频/ 子目录；若路径末尾已是 视频 则直写该目录）")
    p_arc.add_argument("--ledger", default=None, help="可选 style-ledger.json 路径（默认 <video-projects>/style-ledger.json）")
    p_arc.add_argument("--keep-deliverables-in-cold", action="store_true", help="在冷归档目录额外保留原 video/final.mp4")
    p_arc.add_argument("--init-ledger", action="store_true", help="存量诚实初始化：只读扫描 --projects-root 已完结五池成片回填账本，跳过旧架构与未成片")
    p_arc.add_argument("--projects-root", default=None, help="--init-ledger 扫描的视频工程根目录")
    p_arc.add_argument("--dry-run", action="store_true", help="仅预演输出对账，不写账本、不移文件")

    args = ap.parse_args()
    if args.cmd == "doctor":
        return cmd_doctor(args)
    if args.cmd == "prep":
        return cmd_prep(args)
    if args.cmd == "locate":
        return cmd_locate(args)
    if args.cmd == "render":
        return cmd_render(args)
    if args.cmd == "remux-audio":
        return cmd_remux_audio(args)
    if args.cmd == "cover":
        return cmd_cover(args)
    if args.cmd == "archive":
        return cmd_archive(args)
    return 1


if __name__ == "__main__":
    raise SystemExit(main())
