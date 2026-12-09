#!/usr/bin/env python3
"""本地轻量热更新脚本：将最新前端 web/dist 与三份随包商品技能写入工作台 updates/active/。

无需重新打包 .app、无需重签名、不强杀正在运行或排期发布中的工作台进程；
写入完成后随时关闭并重新打开工作台即可生效。若检测到自上次安装 .app 以来有
Rust 宿主代码改动，默认拦截并提示改走完整宿主构建安装，防止前后端版本错配。
"""

from __future__ import annotations

import argparse
from datetime import datetime, timezone
import hashlib
import json
from pathlib import Path
import re
import shutil
import subprocess
import sys

sys.dont_write_bytecode = True

PRODUCT_SKILLS = ("xiaohongshu-product-upload", "xiaohongshu-shop-ops", "baidu-netdisk")
DEFAULT_APP = Path("/Applications/工作台.app")
DEFAULT_APP_DATA = Path.home() / ".config/content-workbench"


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(65536), b""):
            h.update(chunk)
    return h.hexdigest()


def run_cmd(cmd: list[str], cwd: Path) -> subprocess.CompletedProcess[str]:
    return subprocess.run(cmd, cwd=cwd, text=True, capture_output=True, check=True)


def extract_commit(version_text: str) -> str | None:
    m = re.search(r"\(([0-9a-fA-F]{7,40})\)", version_text or "")
    return m.group(1) if m else None


def detect_rust_changes_since(repo: Path, installed_commit: str | None) -> list[str]:
    if not installed_commit:
        return []
    verify = subprocess.run(
        ["git", "cat-file", "-e", f"{installed_commit}^{{commit}}"],
        cwd=repo,
        capture_output=True,
    )
    if verify.returncode != 0:
        return []
    committed = run_cmd(
        ["git", "diff", "--name-only", f"{installed_commit}..HEAD", "--", "apps/desktop-rust/src", "apps/desktop-rust/Cargo.toml", "apps/desktop-rust/Cargo.lock"],
        cwd=repo,
    ).stdout.splitlines()
    uncommitted = run_cmd(
        ["git", "diff", "--name-only", "--", "apps/desktop-rust/src", "apps/desktop-rust/Cargo.toml", "apps/desktop-rust/Cargo.lock"],
        cwd=repo,
    ).stdout.splitlines()
    return sorted({line.strip() for line in (*committed, *uncommitted) if line.strip()})


def clear_overlay(app_data: Path) -> dict:
    updates_root = app_data / "updates"
    removed: list[str] = []
    for name in ("active", "previous", "state.json"):
        target = updates_root / name
        if target.exists():
            if shutil.which("trash"):
                subprocess.run(["/usr/bin/trash", str(target)], check=True)
            elif target.is_dir():
                shutil.rmtree(target)
            else:
                target.unlink()
            removed.append(str(target))
    return {"ok": True, "action": "clear", "removed": removed}


