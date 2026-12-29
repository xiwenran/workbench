#!/usr/bin/env python3
"""Mac 正式版工作台统一防覆盖安装脚本。

硬闸门：
1. 校验 apps/desktop-rust、web、packages 无未提交改动（防脏工作区打幽灵包）；
2. 校验 /Applications/工作台.app 当前版本与 --expect-previous 一致（防跨会话静默覆盖）；
3. 校验无进行中发布任务、2 分钟内无待发任务、无进行中目录上传；
4. 复用随包资源，替换 Rust 二进制（除非 --web-only）、web/dist 与 6 项内置业务技能；
5. 重新签名、--verify --deep --strict、原子替换与失败自动回滚、/health 回验、排期 SHA-256 对账、移入废纸篓清理临时层。
"""
import argparse
import hashlib
import json
import os
import re
import shutil
import signal
import subprocess
import time
from pathlib import Path
from urllib.request import ProxyHandler, build_opener


def run(cmd, cwd=None):
    return subprocess.run(cmd, cwd=cwd, check=True, capture_output=True, text=True)


def verify_sign(app: Path):
    subprocess.run(["/usr/bin/codesign", "--verify", "--deep", "--strict", str(app)], check=True)


def read_queue(cfg_root: Path):
    p = cfg_root / "publishing-scheduled-approvals.json"
    return list(json.loads(p.read_text()).get("jobs", {}).values()) if p.is_file() else []


def schedule_sig(jobs):
    rows = sorted((j["id"], j["approval"]["recordId"], j["dueAt"]) for j in jobs)
    return hashlib.sha256(json.dumps(rows, separators=(",", ":")).encode()).hexdigest()


def check_idle(cfg_root: Path):
    jobs = read_queue(cfg_root)
    if any(j.get("phase") == "running" for j in jobs):
        raise RuntimeError("仍有发布任务正在执行，暂缓替换")
    now = time.time() * 1000
    if any(
        j.get("phase") in ("queued", "retry_queued", "following")
        and now - 60000 <= j.get("nextAt", 0) <= now + 120000
        for j in jobs
    ):
        raise RuntimeError("2 分钟内有待发或回查任务，暂缓替换")
    upload_dir = cfg_root / "product-workspace/directory-uploads"
    if upload_dir.is_dir():
        has_curl = bool(
            subprocess.run(["/usr/bin/pgrep", "-x", "curl"], capture_output=True, text=True).stdout.strip()
        )
        now_sec = time.time()
        for p in upload_dir.glob("*.json"):
            if json.loads(p.read_text()).get("status") != "running":
                continue
            age_sec = now_sec - p.stat().st_mtime
            if age_sec < 300 or has_curl:
                raise RuntimeError(f"仍有目录上传处于执行中（{p.name}），暂缓替换")
            print(f"[check_idle] 检测到已中断残留批次 {p.name}（{age_sec / 60:.1f} 分钟未更新且无 curl 进程），放行安装")
    return schedule_sig(jobs), len(jobs)


def stop_app(app: Path, binary_rel: Path):
    file_path = str(app / binary_rel)
    pids = subprocess.run(["/usr/sbin/lsof", "-t", file_path], capture_output=True, text=True).stdout.split()
    for pid in sorted(set(pids)):
        try:
            os.kill(int(pid), signal.SIGTERM)
        except ProcessLookupError:
            pass
    deadline = time.monotonic() + 18
    while time.monotonic() < deadline:
        res = subprocess.run(["/usr/sbin/lsof", "-t", file_path], capture_output=True, text=True)
        if res.returncode == 1 and not res.stdout.strip():
            return
        time.sleep(0.3)
    raise RuntimeError("正式应用进程在 SIGTERM 后仍未退出")


def start_and_check(app: Path, binary_rel: Path):
    subprocess.run(["/usr/bin/open", str(app)], check=True)
    deadline = time.monotonic() + 30
    opener = build_opener(ProxyHandler({}))
    while time.monotonic() < deadline:
        pids = subprocess.run(["/usr/sbin/lsof", "-t", str(app / binary_rel)], capture_output=True, text=True).stdout.split()
        for pid in sorted(set(pids)):
            listeners = subprocess.run(
                ["/usr/sbin/lsof", "-a", "-nP", "-p", pid, "-iTCP", "-sTCP:LISTEN"],
                capture_output=True, text=True,
            ).stdout
            for port in re.findall(r"127\.0\.0\.1:(\d+) \(LISTEN\)", listeners):
                try:
                    with opener.open(f"http://127.0.0.1:{port}/health", timeout=2) as resp:
                        if resp.status == 200:
                            return int(pid), int(port)
                except OSError:
                    continue
        time.sleep(0.5)
    raise RuntimeError("正式工作台本地服务未通过 /health 回验")


