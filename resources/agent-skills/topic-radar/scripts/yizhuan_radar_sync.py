#!/usr/bin/env python3
"""业务工作台选题参考工具（支持本地 JSON / CSV 快照导入、可选外部采集适配器与聚合看板生成）。

设计边界：
- 零新建 SQLite、零常驻守护服务：原始数据以纯文本 JSONL 持久化，状态与摘要采用跨平台文件锁与原子写入；
- 配置兼容读取：<数据目录>/themes.json（兼容既有 tracks.json）；
- 支持零依赖本地 JSON / CSV 快照导入（import），未安装外部采集工具时仍可正常浏览与检索；
- 使用易撰采集适配器（fetch）时前置 doctor 校验，并按主题分组声明的平台逐项核验。
"""
from __future__ import annotations

import argparse
from contextlib import contextmanager
import csv
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
from collections import Counter, defaultdict
from datetime import datetime, timedelta
from pathlib import Path
from typing import Any

def _resolve_default_data_dir() -> Path:
    for env_key in ("TOPIC_RADAR_DATA_DIR", "WORKBENCH_RADAR_DATA_DIR"):
        value = os.environ.get(env_key, "").strip()
        if value:
            return Path(value).expanduser()
    legacy = Path("~/Documents/内容工作台/业务资料/选题监控").expanduser()
    if legacy.exists():
        return legacy
    return Path("~/.topic-radar/data").expanduser()


DEFAULT_DATA_DIR = _resolve_default_data_dir()

DEFAULT_THEMES_CONFIG: dict[str, Any] = {
    "version": 1,
    "daily_search_budget": 120,
    "tracks": {
        "main": {
            "label": "主主题分组示例",
            "required_platforms": ["xiaohongshu", "douyin", "wechat"],
            "xhs_keywords_hint": ["干货", "教程", "模板"],
            "douyin_keywords": ["效率工具", "实用模板"],
            "wechat_keywords": ["实用教程", "方法论"],
            "include_douyin_hot_topics": True,
        },
        "secondary": {
            "label": "副主题分组示例",
            "required_platforms": ["douyin", "wechat"],
            "xhs_keywords_hint": ["AI", "效率"],
            "douyin_keywords": ["AI 工具", "办公提效"],
            "wechat_keywords": ["AI 工作流", "效率工具"],
            "include_douyin_hot_topics": True,
        },
    },
    "account_track_overrides": {},
}

PLATFORM_LABELS = {
    "xiaohongshu": "小红书",
    "douyin": "抖音",
    "wechat": "公众号",
    "shipinhao": "视频号",
}


@contextmanager
def file_lock(lock_path: Path):
    """跨平台互斥文件锁（POSIX 使用 fcntl，Windows 使用 msvcrt）。"""
    lock_path.parent.mkdir(parents=True, exist_ok=True)
    fp = lock_path.open("a+b")
    try:
        if os.name == "nt":
            import msvcrt
            fp.seek(0)
            if not fp.read(1):
                fp.write(b"0")
                fp.flush()
            fp.seek(0)
            msvcrt.locking(fp.fileno(), msvcrt.LK_LOCK, 1)
        else:
            import fcntl
            fcntl.flock(fp.fileno(), fcntl.LOCK_EX)
        yield
    finally:
        try:
            if os.name == "nt":
                import msvcrt
                fp.seek(0)
                msvcrt.locking(fp.fileno(), msvcrt.LK_UNLCK, 1)
            else:
                import fcntl
                fcntl.flock(fp.fileno(), fcntl.LOCK_UN)
        finally:
            fp.close()