def apply_overlay(
    repo: Path,
    app_data: Path,
    live_app: Path,
    *,
    build_web: bool = False,
    force: bool = False,
) -> dict:
    installed_version = ""
    installed_commit = None
    manifest_in_app = live_app / "Contents/Resources/candidate.json"
    if manifest_in_app.is_file():
        data = json.loads(manifest_in_app.read_text(encoding="utf-8"))
        installed_version = str(data.get("version") or "")
        installed_commit = extract_commit(installed_version)

    rust_changes = detect_rust_changes_since(repo, installed_commit)
    if rust_changes and not force:
        joined = "\n  - ".join(rust_changes[:10])
        raise RuntimeError(
            "检测到自当前已安装工作台以来存在 Rust 宿主代码改动，不能仅做轻量热更：\n"
            f"  - {joined}\n"
            "请先运行 cargo build --release 与 scripts/install-mac-desktop.py 更新宿主（调试可加 --force）。"
        )

    if build_web:
        subprocess.run(["npm", "run", "build:web"], cwd=repo, check=True)

    web_dist = repo / "web/dist"
    index_html = web_dist / "index.html"
    assets_dir = web_dist / "assets"
    if not index_html.is_file() or not assets_dir.is_dir():
        raise RuntimeError("缺少 web/dist/index.html 或 web/dist/assets，请先执行 npm run build:web 或传入 --build")

    pkg_version = str(json.loads((repo / "package.json").read_text(encoding="utf-8"))["version"])
    commit = run_cmd(["git", "rev-parse", "--short=8", "HEAD"], cwd=repo).stdout.strip()
    dirty_frontend = bool(
        run_cmd(
            ["git", "status", "--porcelain", "--", "web/src", "web/index.html", "resources/product-workspace/skills"],
            cwd=repo,
        ).stdout.strip()
    )
    now_iso = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")

    updates_root = app_data / "updates"
    staging_root = updates_root / "staging"
    unpacked = staging_root / "local-overlay"
    active = updates_root / "active"
    previous = updates_root / "previous"

    staging_root.mkdir(parents=True, exist_ok=True)
    if unpacked.exists():
        shutil.rmtree(unpacked)
    unpacked.mkdir(parents=True)

    # 1. 复制前端界面目录
    dst_renderer = unpacked / "renderer"
    dst_renderer.mkdir(parents=True)
    shutil.copy2(index_html, dst_renderer / "index.html")
    shutil.copytree(assets_dir, dst_renderer / "assets")
    index_sha = sha256_file(dst_renderer / "index.html")

    # 2. 复制三份随包商品技能（跳过缓存字节码）
    skills_src_root = repo / "resources/product-workspace/skills"
    skills_dst_root = unpacked / "product-workspace/skills"
    synced_skills: list[str] = []
    for name in PRODUCT_SKILLS:
        src = skills_src_root / name
        if (src / "SKILL.md").is_file():
            shutil.copytree(
                src,
                skills_dst_root / name,
                ignore=shutil.ignore_patterns("__pycache__", "*.pyc"),
            )
            synced_skills.append(name)

    # 3. 写入符合 updates.rs 校验契约的 manifest.json
    overlay_commit = f"{commit}-dirty" if dirty_frontend else commit
    manifest = {
        "schemaVersion": 1,
        "version": pkg_version,
        "commit": overlay_commit,
        "channel": "local",
        "publishedAt": now_iso,
        "notes": "本地轻量热更新（仅前端与随包技能）",
        "minHostVersion": pkg_version,
        "minRuntimeCodex": None,
        "requiresHostUpdate": False,
        "requiresFullInstaller": False,
        "overlay": {
            "fileName": "local-overlay",
            "sha256": "",
            "size": 0,
            "rendererIndexSha256": index_sha,
        },
    }
    (unpacked / "manifest.json").write_text(
        json.dumps(manifest, ensure_ascii=False, indent=2) + "\n",
        encoding="utf-8",
    )

    # 4. 原子三槽切换：active -> previous, unpacked -> active
    if previous.exists():
        shutil.rmtree(previous)
    had_active = active.exists()
    if had_active:
        active.rename(previous)
    try:
        unpacked.rename(active)
    except Exception:
        if had_active and previous.exists() and not active.exists():
            previous.rename(active)
        raise

    # 5. 更新 updates/state.json，保证「关于工作台」与更新状态可读
    state_path = updates_root / "state.json"
    state_obj: dict = {}
    if state_path.is_file():
        try:
            loaded = json.loads(state_path.read_text(encoding="utf-8"))
            if isinstance(loaded, dict):
                state_obj = loaded
        except Exception:
            state_obj = {}
    state_obj["installedOverlay"] = {
        "version": pkg_version,
        "commit": overlay_commit,
        "channel": "local",
        "installedAt": now_iso,
    }
    state_path.write_text(
        json.dumps(state_obj, ensure_ascii=False, indent=2) + "\n",
        encoding="utf-8",
    )

    return {
        "ok": True,
        "action": "apply",
        "version": f"v{pkg_version} ({overlay_commit})",
        "hostVersion": installed_version or "unknown",
        "activeDir": str(active),
        "rendererIndexSha256": index_sha,
        "syncedSkills": synced_skills,
        "restartRequired": True,
        "message": "轻量热更新已写入 ~/.config/content-workbench/updates/active/，随时关闭并重新打开工作台即可生效（不中断当前定时发布）。",
    }


def main() -> int:
    parser = argparse.ArgumentParser(description="将最新前端与随包技能写入本地工作台热更新层（免重打 .app）")
    parser.add_argument("--build", action="store_true", help="写入前先自动执行 npm run build:web")
    parser.add_argument("--force", action="store_true", help="忽略 Rust 宿主代码变更检测强行写入前端热更")
    parser.add_argument("--clear", action="store_true", help="清除本地热更新层，回退使用 .app 内置版本")
    parser.add_argument("--app-data", default=str(DEFAULT_APP_DATA), help="工作台应用数据目录")
    parser.add_argument("--live-app", default=str(DEFAULT_APP), help="已安装的正式版 .app 路径")
    args = parser.parse_args()

    repo = Path(__file__).resolve().parent.parent
    app_data = Path(args.app_data).expanduser().resolve()
    live_app = Path(args.live_app).expanduser().resolve()

    if args.clear:
        result = clear_overlay(app_data)
    else:
        result = apply_overlay(repo, app_data, live_app, build_web=args.build, force=args.force)
    print(json.dumps(result, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