def main():
    parser = argparse.ArgumentParser(description="安全替换安装 Mac 正式版工作台")
    parser.add_argument("--expect-previous", required=True, help="当前已安装应用的 8 位提交号或完整 version，防止跨会话静默覆盖")
    parser.add_argument("--web-only", action="store_true", help="仅替换前端 web/dist，复用现有 Rust 二进制")
    args = parser.parse_args()

    repo = Path(__file__).resolve().parent.parent
    dirty = run(["git", "diff", "--name-only", "--", "apps/desktop-rust", "web", "packages", "resources/product-workspace/skills", "resources/agent-skills", "scripts/workbench-bridge-client.mjs", "scripts/workbench-notes.mjs", "scripts/workbench-publish.mjs"], cwd=repo).stdout.strip()
    if dirty:
        raise RuntimeError(f"核心源码存在未提交改动，禁止替换正式版：\n{dirty}")

    commit = run(["git", "rev-parse", "--short=8", "HEAD"], cwd=repo).stdout.strip()
    pkg_version = json.loads((repo / "package.json").read_text())["version"]
    new_version = f"v{pkg_version} ({commit})"

    live = Path("/Applications/工作台.app")
    binary_rel = Path("Contents/MacOS/workbench-desktop")
    manifest_rel = Path("Contents/Resources/candidate.json")
    resources_rel = Path("Contents/Resources")

    old_manifest = json.loads((live / manifest_rel).read_text())
    if args.expect_previous not in (old_manifest["version"],) and f"({args.expect_previous})" not in old_manifest["version"]:
        raise RuntimeError(f"已安装版本为 {old_manifest['version']}，与预期 {args.expect_previous} 不符，已中止防覆盖")
    if old_manifest.get("channel") != "production":
        raise RuntimeError(f"当前应用通道为 {old_manifest.get('channel')}，非 production")

    web_dist = repo / "web/dist"
    new_binary = repo / "apps/desktop-rust/target/release/workbench-desktop"
    if not (web_dist / "index.html").is_file() or not (web_dist / "assets").is_dir():
        raise RuntimeError("缺少 web/dist，请先执行 npm run build:web")
    if not args.web_only and not new_binary.is_file():
        raise RuntimeError("缺少 Rust release 二进制，请先执行 cargo build --release")

    job = repo / ".tmp" / f"workbench-install-{commit}"
    if job.exists():
        subprocess.run(["/usr/bin/trash", str(job)], check=True)
    job.mkdir(parents=True)

    candidate = job / "candidate/工作台.app"
    incoming = live.with_name(f".工作台-更新-{commit}.app")
    backup = job / "rollback/工作台.app"
    if incoming.exists():
        subprocess.run(["/usr/bin/trash", str(incoming)], check=True)

    verify_sign(live)
    candidate.parent.mkdir(parents=True, exist_ok=True)
    subprocess.run(["/bin/cp", "-cR", str(live), str(candidate)], check=True)
    if not args.web_only:
        shutil.copy2(new_binary, candidate / binary_rel)
    renderer = candidate / resources_rel / "renderer"
    if (renderer / "assets").exists():
        shutil.rmtree(renderer / "assets")
    shutil.copytree(web_dist / "assets", renderer / "assets")
    shutil.copy2(web_dist / "index.html", renderer / "index.html")
    brand_icns = repo / "web/public/branding/app-icon.icns"
    if brand_icns.is_file():
        shutil.copy2(brand_icns, candidate / resources_rel / "app-icon.icns")

    product_skills_src = repo / "resources/product-workspace/skills"
    product_skills_dst = candidate / resources_rel / "product-workspace/skills"
    product_skills_dst.mkdir(parents=True, exist_ok=True)
    for skill_name in ("xiaohongshu-product-upload", "xiaohongshu-shop-ops", "baidu-netdisk"):
        src_dir = product_skills_src / skill_name
        dst_dir = product_skills_dst / skill_name
        if not src_dir.is_dir():
            raise RuntimeError(f"缺少随包商品技能目录：{src_dir}")
        if dst_dir.exists():
            shutil.rmtree(dst_dir)
        shutil.copytree(src_dir, dst_dir, ignore=shutil.ignore_patterns("__pycache__", "*.pyc"))

    agent_skills_src = repo / "resources/agent-skills"
    agent_skills_dst = candidate / resources_rel / "agent-skills"
    agent_skills_dst.mkdir(parents=True, exist_ok=True)
    for skill_name in ("workbench-notes", "workbench-publish", "topic-radar"):
        src_dir = agent_skills_src / skill_name
        dst_dir = agent_skills_dst / skill_name
        if not src_dir.is_dir():
            raise RuntimeError(f"缺少随包 Agent 技能目录：{src_dir}")
        if dst_dir.exists():
            shutil.rmtree(dst_dir)
        shutil.copytree(src_dir, dst_dir, ignore=shutil.ignore_patterns("__pycache__", "*.pyc"))
    for dst_rel, src_rel in (
        ("workbench-publish/scripts/workbench-bridge-client.mjs", "scripts/workbench-bridge-client.mjs"),
        ("workbench-publish/scripts/workbench-publish.mjs", "scripts/workbench-publish.mjs"),
        ("workbench-notes/scripts/workbench-bridge-client.mjs", "scripts/workbench-bridge-client.mjs"),
        ("workbench-notes/scripts/workbench-notes.mjs", "scripts/workbench-notes.mjs"),
    ):
        dst_file = agent_skills_dst / dst_rel
        dst_file.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(repo / src_rel, dst_file)

    # 迁移旧 wechat-runtime 至 bundled-node（如需要）并校验 bundled-node 存在
    old_node_dir = candidate / resources_rel / "wechat-runtime"
    bundled_node_dir = candidate / resources_rel / "bundled-node"
    if not bundled_node_dir.is_dir() and old_node_dir.is_dir():
        old_node_dir.rename(bundled_node_dir)
    if not (bundled_node_dir / "bin/node").is_file():
        raise RuntimeError(f"缺少随包 Node.js 可执行文件：{bundled_node_dir / 'bin/node'}")

    # 清理已下线重资产运行时与旧资源
    for obsolete in (
        candidate / resources_rel / "app",
        candidate / resources_rel / "vendor/codex",
        candidate / resources_rel / "echo",
        candidate / resources_rel / "wechat-runtime",
        candidate / resources_rel / "computer-use",
        candidate / resources_rel / "browser-automation",
        candidate / resources_rel / "video/python-packages",
        candidate / resources_rel / "video/controlled-render.mjs",
        candidate / resources_rel / "vendor/video",
        candidate / resources_rel / "tools",
        candidate / resources_rel / "node_modules",
        renderer / "workflow-previews",
        renderer / "animation-effects",
        candidate / "Contents/PlugIns/ShareWorkbench.appex",
    ):
        if obsolete.is_dir():
            shutil.rmtree(obsolete)
        elif obsolete.is_file() or obsolete.is_symlink():
            obsolete.unlink()
    plugins_dir = candidate / "Contents/PlugIns"
    if plugins_dir.is_dir() and not any(plugins_dir.iterdir()):
        plugins_dir.rmdir()

    cleaned_manifest = {
        k: v
        for k, v in old_manifest.items()
        if k not in (
            "codex",
            "previewCount",
            "previewBytes",
            "youtubeRuntime",
            "browserAutomation",
            "computerUse",
            "mobileDouyin",
            "wechatShare",
            "videoRenderer",
        )
    }
    (candidate / manifest_rel).write_text(
        json.dumps(
            {
                **cleaned_manifest,
                "version": new_version,
                "sourceModified": False,
                "productSkills": ["xiaohongshu-product-upload", "xiaohongshu-shop-ops", "baidu-netdisk"],
                "agentSkills": ["workbench-notes", "workbench-publish", "topic-radar"],
            },
            ensure_ascii=False,
            indent=2,
        ) + "\n"
    )
    subprocess.run(["/usr/bin/codesign", "--force", "--sign", "-", "--timestamp=none", str(candidate)], check=True)
    verify_sign(candidate)

    cfg_root = Path.home() / ".config/content-workbench"
    sig_before, count_before = check_idle(cfg_root)
    subprocess.run(["/usr/bin/ditto", str(candidate), str(incoming)], check=True)
    verify_sign(incoming)
    backup.parent.mkdir(parents=True, exist_ok=True)
    stop_app(live, binary_rel)
    live.rename(backup)
    try:
        incoming.rename(live)
        verify_sign(live)
        updates_root = cfg_root / "updates"
        for stale in ("active", "previous", "state.json"):
            target = updates_root / stale
            if target.exists():
                subprocess.run(["/usr/bin/trash", str(target)], check=True)
        pid, port = start_and_check(live, binary_rel)
    except BaseException:
        if live.exists():
            stop_app(live, binary_rel)
            live.rename(incoming)
        backup.rename(live)
        start_and_check(live, binary_rel)
        raise

    sig_after, count_after = schedule_sig(read_queue(cfg_root)), len(read_queue(cfg_root))
    subprocess.run(["/usr/bin/trash", str(job)], check=True)
    print(json.dumps({
        "version": new_version,
        "previous": old_manifest["version"],
        "webOnly": args.web_only,
        "pid": pid,
        "port": port,
        "health": True,
        "scheduledRecordIdsAndTimesMatch": sig_before == sig_after,
        "recordsBefore": count_before,
        "recordsAfter": count_after,
        "tempCleaned": not job.exists(),
    }, ensure_ascii=False))


if __name__ == "__main__":
    main()