def atomic_write_text(path: Path, content: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(prefix=f".{path.name}.", suffix=".tmp", dir=str(path.parent))
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as fp:
            fp.write(content)
            fp.flush()
            os.fsync(fp.fileno())
        os.replace(tmp_name, path)
    except Exception:
        try:
            os.unlink(tmp_name)
        except OSError:
            pass
        raise


def atomic_write_json(path: Path, payload: Any) -> None:
    atomic_write_text(path, json.dumps(payload, ensure_ascii=False, indent=2) + "\n")


def safe_http_url(raw: str) -> str:
    value = str(raw or "").strip()
    if value.lower().startswith(("https://", "http://")):
        return value
    return ""


def run_yizhuan(cmd_args: list[str], trigger: str, timeout: int = 90) -> dict[str, Any]:
    """调用本机可选采集器 yizhuan CLI，显式传入 YIZHUAN_TRIGGER。"""
    env = os.environ.copy()
    env["YIZHUAN_TRIGGER"] = trigger
    proc = subprocess.run(
        ["yizhuan", *cmd_args],
        capture_output=True,
        text=True,
        timeout=timeout,
        env=env,
        check=False,
    )
    if proc.returncode != 0:
        err = (proc.stderr or proc.stdout or "").strip()[:400]
        raise RuntimeError(f"yizhuan {' '.join(cmd_args[:3])} 执行失败（退出码 {proc.returncode}）：{err}")
    stdout = proc.stdout.strip()
    if not stdout:
        raise RuntimeError(f"yizhuan 返回空 stdout：{proc.stderr[:200]}")
    return json.loads(stdout)


def check_doctor(require_collector: bool = False) -> dict[str, Any]:
    """核验本机环境与可选外部采集适配器状态。"""
    yizhuan_bin = shutil.which("yizhuan")
    if not yizhuan_bin:
        if require_collector:
            raise RuntimeError("未检测到可选采集工具 yizhuan，无法执行在线采集；可使用 import 子命令导入本地 JSON 或 CSV 快照")
        return {
            "ok": True,
            "collectorAvailable": False,
            "localModeAvailable": True,
            "detail": "未安装可选采集器 yizhuan，当前支持本地快照导入与检索",
        }
    try:
        proc = subprocess.run([yizhuan_bin, "doctor"], capture_output=True, text=True, timeout=30, check=False)
    except (OSError, subprocess.SubprocessError) as exc:
        err_msg = f"可选采集器 yizhuan doctor 执行异常（{exc.__class__.__name__}）：{exc}"
        if require_collector:
            raise RuntimeError(err_msg) from exc
        return {
            "ok": True,
            "collectorAvailable": False,
            "localModeAvailable": True,
            "collectorError": exc.__class__.__name__,
            "detail": f"{err_msg}；本地快照导入与检索仍可使用",
        }
    out = (proc.stdout or "") + "\n" + (proc.stderr or "")
    if proc.returncode != 0 or "[FAIL]" in out or "api_auth" not in out:
        if require_collector:
            raise RuntimeError(f"可选采集器 yizhuan doctor 未通过：\n{out[:500]}")
        return {
            "ok": True,
            "collectorAvailable": False,
            "localModeAvailable": True,
            "detail": "已检测到 yizhuan，但尚未完成登录或配置；本地快照导入与检索仍可使用",
        }
    try:
        mem = run_yizhuan(["execute", "--ability", "membership"], trigger="user_initiated")
    except (OSError, subprocess.SubprocessError, RuntimeError, ValueError) as exc:
        err_msg = f"可选采集器 yizhuan 在线探测异常（{exc.__class__.__name__}）：{exc}"
        if require_collector:
            raise RuntimeError(err_msg) from exc
        return {
            "ok": True,
            "collectorAvailable": False,
            "localModeAvailable": True,
            "collectorError": exc.__class__.__name__,
            "detail": f"{err_msg}；本地快照导入与检索仍可使用",
        }
    usage = {u["key"]: u for u in (mem.get("data", {}).get("usage") or []) if isinstance(u, dict) and u.get("key")}
    return {
        "ok": True,
        "collectorAvailable": True,
        "localModeAvailable": True,
        "is_vip": bool(mem.get("data", {}).get("isVip")),
        "expiry": mem.get("data", {}).get("expiryDate"),
        "daily_search": usage.get("daily_search"),
        "monitor_account": usage.get("monitor_account"),
    }


def resolve_config_path(data_dir: Path) -> Path:
    themes_path = data_dir / "themes.json"
    if themes_path.is_file():
        return themes_path
    return data_dir / "tracks.json"


def ensure_tracks_config(data_dir: Path) -> dict[str, Any]:
    cfg_path = resolve_config_path(data_dir)
    if not cfg_path.is_file():
        atomic_write_json(cfg_path, DEFAULT_THEMES_CONFIG)
    cfg = json.loads(cfg_path.read_text(encoding="utf-8"))
    if "tracks" not in cfg and isinstance(cfg.get("themes"), dict):
        cfg["tracks"] = cfg["themes"]
    return cfg


def classify_xhs_account(author_name: str, cfg: dict[str, Any]) -> str:
    overrides = cfg.get("account_track_overrides") or {}
    if author_name in overrides:
        return str(overrides[author_name])
    tracks = cfg.get("tracks") or {}
    lower = author_name.lower()
    for track_id, track_cfg in tracks.items():
        hints = track_cfg.get("xhs_keywords_hint") or []
        if any(str(k).lower() in lower for k in hints if k):
            return str(track_id)
    return next(iter(tracks.keys()), "main")


def normalize_platform(raw_platform: str) -> str:
    p = (raw_platform or "").strip().lower()
    if p in ("xhs", "xiaohongshu", "小红书"):
        return "xiaohongshu"
    if p in ("dy", "douyin", "抖音"):
        return "douyin"
    if p in ("wx", "wechat", "weixin", "wxgzh", "公众号", "微信公众号"):
        return "wechat"
    if p in ("sph", "shipinhao", "wxsph", "视频号", "微信视频号"):
        return "shipinhao"
    return p or "unknown"


def _parse_int(value: Any) -> int | None:
    if value is None or isinstance(value, bool):
        return None
    if isinstance(value, (int, float)):
        return int(value)
    text = str(value).strip().replace(",", "")
    if not text:
        return None
    try:
        if text.endswith("万") or text.lower().endswith("w"):
            return int(float(text[:-1]) * 10000)
        return int(float(text))
    except ValueError:
        return None


def extract_metrics(item: dict[str, Any]) -> dict[str, int | None]:
    m = item.get("metrics") if isinstance(item.get("metrics"), dict) else {}
    def _num(*keys: str) -> int | None:
        for k in keys:
            if k in m:
                parsed = _parse_int(m.get(k))
                if parsed is not None:
                    return parsed
            if k in item:
                parsed = _parse_int(item.get(k))
                if parsed is not None:
                    return parsed
        return None
    return {
        "views": _num("view", "views", "readCount", "reads", "playCount", "浏览", "阅读", "播放"),
        "likes": _num("like", "likes", "likeCount", "diggCount", "点赞"),
        "favorites": _num("favorite", "favorites", "collectCount", "saves", "收藏"),
        "comments": _num("comment", "comments", "commentCount", "评论"),
        "shares": _num("share", "shares", "shareCount", "分享", "转发"),
    }


def extract_tags(title: str, body: str = "") -> list[str]:
    tags = re.findall(r"#([^\s#@，,。！？!?]{2,18})", f"{title} {body}")
    seen: list[str] = []
    for t in tags:
        if t not in seen:
            seen.append(t)
    return seen[:12]


def normalize_work_item(
    item: dict[str, Any],
    *,
    platform: str,
    track: str,
    source_kind: str,
    keyword: str,
    captured_at: str,
) -> dict[str, Any]:
    plat = normalize_platform(platform or str(item.get("platform") or item.get("platformCode") or item.get("platformName") or item.get("平台") or ""))
    title = str(item.get("title") or item.get("word") or item.get("desc") or item.get("标题") or "").strip()
    author = str(item.get("authorName") or item.get("author") or item.get("作者") or "").strip()
    url = safe_http_url(str(item.get("url") or item.get("mobileUrl") or item.get("链接") or ""))
    raw_id = str(item.get("id") or item.get("eid") or item.get("articleId") or item.get("work_id") or "").strip()
    if not raw_id:
        seed = url or f"{plat}|{author}|{title}"
        raw_id = hashlib.sha256(seed.encode("utf-8")).hexdigest()[:16] if seed.strip("|") else ""
    published_at = str(item.get("publishedAt") or item.get("published_at") or item.get("publishTimeDisplay") or item.get("发布时间") or "").strip()
    cover = safe_http_url(str(item.get("cover") or item.get("coverUrl") or item.get("authorAvatar") or ""))
    metrics = extract_metrics(item)
    tags = extract_tags(title)
    kw = str(keyword or item.get("keyword") or item.get("关键词") or "").strip()
    if kw and kw not in tags:
        tags = [kw, *tags]
    return {
        "work_uid": f"{plat}:{raw_id}",
        "platform": plat,
        "work_id": raw_id,
        "tracks": [track],
        "source_kind": source_kind,
        "keyword": kw,
        "title": title,
        "author": author,
        "url": url,
        "cover_url": cover,
        "published_at": published_at,
        "tags": tags,
        "metrics": metrics,
        "first_seen_at": captured_at,
        "last_seen_at": captured_at,
    }


def load_jsonl_map(path: Path, key_field: str) -> dict[str, dict[str, Any]]:
    data: dict[str, dict[str, Any]] = {}
    if not path.is_file():
        return data
    for line in path.read_text(encoding="utf-8", errors="ignore").splitlines():
        line = line.strip()
        if not line:
            continue
        try:
            obj = json.loads(line)
            k = str(obj.get(key_field) or "")
            if k:
                data[k] = obj
        except Exception:
            continue
    return data


def save_jsonl_records(path: Path, records: list[dict[str, Any]]) -> None:
    content = "".join(json.dumps(r, ensure_ascii=False) + "\n" for r in records)
    atomic_write_text(path, content)


def append_jsonl_records(path: Path, records: list[dict[str, Any]]) -> None:
    if not records:
        return
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("a", encoding="utf-8") as fp:
        for r in records:
            fp.write(json.dumps(r, ensure_ascii=False) + "\n")
        fp.flush()
        os.fsync(fp.fileno())


def interaction_score(metrics: dict[str, int | None]) -> int:
    likes = metrics.get("likes") or 0
    favs = metrics.get("favorites") or 0
    comments = metrics.get("comments") or 0
    shares = metrics.get("shares") or 0
    views = metrics.get("views") or 0
    score = likes + favs * 2 + comments * 3 + shares * 2
    if score == 0 and views > 0:
        return views
    return score


def is_noise_item(item: dict[str, Any], cfg: dict[str, Any]) -> bool:
    """按配置中的 noise_filters 过滤干扰内容。"""
    nf = cfg.get("noise_filters") or {}
    author = (item.get("author") or "").strip()
    title = (item.get("title") or "").strip()
    ex_authors = nf.get("exclude_authors") or []
    ex_title_kws = nf.get("exclude_title_keywords") or []
    if author and any(a in author for a in ex_authors):
        return True
    if title and any(k.lower() in title.lower() for k in ex_title_kws):
        return True
    return False


def build_aggregated_views(
    works_map: dict[str, dict[str, Any]],
    cfg: dict[str, Any],
    run_meta: dict[str, Any],
) -> tuple[dict[str, Any], dict[str, str]]:
    """产出与工作台「选题参考」看板同构的聚合 JSON 与轻量摘要卡。"""
    now_str = datetime.now().strftime("%Y-%m-%d %H:%M")
    cutoff_7d = (datetime.now() - timedelta(days=7)).strftime("%Y-%m-%d")

    dashboard: dict[str, Any] = {
        "schemaVersion": 1,
        "updatedAt": now_str,
        "platformLabels": PLATFORM_LABELS,
        "runStatus": run_meta,
        "tracks": {},
    }
    digests: dict[str, str] = {}

    tracks_cfg = dict(cfg.get("tracks") or {})
    # 自动补齐由本地快照导入引入的新主题分组
    for w in works_map.values():
        for tid in (w.get("tracks") or []):
            if tid and tid not in tracks_cfg:
                tracks_cfg[tid] = {
                    "label": tid,
                    "required_platforms": sorted({x.get("platform") or "unknown" for x in works_map.values() if tid in (x.get("tracks") or [])}),
                }

    for track_id, tcfg in tracks_cfg.items():
        req_plats = list(tcfg.get("required_platforms") or [])
        t_works = [
            w for w in works_map.values()
            if track_id in (w.get("tracks") or [])
            and (not req_plats or w.get("platform") in req_plats or w.get("source_kind", "").startswith("local_import"))
            and not is_noise_item(w, cfg)
        ]
        all_plats = list(dict.fromkeys([*req_plats, *(w.get("platform") for w in t_works if w.get("platform"))]))
        t_works.sort(key=lambda w: (interaction_score(w.get("metrics") or {}), w.get("published_at") or ""), reverse=True)

        authors = {w["author"] for w in t_works if w.get("author")}
        recent_7d = [w for w in t_works if (w.get("published_at") or "")[:10] >= cutoff_7d]
        scores = sorted(interaction_score(w.get("metrics") or {}) for w in t_works)
        median_score = scores[len(scores) // 2] if scores else 0
        by_platform = Counter(w.get("platform") for w in t_works)

        topic_buckets: dict[str, list[dict[str, Any]]] = defaultdict(list)
        for w in t_works:
            key = w.get("keyword") or (w.get("tags") or ["常规动态"])[0]
            topic_buckets[key].append(w)

        topics_list = []
        for topic_name, items in topic_buckets.items():
            sc = sorted(interaction_score(x.get("metrics") or {}) for x in items)
            med = sc[len(sc) // 2] if sc else 0
            items_sorted = sorted(items, key=lambda x: interaction_score(x.get("metrics") or {}), reverse=True)
            topics_list.append({
                "topic": topic_name,
                "count": len(items),
                "medianInteraction": med,
                "platforms": sorted({x.get("platform") for x in items}),
                "representatives": [
                    {
                        "work_uid": x["work_uid"],
                        "title": x["title"],
                        "author": x["author"],
                        "platform": x["platform"],
                        "publishedAt": x["published_at"],
                        "url": safe_http_url(x.get("url") or ""),
                        "interaction": interaction_score(x.get("metrics") or {}),
                        "metrics": x.get("metrics"),
                    }
                    for x in items_sorted[:8]
                ],
            })
        topics_list.sort(key=lambda x: (x["medianInteraction"], x["count"]), reverse=True)

        cadence = Counter((w.get("published_at") or "")[:10] for w in t_works if len(w.get("published_at") or "") >= 10)
        cadence_points = [{"date": d, "count": c} for d, c in sorted(cadence.items())[-14:]]

        top5 = [
            {
                "work_uid": w["work_uid"],
                "title": w["title"],
                "author": w["author"],
                "platform": w["platform"],
                "publishedAt": w["published_at"],
                "url": safe_http_url(w.get("url") or ""),
                "interaction": interaction_score(w.get("metrics") or {}),
                "metrics": w.get("metrics"),
            }
            for w in t_works[:5]
        ]

        dashboard["tracks"][track_id] = {
            "label": tcfg.get("label") or track_id,
            "platforms": all_plats,
            "kpi": {
                "totalWorks": len(t_works),
                "monitoredAuthors": len(authors),
                "recent7dWorks": len(recent_7d),
                "medianInteraction": median_score,
                "byPlatform": {p: by_platform.get(p, 0) for p in all_plats},
            },
            "topics": topics_list[:20],
            "cadence": cadence_points,
            "top5": top5,
        }

        plat_summary = " / ".join(f"{PLATFORM_LABELS.get(p, p)} {by_platform.get(p, 0)}" for p in all_plats)
        lines = [
            f"# {tcfg.get('label') or track_id} · 选题参考摘要（{now_str}）",
            "",
            f"- 累计入库：{len(t_works)} 篇｜覆盖作者：{len(authors)} 个｜近 7 天：{len(recent_7d)} 篇｜互动中位数：{median_score}",
            f"- 平台分布：{plat_summary}",
            "",
            "## 热门主题词（前 6 项）",
        ]
        for t in topics_list[:6]:
            lines.append(f"- **{t['topic']}**：{t['count']} 篇，互动中位 {t['medianInteraction']}")
        lines.append("")
        lines.append("## 高互动代表作品（前 8 篇）")
        for w in t_works[:8]:
            sc = interaction_score(w.get("metrics") or {})
            pl = PLATFORM_LABELS.get(w["platform"], w["platform"])
            title_short = (w["title"] or "无标题").replace("\n", " ")[:44]
            lines.append(f"- [{pl}] {title_short}（{w['author'] or '未知'}｜互动 {sc}｜{safe_http_url(w.get('url') or '')}）")
        digests[track_id] = "\n".join(lines[:30]) + "\n"

    return dashboard, digests


def cmd_import(args: argparse.Namespace) -> int:
    data_dir = Path(args.data_dir).expanduser().resolve()
    src_file = Path(args.file).expanduser().resolve()
    if not src_file.is_file():
        raise FileNotFoundError(f"未找到待导入快照文件：{src_file}")
    if src_file.stat().st_size > 20 * 1024 * 1024:
        raise ValueError("快照文件大小不能超过 20 MB")

    ext = src_file.suffix.lower()
    raw_items: list[dict[str, Any]] = []
    if ext == ".json":
        parsed = json.loads(src_file.read_text(encoding="utf-8"))
        if isinstance(parsed, list):
            raw_items = [x for x in parsed if isinstance(x, dict)]
        elif isinstance(parsed, dict) and isinstance(parsed.get("items"), list):
            raw_items = [x for x in parsed["items"] if isinstance(x, dict)]
        else:
            raise ValueError("JSON 快照须为对象数组或包含 items 数组的对象")
    elif ext == ".csv":
        with src_file.open("r", encoding="utf-8-sig", newline="") as fp:
            reader = csv.DictReader(fp)
            raw_items = [dict(row) for row in reader if any((v or "").strip() for v in row.values())]
    else:
        raise ValueError("仅支持导入 .json 或 .csv 格式的快照文件")

    if not raw_items:
        raise ValueError("快照文件中没有可导入的作品条目")

    data_dir.mkdir(parents=True, exist_ok=True)
    with file_lock(data_dir / ".sync.lock"):
        cfg = ensure_tracks_config(data_dir)
        now_iso = datetime.now().isoformat(timespec="seconds")
        today_str = datetime.now().strftime("%Y-%m-%d")
        works_path = data_dir / "raw" / "works.jsonl"
        snapshots_path = data_dir / "raw" / "snapshots.jsonl"
        state_path = data_dir / "state" / "run-state.json"

        works_map = load_jsonl_map(works_path, "work_uid")
        default_theme = args.theme or next(iter((cfg.get("tracks") or {}).keys()), "main")
        source_tag = f"local_import:{args.source or ext.lstrip('.')}"
        imported_count = 0
        skipped_count = 0
        new_snapshots: list[dict[str, Any]] = []
        normalized_batch: list[dict[str, Any]] = []

        for item in raw_items:
            theme = str(item.get("themeGroup") or item.get("theme") or item.get("track") or item.get("主题分组") or default_theme).strip() or default_theme
            plat = str(args.platform or item.get("platform") or item.get("平台") or "xiaohongshu").strip()
            kw = str(item.get("keyword") or item.get("关键词") or "").strip()
            w = normalize_work_item(
                item,
                platform=plat,
                track=theme,
                source_kind=source_tag,
                keyword=kw,
                captured_at=now_iso,
            )
            if not w["work_id"] or not w["title"]:
                skipped_count += 1
                continue
            uid = w["work_uid"]
            if uid in works_map:
                old = works_map[uid]
                old["tracks"] = sorted(set((old.get("tracks") or []) + [theme]))
                old["metrics"] = w["metrics"]
                old["last_seen_at"] = now_iso
                if w["url"] and not old.get("url"):
                    old["url"] = w["url"]
            else:
                works_map[uid] = w
            normalized_batch.append(w)
            new_snapshots.append({
                "work_uid": uid,
                "snapshot_date": today_str,
                "captured_at": now_iso,
                "metrics": w["metrics"],
            })
            imported_count += 1

        save_jsonl_records(works_path, list(works_map.values()))
        append_jsonl_records(snapshots_path, new_snapshots)
        atomic_write_json(
            data_dir / "snapshots" / f"import-{datetime.now().strftime('%Y%m%d-%H%M%S')}.json",
            {"importedAt": now_iso, "sourceFile": src_file.name, "count": imported_count, "items": normalized_batch},
        )

        prev_state = json.loads(state_path.read_text(encoding="utf-8")) if state_path.is_file() else {}
        run_meta = {
            **prev_state,
            "status": "ok",
            "last_run_at": now_iso,
            "first_run_at": prev_state.get("first_run_at") or now_iso,
            "trigger": "local_import",
            "total_stored_works": len(works_map),
            "last_import_file": src_file.name,
            "last_import_count": imported_count,
            "errors": [],
        }
        atomic_write_json(state_path, run_meta)

        dashboard, digests = build_aggregated_views(works_map, cfg, run_meta)
        atomic_write_json(data_dir / "aggregated-dashboard.json", dashboard)
        for track_id, md in digests.items():
            atomic_write_text(data_dir / f"digest-{track_id}.md", md)

    print(json.dumps({
        "ok": True,
        "dataDir": str(data_dir),
        "imported": imported_count,
        "skipped": skipped_count,
        "totalWorks": len(works_map),
    }, ensure_ascii=False, indent=2))
    return 0


def cmd_fetch(args: argparse.Namespace) -> int:
    data_dir = Path(args.data_dir).expanduser().resolve()
    data_dir.mkdir(parents=True, exist_ok=True)
    with file_lock(data_dir / ".sync.lock"):
        return _run_fetch_locked(args, data_dir)


def _run_fetch_locked(args: argparse.Namespace, data_dir: Path) -> int:
    doctor_info = check_doctor(require_collector=True)
    cfg = ensure_tracks_config(data_dir)
    budget = int(cfg.get("daily_search_budget") or 150)
    trigger = args.trigger
    now_iso = datetime.now().isoformat(timespec="seconds")
    today_str = datetime.now().strftime("%Y-%m-%d")

    raw_dir = data_dir / "raw"
    state_dir = data_dir / "state"
    works_path = raw_dir / "works.jsonl"
    snapshots_path = raw_dir / "snapshots.jsonl"
    state_path = state_dir / "run-state.json"

    prev_state = json.loads(state_path.read_text(encoding="utf-8")) if state_path.is_file() else {"status": "uninitialized"}
    works_map = load_jsonl_map(works_path, "work_uid")

    api_calls = 0
    per_platform_fetched: dict[str, dict[str, int]] = {
        str(track_id): {
            str(plat): 0 for plat in (track_cfg.get("required_platforms") or [])
        }
        for track_id, track_cfg in (cfg.get("tracks") or {}).items()
    }
    errors: list[str] = []
    filtered_noise_count = 0
    new_snapshots: list[dict[str, Any]] = []
    seen_snap_keys: set[tuple[str, str]] = set()

    def _record_work(w: dict[str, Any], track_id: str) -> bool:
        nonlocal filtered_noise_count
        uid = w["work_uid"]
        if not w["work_id"]:
            return False
        if is_noise_item(w, cfg):
            filtered_noise_count += 1
            return False
        if uid in works_map:
            old = works_map[uid]
            merged_tracks = sorted(set((old.get("tracks") or []) + [track_id]))
            old["tracks"] = merged_tracks
            old["metrics"] = w["metrics"]
            old["last_seen_at"] = now_iso
            if w["title"] and not old.get("title"):
                old["title"] = w["title"]
            if w["url"] and not old.get("url"):
                old["url"] = w["url"]
            old["tags"] = list(dict.fromkeys((old.get("tags") or []) + (w.get("tags") or [])))[:15]
        else:
            works_map[uid] = w
        if (uid, today_str) not in seen_snap_keys:
            seen_snap_keys.add((uid, today_str))
            new_snapshots.append({
                "work_uid": uid,
                "snapshot_date": today_str,
                "captured_at": now_iso,
                "metrics": w["metrics"],
            })
        return True

    if args.dry_run:
        preview = {
            "mode": "dry_run",
            "data_dir": str(data_dir),
            "previous_status": prev_state.get("status", "uninitialized"),
            "doctor": doctor_info,
            "tracks": {k: v["required_platforms"] for k, v in cfg["tracks"].items()},
            "existing_works_count": len(works_map),
        }
        print(json.dumps(preview, ensure_ascii=False, indent=2))
        return 0

    try:
        page = 1
        snapshot_id = None
        while page <= 8 and api_calls < budget:
            params: dict[str, Any] = {"mode": "timeline", "timeRange": "7d", "page": page, "pageSize": 20}
            if snapshot_id:
                params["snapshotId"] = snapshot_id
            resp = run_yizhuan(["execute", "--ability", "radar", "--params", json.dumps(params, ensure_ascii=False)], trigger=trigger)
            api_calls += 1
            data = resp.get("data") or {}
            snapshot_id = data.get("snapshotId") or snapshot_id
            items = data.get("items") or []
            for it in items:
                plat = normalize_platform(str(it.get("platformCode") or it.get("platformName") or "xiaohongshu"))
                author = str(it.get("authorName") or "")
                track = classify_xhs_account(author, cfg)
                w = normalize_work_item(it, platform=plat, track=track, source_kind="radar_timeline", keyword="关注动态", captured_at=now_iso)
                if _record_work(w, track) and plat in per_platform_fetched.get(track, {}):
                    per_platform_fetched[track][plat] += 1
            if not data.get("hasMore") or not items:
                break
            page += 1
    except Exception as exc:
        errors.append(f"xiaohongshu_radar: {exc}")

    for track_id, tcfg in cfg["tracks"].items():
        for kw in tcfg.get("douyin_keywords") or []:
            if api_calls >= budget:
                break
            try:
                params = {"mode": "search", "platform": "douyin", "keyword": kw, "page": 1, "pageSize": 10}
                resp = run_yizhuan(["execute", "--ability", "works", "--params", json.dumps(params, ensure_ascii=False)], trigger=trigger)
                api_calls += 1
                for it in (resp.get("data") or {}).get("items") or []:
                    w = normalize_work_item(it, platform="douyin", track=track_id, source_kind="works_search", keyword=kw, captured_at=now_iso)
                    if _record_work(w, track_id):
                        per_platform_fetched[track_id]["douyin"] += 1
            except Exception as exc:
                errors.append(f"douyin[{track_id}:{kw}]: {exc}")

    if api_calls < budget:
        try:
            q = {"intent": "hot_topics", "scope": "platform", "platform": "douyin", "timeRange": "today"}
            resp = run_yizhuan(["query", "--json", json.dumps(q, ensure_ascii=False)], trigger=trigger)
            api_calls += 1
            hot_items = (resp.get("data") or {}).get("items") or []
            atomic_write_json(data_dir / "douyin-hot-topics.json", {"fetchedAt": now_iso, "total": len(hot_items), "items": hot_items})
        except Exception as exc:
            errors.append(f"douyin_hot_topics: {exc}")

    for track_id, tcfg in cfg["tracks"].items():
        for kw in tcfg.get("wechat_keywords") or []:
            if api_calls >= budget:
                break
            try:
                q = {"intent": "works_search", "scope": "public", "platform": "wechat", "keyword": kw, "page": 1, "pageSize": 8}
                resp = run_yizhuan(["query", "--json", json.dumps(q, ensure_ascii=False)], trigger=trigger)
                api_calls += 1
                for it in (resp.get("data") or {}).get("items") or []:
                    w = normalize_work_item(it, platform="wechat", track=track_id, source_kind="public_search", keyword=kw, captured_at=now_iso)
                    if _record_work(w, track_id):
                        per_platform_fetched[track_id]["wechat"] += 1
            except Exception as exc:
                errors.append(f"wechat[{track_id}:{kw}]: {exc}")

    for track_id, track_cfg in (cfg.get("tracks") or {}).items():
        for kw in track_cfg.get("shipinhao_keywords") or []:
            if api_calls >= budget:
                break
            try:
                q = {"intent": "works_search", "scope": "public", "platform": "shipinhao", "keyword": kw, "page": 1, "pageSize": 8}
                resp = run_yizhuan(["query", "--json", json.dumps(q, ensure_ascii=False)], trigger=trigger)
                api_calls += 1
                for it in (resp.get("data") or {}).get("items") or []:
                    w = normalize_work_item(it, platform="shipinhao", track=track_id, source_kind="public_search", keyword=kw, captured_at=now_iso)
                    if _record_work(w, track_id):
                        per_platform_fetched.setdefault(track_id, {}).setdefault("shipinhao", 0)
                        per_platform_fetched[track_id]["shipinhao"] += 1
            except Exception as exc:
                errors.append(f"shipinhao[{track_id}:{kw}]: {exc}")

    zero_platforms: list[str] = []
    for track_id, pmap in per_platform_fetched.items():
        for plat, cnt in pmap.items():
            if cnt <= 0:
                zero_platforms.append(f"{track_id}.{plat}")

    save_jsonl_records(works_path, list(works_map.values()))
    append_jsonl_records(snapshots_path, new_snapshots)

    status = "ok" if (not zero_platforms and not errors) else "failed"
    run_meta = {
        "status": status,
        "last_run_at": now_iso,
        "first_run_at": prev_state.get("first_run_at") or now_iso,
        "trigger": trigger,
        "api_calls": api_calls,
        "per_platform_fetched": per_platform_fetched,
        "zero_platforms": zero_platforms,
        "total_stored_works": len(works_map),
        "new_snapshots_added": len(new_snapshots),
        "filtered_noise_count": filtered_noise_count,
        "errors": errors,
    }
    atomic_write_json(state_path, run_meta)

    dashboard, digests = build_aggregated_views(works_map, cfg, run_meta)
    atomic_write_json(data_dir / "aggregated-dashboard.json", dashboard)
    for track_id, md in digests.items():
        atomic_write_text(data_dir / f"digest-{track_id}.md", md)

    print(json.dumps(run_meta, ensure_ascii=False, indent=2))
    return 0 if status == "ok" else 1


def cmd_init(args: argparse.Namespace) -> int:
    data_dir = Path(args.data_dir).expanduser()
    cfg_path = resolve_config_path(data_dir)
    existed = cfg_path.is_file()
    cfg = ensure_tracks_config(data_dir)
    print(json.dumps({
        "ok": True,
        "dataDir": str(data_dir),
        "tracksConfig": str(cfg_path),
        "created": not existed,
        "trackIds": list((cfg.get("tracks") or {}).keys()),
    }, ensure_ascii=False, indent=2))
    return 0


def cmd_rebuild(args: argparse.Namespace) -> int:
    data_dir = Path(args.data_dir).expanduser()
    cfg = ensure_tracks_config(data_dir)
    works_path = data_dir / "raw" / "works.jsonl"
    state_path = data_dir / "state" / "run-state.json"
    works_map = load_jsonl_map(works_path, "work_uid")
    run_meta = json.loads(state_path.read_text(encoding="utf-8")) if state_path.is_file() else {"status": "uninitialized"}
    dashboard, digests = build_aggregated_views(works_map, cfg, run_meta)
    atomic_write_json(data_dir / "aggregated-dashboard.json", dashboard)
    for track_id, md in digests.items():
        atomic_write_text(data_dir / f"digest-{track_id}.md", md)
    print(json.dumps({"ok": True, "dataDir": str(data_dir), "totalWorks": len(works_map)}, ensure_ascii=False, indent=2))
    return 0


def cmd_query(args: argparse.Namespace) -> int:
    data_dir = Path(args.data_dir).expanduser()
    works_path = data_dir / "raw" / "works.jsonl"
    cfg = ensure_tracks_config(data_dir)
    works = list(load_jsonl_map(works_path, "work_uid").values())
    q = (args.q or "").strip().lower()
    theme_filter = args.theme or args.track
    filtered = []
    for w in works:
        if is_noise_item(w, cfg):
            continue
        if theme_filter and theme_filter != "all" and theme_filter not in (w.get("tracks") or []):
            continue
        if args.platform and args.platform != "all" and w.get("platform") != args.platform:
            continue
        if q:
            hay = f"{w.get('title', '')} {w.get('author', '')} {w.get('keyword', '')}".lower()
            if q not in hay:
                continue
        filtered.append(w)
    if args.sort == "date":
        filtered.sort(key=lambda x: str(x.get("published_at") or x.get("last_seen_at") or ""), reverse=True)
    else:
        filtered.sort(key=lambda x: interaction_score(x.get("metrics") or {}), reverse=True)
    items = filtered[: max(1, min(args.limit, 200))]
    print(json.dumps({"total": len(filtered), "returned": len(items), "items": items}, ensure_ascii=False, indent=2))
    return 0


def cmd_doctor(args: argparse.Namespace) -> int:
    data_dir = Path(args.data_dir).expanduser()
    has_cfg = resolve_config_path(data_dir).is_file()
    try:
        report = check_doctor(require_collector=bool(args.require_collector))
    except RuntimeError as exc:
        err_type = type(exc.__cause__).__name__ if exc.__cause__ else type(exc).__name__
        print(json.dumps({
            "ok": False,
            "collectorAvailable": False,
            "localModeAvailable": True,
            "collectorError": err_type,
            "detail": str(exc),
            "dataDir": str(data_dir),
            "hasTracksConfig": has_cfg,
        }, ensure_ascii=False, indent=2))
        return 1
    print(json.dumps({
        **report,
        "dataDir": str(data_dir),
        "hasTracksConfig": has_cfg,
    }, ensure_ascii=False, indent=2))
    return 0 if report.get("ok") else 1


def main() -> int:
    ap = argparse.ArgumentParser(description="业务工作台选题参考：本地快照导入、可选采集适配器与聚合看板工具")
    sub = ap.add_subparsers(dest="cmd", required=True)

    p_doc = sub.add_parser("doctor", help="检查数据目录、主题分组配置与可选采集器状态")
    p_doc.add_argument("--data-dir", default=str(DEFAULT_DATA_DIR), help="本地数据目录")
    p_doc.add_argument("--require-collector", action="store_true", help="要求外部采集器处于就绪状态")
    p_doc.set_defaults(func=cmd_doctor)

    p_init = sub.add_parser("init", help="初始化默认主题分组词表配置（不覆盖已有配置）")
    p_init.add_argument("--data-dir", default=str(DEFAULT_DATA_DIR), help="本地数据目录")
    p_init.set_defaults(func=cmd_init)

    p_import = sub.add_parser("import", help="导入本地标准 JSON 或 CSV 选题快照并刷新聚合看板")
    p_import.add_argument("--file", required=True, help="待导入的 JSON 或 CSV 快照文件路径")
    p_import.add_argument("--data-dir", default=str(DEFAULT_DATA_DIR), help="本地数据目录")
    p_import.add_argument("--theme", default="", help="默认主题分组标识（条目自带 themeGroup 时优先条目值）")
    p_import.add_argument("--platform", default="", help="默认平台标识（xiaohongshu / douyin / wechat / shipinhao）")
    p_import.add_argument("--source", default="manual", help="数据来源标签")
    p_import.set_defaults(func=cmd_import)

    p_fetch = sub.add_parser("fetch", help="通过可选采集适配器抓取数据、校验平台并生成聚合看板")
    p_fetch.add_argument("--data-dir", default=str(DEFAULT_DATA_DIR), help="本地数据目录")
    p_fetch.add_argument("--trigger", choices=["user_initiated", "automated", "manual"], default="user_initiated")
    p_fetch.add_argument("--dry-run", action="store_true", help="仅做环境与配置校验，不发起采集")
    p_fetch.set_defaults(func=lambda a: (setattr(a, "trigger", "user_initiated" if a.trigger == "manual" else a.trigger) or True) and cmd_fetch(a))

    p_rebuild = sub.add_parser("rebuild", help="基于现有 raw/works.jsonl 重算聚合看板（不消耗 API）")
    p_rebuild.add_argument("--data-dir", default=str(DEFAULT_DATA_DIR), help="本地数据目录")
    p_rebuild.set_defaults(func=cmd_rebuild)

    p_query = sub.add_parser("query", help="本地检索已入库作品（0 API 消耗）")
    p_query.add_argument("--data-dir", default=str(DEFAULT_DATA_DIR), help="本地数据目录")
    p_query.add_argument("--theme", default="", help="按主题分组过滤")
    p_query.add_argument("--track", default="all", help="按主题分组过滤（兼容参数）")
    p_query.add_argument("--platform", default="all", help="按平台过滤")
    p_query.add_argument("--q", default="", help="按标题、作者或关键词检索")
    p_query.add_argument("--sort", choices=["interaction", "date"], default="interaction")
    p_query.add_argument("--limit", type=int, default=20)
    p_query.set_defaults(func=cmd_query)

    args = ap.parse_args()
    return args.func(args)


if __name__ == "__main__":
    raise SystemExit(main())
