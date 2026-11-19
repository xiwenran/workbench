#!/usr/bin/env python3
"""小米手机上的抖音图文草稿：先校验传图，再按界面状态操作。"""

from __future__ import annotations

import argparse
import hashlib
import json
import re
import subprocess
import sys
import tempfile
import time
import uuid
import unicodedata
import os
import fcntl
import xml.etree.ElementTree as ET
from contextlib import contextmanager
from functools import wraps

from douyin_native_control import NativeControl
from douyin_ui_reader import UiReader
from datetime import datetime
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
STATE_ROOT = ROOT / ".tmp" / "douyin-drafts"
OCR_SOURCE = Path(__file__).with_name("douyin_draft_ocr.swift")
OCR_BINARY = ROOT / ".tmp" / "douyin-draft-ocr"
DOUYIN_PACKAGE = "com.ss.android.ugc.aweme"
SIZE = (1200, 2670)  # Xiaomi 15 实测。其他分辨率先停下适配。
ADB_PORT = 5038  # 独立服务，避免重启其他任务的 5037 服务。


class Halt(RuntimeError):
    pass


class UiBusy(Halt):
    pass


class UiUnavailable(Halt):
    pass


def command(args: list[str], *, data: bytes | None = None) -> str:
    result = subprocess.run(args, input=data, capture_output=True, timeout=30)
    if result.returncode:
        raise Halt(f"命令失败：{' '.join(args[:4])}；{result.stderr.decode(errors='replace').strip()}")
    return result.stdout.decode(errors="replace").strip()


def adb(serial: str, *args: str) -> str:
    return command(["adb", "-P", str(ADB_PORT), "-s", serial, *args])


def ensure_device(serial: str, *, usb: bool = False) -> None:
    rows = command(["adb", "-P", str(ADB_PORT), "devices", "-l"]).splitlines()
    matches = [parts for row in rows if (parts := row.split())[:2] == [serial, "device"]
               and (not usb or any(field.startswith("usb:") and len(field) > 4 for field in parts[2:]))]
    if len(matches) != 1:
        raise Halt(f"手机 {serial} 未以 USB 调试状态连接")
    measured = adb(serial, "shell", "wm", "size").splitlines()
    physical = [line.split(":", 1)[1].strip() for line in measured if line.startswith("Physical size:")]
    override = [line.split(":", 1)[1].strip() for line in measured if line.startswith("Override size:")]
    if len(physical) != 1 or len(override) > 1 or (override or physical)[0] != f"{SIZE[0]}x{SIZE[1]}":
        raise Halt(f"当前脚本只验证了有效尺寸为 {SIZE[0]}×{SIZE[1]} 的屏幕")


def parse_ui(raw: bytes) -> list[dict]:
    lines, seen = [], set()
    for node in ET.fromstring(raw).iter("node"):
        text = node.get("text") or node.get("content-desc") or node.get("hint")
        bounds = re.fullmatch(r"\[(\d+),(\d+)\]\[(\d+),(\d+)\]", node.get("bounds", ""))
        if not text or not bounds:
            continue
        x1, y1, x2, y2 = map(int, bounds.groups())
        key = (text, x1, y1, x2, y2)
        if x1 >= x2 or y1 >= y2 or key in seen:
            continue
        seen.add(key)
        lines.append(dict(text=text, x=(x1+x2)//2, y=(y1+y2)//2,
                          bounds=[x1,y1,x2,y2], resource_id=node.get("resource-id", ""),
                          editable=node.get("class", "").endswith("EditText"),
                          clickable=node.get("clickable") == "true"))
    return lines


def checkpoint(state: dict, path: Path, status: str, **evidence) -> None:
    state["status"] = status
    state.setdefault("history", []).append(dict(status=status, time=datetime.now().isoformat(), **evidence))
    save(state, path)


@contextmanager
def timed_step(state: dict, path: Path, phase: str):
    started = time.monotonic()
    entry = dict(phase=phase, started_at=datetime.now().isoformat(), completed=False)
    try:
        yield
        entry["completed"] = True
    finally:
        entry["seconds"] = round(time.monotonic()-started, 3)
        state.setdefault("timing", {}).setdefault("steps", []).append(entry)
        if path.exists():
            current = json.loads(path.read_text())
            current["timing"] = state["timing"]
            save(current, path)


def measured(phase: str, state_index: int, path_index: int):
    def decorate(function):
        @wraps(function)
        def wrapped(*args, **kwargs):
            with timed_step(args[state_index], args[path_index], phase):
                return function(*args, **kwargs)
        return wrapped
    return decorate


def image_files(source: Path) -> list[Path]:
    if not source.is_dir():
        raise Halt(f"素材文件夹不存在：{source}")
    files = [p for p in source.iterdir() if re.fullmatch(r"\d+\.(png|jpg|jpeg)", p.name, re.I)]
    files.sort(key=lambda p: int(p.stem))
    if not files or [int(p.stem) for p in files] != list(range(len(files))):
        raise Halt("图片必须从 0 起连续编号，不能缺页或重复编号")
    if len(files) > 18:
        raise Halt("当前小米选图页只实测到 18 张；更多图片需先适配翻页选择")
    for p in files:
        if p.stat().st_size == 0:
            raise Halt(f"空图片：{p}")
    return files


def fit_title(value: str) -> str:
    chars=list(value)
    for index in range(len(chars)-1,-1,-1):
        if len(chars)<=20:
            break
        if chars[index] in "，。！？、,.!?":
            del chars[index]
    if len(chars)>20:
        raise Halt("手机标题栏最多20字，仅去标点仍放不下，请提供短标题；未开始传图")
    return "".join(chars)


def sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def save(state: dict, path: Path) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(".json.tmp")
    tmp.write_text(json.dumps(state, ensure_ascii=False, indent=2) + "\n")
    tmp.replace(path)


def media_rows(serial: str, album: str) -> list[tuple[str, int]]:
    # album 由程序生成，只含 ASCII 字母、数字和下划线。
    query = (
        "content query --uri content://media/external/images/media "
        "--projection _display_name:datetaken "
        f'--where "bucket_display_name=\'{album}\'"'
    )
    output = adb(serial, "shell", query)
    rows: list[tuple[str, int]] = []
    for line in output.splitlines():
        match = re.search(r"_display_name=(\S+), datetaken=(\d+)", line)
        if match:
            rows.append((match.group(1), int(match.group(2))))
    return rows


def prepare(args: argparse.Namespace, *, before_transfer=None, transfer=True) -> Path:
    for name in ("source","serial","account","title","music","cover_text"):
        value = getattr(args,name,None)
        if not isinstance(value,str) or not value.strip():
            raise Halt(f"{name} 必须是非空文本")
    if not isinstance(args.tag,list) or any(not isinstance(t,str) for t in args.tag):
        raise Halt("话题必须是文本列表")
    requested_title=args.title
    args.title=fit_title(requested_title)
    source = Path(args.source).expanduser().resolve()
    files = image_files(source)
    run_id = args.run_id or uuid.uuid4().hex[:8]
    if not re.fullmatch(r"[a-z0-9]{8}", run_id):
        raise Halt("run-id 必须是 8 位小写字母或数字")
    state_path = STATE_ROOT / f"{run_id}.json"
    if state_path.exists():
        raise Halt(f"任务已存在，先读取状态，避免重复传图或重复建草稿：{state_path}")
    album = f"ND_{run_id}"
    images = [
        {"name": f"{index:03d}{p.suffix.lower()}", "source": str(p), "sha256": sha256(p)}
        for index, p in enumerate(files)
    ]
    state = {
        "run_id": run_id,
        "serial": args.serial,
        "source": str(source),
        "album": album,
        "title": args.title,
        "title_requested": requested_title,
        "title_parts": args.title_part or [re.sub(r"[^\u4e00-\u9fffA-Za-z0-9]", "", args.title)],
        "tags": args.tag,
        "music": args.music,
        "music_artist": getattr(args, "music_artist", None),
        "music_version": getattr(args, "music_version", None),
        "cover_text": args.cover_text,
        "account": args.account,
        "images": images,
        "status": "validated",
        "config_sha256": getattr(args,"config_sha256",None),
        "adb_port": getattr(args,"adb_port",5038),
        "music_fallback": getattr(args,"music_fallback","stop"),
        "cleanup_keep": getattr(args,"cleanup_keep",[]),
        "cleanup_authorized": getattr(args,"cleanup_authorized",False),
    }
    if len(args.tag) != 5 or len(set(args.tag)) != 5 or any(not tag.strip("# ") for tag in args.tag):
        raise Halt("本轮需要 5 个不重复的话题")
    if not args.music or not args.title or not args.cover_text or not args.account:
        raise Halt("标题、音乐、目标账号和封面核对文字均不能为空")
    title_body = re.sub(r"[^\u4e00-\u9fffA-Za-z0-9]", "", args.title)
    if title_body != "".join(state["title_parts"]):
        raise Halt("title-part 按顺序拼接后必须等于标题正文（不含标点）")
    for field in ("music_artist", "music_version"):
        value = state[field]
        if value is not None and not value.strip():
            raise Halt(f"{field} 不能只填空格")
    if args.dry_run:
        print(json.dumps({"album": album, "images": [i["name"] for i in images], "sha256_checked": len(images)}, ensure_ascii=False))
        return state_path

    ensure_device(args.serial)
    with timed_step(state, state_path, "preflight"):
        with Phone(args.serial, .3, state_path) as phone:
            phone.preflight(args.account, args.music)
    state["preflight"] = "native_control_and_account_verified"
    save(state, state_path)
    if before_transfer is not None:
        before_transfer()
    if transfer:
        stage_images(state, state_path)
    return state_path


@measured("transfer", 0, 1)
def stage_images(state: dict, state_path: Path) -> None:
    serial, album, images = state["serial"], state["album"], state["images"]
    target_dir = f"/sdcard/Pictures/{album}"
    adb(serial, "shell", "mkdir", "-p", target_dir)
    # 时间按编号递减，使相册的「最新优先」与图片页序一致；原始文件不变。
    base = state.setdefault("image_timestamp",int(time.time()))
    save(state,state_path)
    for index, item in enumerate(images):
        target = f"{target_dir}/{item['name']}"
        if item.get("staged"):
            remote_hash = adb(serial,"shell","sha256sum",target).split()[0]
            if remote_hash != item["sha256"]:
                raise Halt(f"已传手机图片发生变化：{item['name']}")
            continue
        if sha256(Path(item["source"])) != item["sha256"]:
            raise Halt("源图片自建档后变化，停止传图")
        adb(serial, "push", item["source"], target)
        remote_hash = adb(serial, "shell", "sha256sum", target).split()[0]
        if remote_hash != item["sha256"]:
            raise Halt(f"手机副本校验失败：{item['name']}")
        stamp = datetime.fromtimestamp(base - index * 2).strftime("%Y%m%d%H%M.%S")
        adb(serial, "shell", "touch", "-t", stamp, target)
        adb(serial, "shell", "am", "broadcast", "-a", "android.intent.action.MEDIA_SCANNER_SCAN_FILE", "-d", f"file://{target}")
        item["staged"] = True
        save(state,state_path)
    rows = []
    for _ in range(4):
        rows = media_rows(serial, album)
        if len(rows) == len(images):
            break
        time.sleep(.5)
    by_name = {name: taken for name, taken in rows}
    expected = [item["name"] for item in images]
    if set(by_name) != set(expected) or len(rows) != len(images):
        raise Halt(f"系统相册索引不完整：预期 {len(images)} 张，实际 {len(rows)} 张")
    if [by_name[name] for name in expected] != sorted(by_name.values(), reverse=True):
        raise Halt("手机相册排序与编号不一致，停止选图")
    state["status"] = "staged_verified"
    save(state, state_path)
    print(f"传图完成并逐张校验：{len(images)} 张；相册 {album}；状态文件 {state_path}")
    return state_path


class Phone:
    def __init__(self, serial: str, interval: float, state_path: Path):
        self.serial, self.interval, self.state_path = serial, interval, state_path
        self.helper = OCR_BINARY
        self.shot = None
        self.verification_deadline = None
        self.control = NativeControl(serial, state_path.with_suffix(".evidence"), interval, adb_port=ADB_PORT)
        self.reader = None

    def __enter__(self):
        if not self.control.native_executable:
            self.compile_ocr()
        self.control.__enter__()
        try:
            self.reader = UiReader(self.control)
            self.reader.__enter__()
        except BaseException:
            self.control.__exit__(*sys.exc_info())
            raise
        return self

    def __exit__(self, *exc):
        try:
            if self.reader:
                self.reader.close()
        finally:
            self.control.__exit__(*exc)

    def compile_ocr(self) -> None:
        if not self.helper.exists() or self.helper.stat().st_mtime < OCR_SOURCE.stat().st_mtime:
            self.helper.parent.mkdir(parents=True, exist_ok=True)
            command(["swiftc", str(OCR_SOURCE), "-o", str(self.helper)])

    def check_budget(self) -> None:
        if self.verification_deadline is not None and time.monotonic() >= self.verification_deadline:
            raise Halt("本次验收已到60秒上限，保留已保存草稿，不自动再验")

    def tap(self, x: int, y: int) -> None:
        self.check_budget()
        self.control.tap(x, y)

    def swipe(self, x1: int, y1: int, x2: int, y2: int, duration: int = 550) -> None:
        self.control.swipe(x1, y1, x2, y2, duration)

    def tap_row(self, points: list[tuple[int, int]]) -> None:
        for x, y in points:
            self.tap(x, y)

    def screen(self) -> list[dict]:
        self.check_budget()
        started = time.monotonic()
        self.shot = self.control.capture()
        remaining = min(8,max(.1,self.verification_deadline-time.monotonic())) if self.verification_deadline else 8
        request_id=f"{self.control.instance}-{self.control.sequence:04d}"
        try:
            raw, lines = self.reader.dump_with_nodes(request_id,timeout=remaining)
        except RuntimeError as error:
            self.control.record("ui_read_failed",seconds=round(time.monotonic()-started,3),diagnostic=str(error),screenshot=str(self.shot))
            raise UiUnavailable(str(error)) from error
        self.shot.with_suffix(".xml").write_bytes(raw)
        if lines is None:
            lines = parse_ui(raw)
        if not lines:
            raise UiUnavailable(f"当前抖音窗口无可读内容；不复用旧树：{self.shot}")
        self.shot.with_suffix(".ax.json").write_text(json.dumps(lines, ensure_ascii=False, indent=2))
        self.control.record("ui_read_complete", seconds=round(time.monotonic()-started,3), screenshot=str(self.shot))
        return lines

    def has(self, text: str, *, lines: list[dict] | None = None) -> bool:
        return any(text in item["text"] for item in (lines if lines is not None else self.screen()))

    def wait_for(self, text: str, seconds: float = 12) -> list[dict]:
        deadline = time.monotonic() + seconds
        busy_frames = 0
        while True:
            try:
                lines = self.screen()
            except UiBusy:
                busy_frames += 1
                if busy_frames >= 2 or time.monotonic() >= deadline:
                    raise
                time.sleep(.5)
                continue
            if self.has(text, lines=lines):
                return lines
            if time.monotonic() >= deadline:
                raise Halt(f"等待「{text}」超时；停在当前页，截图 {self.shot}")
            time.sleep(.3)

    def find(self, text: str, *, lines: list[dict] | None = None, min_y: int = 0) -> dict:
        for item in lines if lines is not None else self.screen():
            is_draft_entry = text == "草稿箱" and item["text"].startswith("草稿") and item["x"] < 400 and 1300 < item["y"] < 1600
            if (text in item["text"] or is_draft_entry) and item["y"] >= min_y:
                return item
        raise Halt(f"页面未找到「{text}」；截图 {self.shot}")

    def tap_text(self, text: str, *, min_y: int = 0, lines: list[dict] | None = None) -> None:
        item = self.find(text, min_y=min_y, lines=lines)
        self.tap(item["x"], item["y"])

    def tap_stable_text(self, text: str) -> None:
        previous = None
        deadline = time.monotonic() + 8
        while time.monotonic() < deadline:
            item = self.find(text)
            if previous and abs(item["x"] - previous["x"]) < 4 and abs(item["y"] - previous["y"]) < 4:
                self.tap(item["x"], item["y"])
                return
            previous = item
            time.sleep(.35)
        raise Halt(f"「{text}」位置未稳定，停止点击")

    def type_phrase(self, text: str) -> None:
        self.control.paste(text)

    def home(self, account: str, *, lines: list[dict] | None = None) -> list[dict]:
        if lines is None:
            if self.control.activity() == "com.ss.android.ugc.aweme.tools.draftui.draftbox.DraftBoxActivity":
                self.tap(75,225)
                lines = self.wait_for("我的订单")
            else:
                lines = self.screen()
        if self.has("草稿箱", lines=lines) and not self.has("我的订单", lines=lines):
            self.tap(75, 225)
            lines = self.wait_for("我的订单")
        if not self.has("我的订单", lines=lines) or not self.has(account, lines=lines):
            raise Halt("须停在目标账号的主页或草稿箱；未开始创作")
        return lines

    def preflight(self, account: str, music_name: str) -> None:
        self.home(account)
        self.control.record("preflight_passed", account=account, transport="scrcpy-uhid")

    def replace_search(self, query: str) -> None:
        self.tap(550, 290)
        lines = self.screen()
        clear = [n for n in lines if n["text"] == "删除" and n["y"] < 400]
        if clear:
            self.tap(clear[0]["x"], clear[0]["y"])
        elif any(n.get("editable") and n["y"] < 400 and n["text"] not in ("", "搜索音乐") for n in lines):
            raise Halt("已聚焦搜索框但没有清空按钮，停止追加搜索词")
        self.tap(550, 290)
        time.sleep(.5)
        self.type_phrase(query)
        lines = self.screen()
        if not any(n.get("editable") and n["text"] == query for n in lines):
            raise Halt("搜索框未回读到完整新搜索词，停止搜索")
        self.tap(1050, 290)

    def return_from_music(self, account: str) -> None:
        for _ in range(8):
            lines = self.screen()
            if self.has("我的订单", lines=lines):
                self.home(account)
                return
            if self.has("搜索音乐", lines=lines) or self.has("历史记录", lines=lines) or any(item["text"] == "搜索" and item["y"] < 400 for item in lines):
                self.tap(75, 290)
            elif self.has("搜索歌名", lines=lines):
                self.tap(600, 600)
            elif self.has("相册", lines=lines):
                self.tap(80, 220)
            else:
                time.sleep(.4)  # Observe transition frames without issuing another input.
        raise Halt("预检返回步骤超出预期，停止，不传图")


def verify_next_count(phone: Phone, count: int) -> None:
    if selected_count(phone.screen()) != count:
        raise Halt(f"抖音选中张数未核实为 {count}，停止继续；截图 {phone.shot}")


def selected_count(lines: list[dict]) -> int:
    merged = "".join(n["text"] for n in lines)
    match = re.search(r"下一步\s*[（(]\s*(\d+)\s*[）)]",merged)
    return int(match[1]) if match else 0


def select_images(phone: Phone, count: int, cover_text: str) -> None:
    state = json.loads(phone.state_path.read_text())
    if state.get("selection_next_requested"):
        raise Halt("本次已请求进入编辑页，请回查原相册，不能再次点击下一步")
    lines = phone.screen()
    if not any(state["album"][:7] in n["text"] and n["y"]<350 for n in lines):
        raise Halt("当前不是本任务相册，保留选图断点")
    selected = selected_count(lines)
    view = state.get("selection_view","first")
    if view == "scroll_requested":
        raise Halt("选图滚动结果未知，需按本次截图确认视口，不能重复滚动")
    if not 0 <= selected <= count or (view == "second" and selected < 12):
        raise Halt("已选数量与选图断点不符")
    if selected == count:
        phone.tap(900,2500)
        time.sleep(.8)
        phone.shot=phone.control.capture()
        return
    if view == "first" and selected > 12:
        raise Halt("已选数量与首屏位置不符，停止重复选择")
    if view == "first":
        first = min(count,12)
        for index in range(selected,first):
            phone.tap((333,735,1135)[index%3],(710,1110,1505,1905)[index//3])
            if index%3 == 2 or index == first-1:
                verify_next_count(phone,index+1)
        if count>12:
            state["selection_view"]="scroll_requested";save(state,phone.state_path)
            phone.swipe(650,2000,650,1150,700)
            state["selection_view"]="second";save(state,phone.state_path)
            selected=12
    if count>12:
        for index in range(max(selected,12),count):
            offset=index-12
            phone.tap((333,735,1135)[offset%3],(1418,1818)[offset//3])
            if offset%3 == 2 or index == count-1:
                verify_next_count(phone,index+1)
    phone.tap(900,2500)
    time.sleep(.8)
    phone.shot=phone.control.capture()


def select_images_native(phone: Phone, state: dict, state_path: Path) -> None:
    album = state.get("album")
    if (state.get("status") not in ("ui_started", "album_open") or not re.fullmatch(r"[a-f0-9]{8}", state.get("run_id", ""))
            or album != "ND_" + state["run_id"]):
        raise Halt("选图任务相册归属无效")

    def snapshot(lines):
        headings = []
        controls = []
        for item in lines:
            label = item["text"].strip()
            if label.startswith("ND_") and item["y"] < 350 and label not in headings:
                headings.append(label)
            if label in ("相册", "所有照片", album, "选择音乐", "选音乐", "添加音乐",
                         "文字", "贴纸", "裁剪", "编辑", "剪辑", "滤镜"):
                button = dict(text=label, x=item["x"], y=item["y"])
                if button not in controls:
                    controls.append(button)
        frames = ("".join(item["text"] for item in lines)).split("下一步", 9)[1:]
        if len(frames) > 8 or len(headings) > 8 or len(controls) > 24:
            raise Halt("手机相册界面证据冲突")
        return dict(headings=headings, next=[entry[:48] for entry in frames], controls=controls, shot=phone.shot.name)

    def evidence(kind):
        if kind == "foreground":
            phone.control.foreground()
        elif kind == "screen":
            return snapshot(phone.screen())
        elif kind == "camera" and state["status"] == "ui_started":
            phone.control.require_activity("com.ss.android.ugc.aweme.shortvideo.ui.VideoRecordNewActivity")
            return snapshot(phone.wait_for("选择音乐", seconds=3))
        elif kind == "all_photos" and state["status"] == "ui_started":
            phone.wait_for("所有照片")
        elif kind == "opened_album" and state["status"] == "ui_started":
            return snapshot(phone.wait_for(album[:7]))
        elif kind == "album_binding":
            prefix = album[:7]
            query = ("content query --uri content://media/external/images/media --projection bucket_display_name "
                     f'--where "bucket_display_name LIKE \'{prefix}%\'"')
            rows = phone.control.adb("shell", query).decode("utf-8").splitlines()
            names = {line.split(" bucket_display_name=", 1)[1].strip() for line in rows
                     if line.startswith("Row:") and " bucket_display_name=" in line}
            return sorted(name for name in names if name.startswith(prefix))
        elif kind == "album_open":
            persist_draft_phase(state, state_path, "ui_started", "album_open")
        elif kind in ("scroll_requested", "second"):
            expected = "first" if kind == "scroll_requested" else "scroll_requested"
            if state.get("selection_view", "first") != expected:
                raise Halt("原相册滚动状态已变化")
            extra = {"selection_second_shot": phone.shot.name} if kind == "second" else {}
            persist_draft_phase(state, state_path, "album_open", "album_open", selection_view=kind, **extra)
        elif kind == "next_requested" and not state.get("selection_next_requested"):
            persist_draft_phase(state, state_path, "album_open", "album_open", selection_next_requested=True)
        elif kind == "editor" and state.get("selection_next_requested"):
            return snapshot(phone.screen())
        else:
            raise Halt("相册选图操作与原任务状态不符")
        return True

    selection = dict(album=album, count=len(state["images"]), open_album=state["status"] == "ui_started",
                     view=state.get("selection_view", "first"), interval_ms=round(phone.control.interval*1000),
                     second_shot=state.get("selection_second_shot"), next_requested=bool(state.get("selection_next_requested")))
    phone.control._native_action("select_images", selection=selection, on_callback=evidence)


def music_text(value: str) -> str:
    return re.sub(r"\s+", "", unicodedata.normalize("NFKC", value)).casefold()


def song_name_matches(text: str, name: str) -> bool:
    return bool(re.search(r"(?<![\w])" + re.escape(music_text(name)) + r"(?![\w])", music_text(text)))


def artist_in_row(lines: list[dict], artist: str, version: str | None = None) -> bool:
    expected = music_text(artist)
    for line in lines:
        text = music_text(line["text"])
        if version:
            text = text.replace("(" + music_text(version) + ")", "")
        # Compare complete visible credits, not substrings such as 小田 versus 小田音乐社.
        credits = [text, *re.split(r"[-—–·|/@:：]", text)]
        for credit in credits:
            credit = re.sub(r"^(?:歌手|作者|演唱|音乐人)[：:]?", "", credit)
            if credit == expected:
                return True
    return False


def matching_music_rows(lines: list[dict], name: str | None, artist: str | None = None,
                        version: str | None = None) -> list[dict]:
    # Each visible music card ends with its duration/usage line. Keep its credits inside that card.
    endings = sorted((line for line in lines if line["y"] > 350 and
                      re.match(r"^\d{1,3}[:：]\d{2}(?:\s|[·・•]|$)", line["text"])), key=lambda line: line["y"])
    matches = []
    previous = 350
    for ending in endings:
        lower = max(previous, ending["y"] - 220)
        row = sorted((line for line in lines if lower < line["y"] <= ending["y"] and line["x"] > 240),
                     key=lambda line: line["y"])
        previous = ending["y"] + 35
        text = " ".join(line["text"] for line in row)
        if any(line["text"].startswith("与") for line in row):
            continue
        if name and not any(song_name_matches(line["text"], name) for line in row):
            continue
        contents=[n for n in row if n is not ending and n["text"] not in ("使用","收藏按钮","剪辑","删除")]
        if not contents:
            continue
        card=contents[0]
        credit=next((n["text"] for n in contents[1:] if n["y"]>card["y"]),"")
        song=card["text"]
        credited=False
        if name:
            direct=bool(re.fullmatch(re.escape(music_text(name))+r"(?:\([^()]+\))?(?:[-—–][^#]+)?",music_text(song)))
            if credit.startswith("包含歌曲") and song_name_matches(credit,name):
                label=re.sub(r"^包含歌曲[：:]\s*","",credit)
                parts=re.split(r"[-—–]",label,maxsplit=1)
                song=parts[0].strip()
                credit=parts[1].strip() if len(parts)>1 else ""
                credited=True
            elif music_text(credit)==music_text(name):
                # Some cards show a video caption above a standalone song-name label.
                song=credit
                credit=""
            elif not direct:
                continue
        if artist and not artist_in_row([{"text":credit}],artist,version):
            continue
        if version and music_text(version) not in music_text(song):
            continue
        matches.append({"x":card["x"],"y":card["y"],"lower_y":lower,"upper_y":ending["y"]+40,
            "visible_text":text,"seconds":sum(int(v)*m for v,m in zip(re.match(r"^(\d+)[:：](\d+)",ending["text"]).groups(),(60,1))),
            "name":song,"artist":re.sub(r"^(?:歌手|作者|演唱|音乐人)[：:]?","",credit),
            "card_title":card["text"],"credited_original":credited})
    return matches


def check_music_identity(lines: list[dict], state: dict) -> None:
    # Restrict verification to the current selected-music header, not other visible text.
    header = [line for line in lines if 140 <= line["y"] <= 350]
    if not any(song_name_matches(line["text"], state["music"]) for line in header):
        raise Halt("编辑页未显示已选音乐，停止填写或验收")
    artist, version = state.get("music_artist"), state.get("music_version")
    if artist and not artist_in_row(header, artist, version):
        raise Halt("已选音乐署名未完整显示或与指定作者不符，停止核对；不按同名曲放行")
    if version and not any(music_text(version) in music_text(line["text"]) for line in header):
        raise Halt("已选音乐版本未完整显示或不符，停止核对")


def music_identity(row: dict) -> tuple:
    return (music_text(row["name"]), music_text(row["artist"]), row["seconds"],
            row.get("card_title", row["name"]), bool(row.get("credited_original")))


def verified_music(state: dict) -> dict | None:
    # Only reuse a completed receipt for these exact request constraints.
    fields = ("music", "music_artist", "music_version", "music_fallback")
    records = []
    for path in sorted(STATE_ROOT.glob("????????.json")):
        previous = json.loads(path.read_text())
        if previous.get("status") != "verified" or any(previous.get(k) != state.get(k) for k in fields):
            continue
        selection = previous.get("music_selection") or {}
        if not all(k in selection for k in ("name", "artist", "seconds", "query")):
            continue
        records.append(dict(selection, receipt=str(path), verified_at=(previous.get("history") or [{}])[-1].get("time", "")))
    return max(records, key=lambda r: r["verified_at"]) if records else None


def choose_music(rows: list[dict], state: dict) -> dict:
    unique = {(music_text(r["name"]), music_text(r["artist"]), r["seconds"]): r for r in rows}
    rows = list(unique.values())
    artist = state.get("music_artist")
    exact = [r for r in rows if not artist or artist_in_row([{"text":r["artist"]}], artist)]
    pool = exact or (rows if state.get("music_fallback") in ("shortest","shortest-any") else [])
    if not pool:
        raise Halt("未找到符合当前音乐条件的可用结果")
    preferred = state.get("music_preference")
    if preferred:
        matches = [r for r in pool if music_identity(r) == music_identity(preferred)]
        if len(matches) == 1:
            return dict(matches[0], fallback=not bool(exact), reused_receipt=preferred["receipt"])
    if state.get("music") and not state.get("music_version"):
        bare=[r for r in pool if music_text(r["name"])==music_text(state["music"])]
        pool=bare or pool
        direct=[r for r in pool if not r.get("credited_original")]
        pool=direct or pool
    if len(pool) > 1 and state.get("music_fallback") not in ("shortest","shortest-any"):
        raise Halt("多个符合条件的音乐结果，停止选择")
    return dict(min(pool, key=lambda r: (r["seconds"], r["artist"])), fallback=not bool(exact))


def wait_music_results(phone: Phone) -> list[dict]:
    deadline=time.monotonic()+10
    while True:
        lines=phone.screen()
        if any(350<n["y"]<2350 and re.match(r"^\d{1,3}[:：]\d{2}(?:\s|[·・•]|$)",n["text"]) for n in lines):
            return lines
        if any(any(t in n["text"] for t in ("暂无搜索结果","未找到相关音乐","没有找到相关音乐")) for n in lines):
            return lines
        if time.monotonic()>=deadline:
            raise Halt("音乐搜索结果未加载完成，不按未找到处理，也不连续改搜")
        time.sleep(.4)


def music_use_button(lines: list[dict], target: dict) -> dict | None:
    buttons=[n for n in lines if n["text"]=="使用" and target["lower_y"]<n["y"]<target["upper_y"]
             and n.get("bounds",[0,0,0,0])[2]-n.get("bounds",[0,0,0,0])[0]>30]
    if len(buttons)>1:
        raise Halt("目标卡片内有多个使用按钮，停止选择")
    return buttons[0] if buttons else None


def wait_music_use(phone: Phone, target: dict) -> dict:
    deadline=time.monotonic()+10
    lines=phone.wait_for("使用",seconds=10)
    while True:
        button=music_use_button(lines,target)
        if button:return button
        if time.monotonic()>=deadline:
            raise Halt("目标卡片内使用按钮仍在加载，不点击隐藏按钮")
        time.sleep(.35)
        lines=phone.screen()


def music(phone: Phone, state: dict) -> dict:
    name, artist, version = state["music"], state.get("music_artist"), state.get("music_version")
    resume_lines=None
    if state["status"] == "images_selected":
        checkpoint(state,phone.state_path,"music_search")
        phone.tap(650,220)
        phone.wait_for("搜索歌名")
        phone.tap_text("搜索歌名")
        phone.wait_for("搜索音乐")
    else:
        lines=phone.screen()
        if any("搜索歌名" in n["text"] for n in lines):
            phone.tap_text("搜索歌名")
        elif not any(n.get("editable") and n["y"]<400 for n in lines):
            raise Halt("当前页面不在已记录的音乐搜索断点")
        else:
            resume_lines=lines
    queries = [" ".join(p for p in (name, artist, version) if p)]
    if state.get("music_fallback") in ("shortest","shortest-any") and artist:
        queries.append(" ".join(p for p in (name, version) if p))
    if state.get("music_fallback") == "shortest-any":
        queries.append("纯音乐")
    preferred = verified_music(state)
    state["music_preference"] = preferred
    if preferred and preferred["query"] in queries:
        queries.remove(preferred["query"])
        queries.insert(0, preferred["query"])
    found = []
    chosen = None
    pages = 1 if state.get("music_fallback") in ("shortest","shortest-any") else 3
    selected_on_current_page = False
    for query in queries:
        reuse=resume_lines is not None and any(n.get("editable") and n["text"]==query for n in resume_lines)
        if not reuse:
            phone.replace_search(query)
        any_short = query == "纯音乐" and state.get("music_fallback") == "shortest-any"
        for page in range(pages):
            lines = resume_lines if reuse and page==0 else wait_music_results(phone)
            if not any(350<n["y"]<2350 and re.match(r"^\d{1,3}[:：]\d{2}",n["text"]) for n in lines):
                lines=wait_music_results(phone)
            found.extend(dict(r,page=page,query=query,any_short=any_short,screenshot=str(phone.shot))
                         for r in matching_music_rows(lines,None if any_short else name,None,None if any_short else version)
                         if state.get("music_fallback") != "shortest-any" or r["seconds"] <= 60)
            if preferred:
                try:
                    candidate = choose_music(found, state)
                except Halt:
                    candidate = None
                if candidate and candidate.get("reused_receipt") and candidate["page"] == page and candidate["query"] == query:
                    chosen = candidate
                    selected_on_current_page = True
                    break
            if page < pages-1:
                phone.swipe(800, 2200, 800, 1050, 650)
        if selected_on_current_page:
            break
        try:
            chosen = choose_music(found, state)
        except Halt:
            if query != queries[-1]:
                continue
            raise
        if state.get("music_fallback")=="shortest-any" or not chosen["fallback"] or query != queries[0] or query == queries[-1]:
            break
    target = None
    if (pages == 1 or selected_on_current_page) and chosen["query"] == query:
        current = matching_music_rows(lines,None if chosen.get("any_short") else name,None,None if chosen.get("any_short") else version)
        matches = [r for r in current if (r["name"],r["artist"],r["seconds"]) ==
                   (chosen["name"],chosen["artist"],chosen["seconds"])]
        if len(matches) == 1:
            target = matches[0]
    else:
        # 只有滚动或切换搜索导致坐标失效时才重新定位。
        phone.replace_search(chosen["query"])
        for page in range(3):
            rows = matching_music_rows(wait_music_results(phone), None if chosen.get("any_short") else name, None, None if chosen.get("any_short") else version)
            matches = [r for r in rows if (r["name"],r["artist"],r["seconds"]) ==
                       (chosen["name"],chosen["artist"],chosen["seconds"])]
            if len(matches) == 1:
                target = matches[0]
                break
            if page < 2:
                phone.swipe(800,2200,800,1050,650)
    if target is None:
        raise Halt("目标音乐未在当前页面唯一定位")
    use=music_use_button(lines,target) if (pages==1 or selected_on_current_page) and chosen["query"]==query else None
    if use is None:
        phone.tap(target["x"], target["y"])
        use=wait_music_use(phone,target)
    selected = dict(chosen, requested_name=name, requested_artist=artist, requested_version=version)
    state["music_selection"] = selected
    checkpoint(state, phone.state_path, "music_use_requested")
    phone.tap(use["x"],use["y"])
    time.sleep(2)
    phone.shot = phone.control.capture()
    selected["editor_screenshot"] = str(phone.shot)
    phone.control.record("music_selected", **selected)
    return selected


def music_native(phone: Phone, state: dict) -> None:
    phase = state.get("status")
    if phase not in ("images_selected", "music_search", "music_use_requested") or not state.get("run_id"):
        raise Halt("音乐选择与本次草稿状态不符")
    policy = dict(name=state["music"], artist=state.get("music_artist") or None,
                  version=state.get("music_version") or None, fallback=state.get("music_fallback", "stop"))
    interval = round(phone.control.interval*1000)
    labels = {"选择音乐", "选音乐", "添加音乐", "音乐", "搜索歌名", "搜索音乐", "搜索", "删除", "下一步", "发布",
              "所有照片", "文字", "贴纸", "裁剪", "编辑", "剪辑", "滤镜", "使用", "加载中", "正在加载", "正在搜索",
              "没有更多了", "没有更多音乐", "已全部展示", "暂无搜索结果", "未找到相关音乐", "没有找到相关音乐"}
    evidence_shots = set()

    def evidence(kind):
        if kind == "reserve_search" and state["status"] == "images_selected":
            persist_draft_phase(state, phone.state_path, "images_selected", "music_search")
            return True
        if kind != "screen":
            raise Halt("音乐页面回执与原草稿状态不符")
        started = time.monotonic_ns()
        nodes = []
        for item in phone.screen():
            text = item["text"].strip()
            if text in ("搜索失败", "音乐搜索失败", "网络异常", "加载失败"):
                raise Halt("音乐页面返回加载错误，保留原任务")
            x, y = item["x"], item["y"]
            editable = item.get("editable") is True
            focused = item.get("focused") is True
            result_row = 350 < y < 2390 and (x > 240 or re.match(r"^\d{1,3}[:：]\d{2}", text))
            if not (y < 500 or focused or text in labels or result_row):
                continue
            node = dict(text=text, x=x, y=y, bounds=item["bounds"], editable=editable, focused=focused,
                        actual_text=item.get("actual_text") if editable else None, input_hint=item.get("input_hint"))
            if node not in nodes:
                nodes.append(node)
        if len(nodes)>90:
            raise Halt("音乐页面回执过多，无法确认原卡片")
        phone.control.foreground()
        shot = phone.shot.name
        evidence_shots.add(shot)
        expires = min(started+3_000_000_000, time.monotonic_ns()+500_000_000)
        return dict(nodes=nodes, shot=shot, foreground=True, expires_at_ns=expires)

    def track(receipt):
        if not isinstance(receipt, dict) or any(key not in receipt for key in ("name", "artist", "seconds", "query")):
            raise Halt("原音乐卡片回执缺失")
        return dict(name=receipt["name"],artist=receipt["artist"],seconds=receipt["seconds"],
                    card_title=receipt.get("card_title",receipt["name"]),credited_original=bool(receipt.get("credited_original")))

    apply = phase != "music_use_requested"
    if apply:
        previous = verified_music(state)
        preferred = None if previous is None else dict(track=track(previous),receipt=previous["receipt"],query=previous["query"])
        selected = phone.control._native_action("find_music", music=dict(policy=policy, preferred=preferred,
                                                enter=phase=="images_selected", interval_ms=interval), on_callback=evidence)
        track(selected)
        if selected.get("screenshot") not in evidence_shots:
            raise Halt("音乐卡片截图不属于本次选择")
        selected["screenshot"] = str(phone.control.root / selected["screenshot"])
        selected.update(requested_name=policy["name"], requested_artist=policy["artist"], requested_version=policy["version"])
        persist_draft_phase(state, phone.state_path, "music_search", "music_use_requested", music_selection=selected)
    selected = state.get("music_selection")
    result = phone.control._native_action("use_music", music=dict(policy=policy, track=track(selected), query=selected["query"],
                                          any_short=bool(selected.get("any_short")),apply=apply,interval_ms=interval), on_callback=evidence)
    if not isinstance(result, dict) or result.get("editor_screenshot") not in evidence_shots:
        raise Halt("未回读到本次草稿配乐")
    selected = dict(selected, editor_screenshot=str(phone.control.root / result["editor_screenshot"]))
    persist_draft_phase(state, phone.state_path, "music_use_requested", "music_selected", music_selection=selected)
    phone.control.record("music_selected", **selected)


def check_text(phone: Phone, state: dict, lines: list[dict]) -> None:
    if not any(n["text"].strip() == state["title"] for n in lines):
        raise Halt(f"填写页标题未完整保留原文；停止存稿，截图 {phone.shot}")
    expected = [tag.lstrip("#") for tag in state["tags"]]
    if not any(re.findall(r"#([^#\s]+)",n["text"]) == expected for n in lines):
        raise Halt(f"填写页未核实完整五话题正文；停止存稿，截图 {phone.shot}")


def fill(phone: Phone, state: dict) -> None:
    if phone.control.native_executable:
        fill_native(phone, state)
        return
    if state["status"] == "music_selected":
        checkpoint(state,phone.state_path,"filling")
        phone.tap(900,2500)
    lines = phone.wait_for("预览")
    if not any(state["title"] == n["text"] for n in lines):
        if not any("添加标题" in n["text"] for n in lines):
            original=state.get("title_requested","")
            candidates=[n for n in lines if n["text"]==original[:20] and 1000<n["y"]<1400]
            if not state.get("replace_truncated_title") or len(candidates)!=1:
                raise Halt("标题栏已有非预期内容，停止追加")
            phone.tap(candidates[0]["x"],candidates[0]["y"])
            phone.control.key(4,1)  # Ctrl+A, then clear; paste only after an empty-field readback.
            phone.control.key(42)
            lines=phone.screen()
            if not any("添加标题" in n["text"] for n in lines):
                raise Halt("标题未完全清空，停止追加")
        phone.tap(290,1100)
        time.sleep(.5)
        phone.type_phrase(state["title"])
        lines = phone.screen()
        if not any(n["text"] == state["title"] for n in lines):
            raise Halt("标题输入回读不符")
    state.pop("replace_truncated_title",None)
    tags = " ".join("#"+tag.lstrip("#") for tag in state["tags"])+" "
    if not any(n["text"].strip() == tags.strip() for n in lines):
        if any(n["text"].startswith("#") and 1150<n["y"]<1500 for n in lines):
            raise Halt("正文栏已有非预期内容，停止追加")
        phone.tap(300,1290)
        time.sleep(.5)
        phone.type_phrase(tags)
    check_text(phone,state,phone.screen())
    phone.control.record("filled_verified")


def fill_native(phone: Phone, state: dict, *, verify_only=False) -> None:
    valid_phases = ("filled_verified",) if verify_only else ("music_selected", "filling")
    if state.get("status") not in valid_phases or not state.get("run_id"):
        raise Halt("标题话题与原草稿状态不符")
    song = (state.get("music_selection") or {}).get("name") or state.get("music", "")

    def evidence(kind):
        if kind == "reserve":
            if verify_only or state["status"] != "music_selected":
                raise Halt("填写界面回执与原草稿状态不符")
            persist_draft_phase(state, phone.state_path, "music_selected", "filling")
            return True
        if kind not in ("screen", "form") or (kind == "form" and state["status"] != "filling"):
            raise Halt("填写界面回执与原草稿不符")
        started = time.monotonic_ns()
        nodes = phone.wait_for("预览") if kind == "form" else phone.screen()
        expires = min(started + 3_000_000_000, time.monotonic_ns() + 500_000_000)
        return draft_text_evidence(nodes, song, expires)

    original = state.get("title_requested") or ""
    fill_settings = dict(title=state["title"], tags=state["tags"], song=song,
                         truncated_title=original[:20] if state.get("replace_truncated_title") else None,
                         enter_form=state["status"] == "music_selected", verify_only=verify_only,
                         interval_ms=round(phone.control.interval*1000))
    phone.control._native_action("fill_draft", fill=fill_settings, on_callback=evidence)
    if not verify_only:
        state.pop("replace_truncated_title", None)
        phone.control.record("filled_verified")


def draft_text_evidence(nodes, song, expires):
    labels = {"预览", "下一步", "发布", "文字", "贴纸", "裁剪", "编辑", "剪辑", "滤镜"}
    controls = []
    for node in nodes:
        text = node["text"].strip()
        bounds = node["bounds"]
        editable = node.get("editable") is True
        wanted = editable and bounds[0] <= 300 and bounds[2] >= 290 and bounds[1] <= 1290 and bounds[3] >= 1100
        focused = node.get("focused") is True
        if wanted or focused or text in labels or (song and song in text and bounds[1] < 400):
            control = dict(text="" if editable else text, bounds=bounds, editable=editable, focused=focused,
                           actual_text=node.get("actual_text"))
            if control not in controls:
                controls.append(control)
    if len(controls) > 30:
        raise Halt("填写界面回执不唯一")
    return dict(controls=controls, expires_at_ns=expires)


@measured("save", 1, 2)
def save_draft(phone: Phone, state: dict, state_path: Path) -> list[dict]:
    if phone.control.native_executable:
        return save_draft_native(phone, state, state_path)
    phone.tap(75, 225)
    time.sleep(.7)
    phone.tap(75, 225)
    menu = phone.wait_for("存草稿")
    checkpoint(state, state_path, "save_requested")
    phone.tap_text("存草稿", lines=menu)
    # The save toast is transient; confirm the stable destination, never re-click save on timeout.
    phone.wait_for("相册", seconds=20)
    state["status"] = "saved_unverified"
    save(state, state_path)
    phone.tap(80, 220)
    return phone.wait_for(state["account"])


def persist_draft_phase(state: dict, path: Path, current: str, target: str, **changes) -> None:
    fields = ("run_id", "serial", "source", "album", "account", "title", "tags", "images", "selection_view",
              "selection_second_shot", "selection_next_requested", "verification_attempts", "verification_started_at",
              "music", "music_artist", "music_version", "music_fallback", "music_selection")
    stored = json.loads(path.read_text())
    if (state.get("status") != current or stored.get("status") != current
            or not state.get("run_id") or any(stored.get(field) != state.get(field) for field in fields)):
        raise Halt("原草稿状态已变化，停止保存")
    changed = dict(state, status=target, **changes)
    if target != current and target in ("save_requested", "album_open", "filling", "content_verified", "music_search",
                                        "music_use_requested", "music_selected"):
        changed["history"] = [*state.get("history", []), dict(status=target, time=datetime.now().isoformat())]
    with tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", dir=path.parent, prefix=".draft-save-", delete=False) as tmp:
        temporary = Path(tmp.name)
        try:
            json.dump(changed, tmp, ensure_ascii=False, indent=2)
            tmp.flush()
            os.fsync(tmp.fileno())
            os.replace(temporary, path)
        finally:
            temporary.unlink(missing_ok=True)
    parent = os.open(path.parent, os.O_RDONLY | os.O_DIRECTORY)
    try:
        os.fsync(parent)
    finally:
        os.close(parent)
    state.update(changed)


def save_draft_native(phone: Phone, state: dict, state_path: Path) -> list[dict]:
    if state.get("status") != "filled_verified":
        raise Halt("本次草稿已请求保存，请回查原任务")
    callback_order = iter(("foreground", "foreground", "menu", "reserve", "foreground", "fresh_menu",
                           "album", "saved", "foreground", "profile"))
    profile = None

    def evidence(kind):
        nonlocal profile
        if kind != next(callback_order, None):
            raise Halt("抖音草稿保存步骤与原任务不符")
        if kind == "foreground":
            phone.control.foreground()
        elif kind in ("menu", "fresh_menu"):
            started = time.monotonic_ns()
            lines = phone.wait_for("存草稿") if kind == "menu" else phone.screen()
            expires = min(started + 3_000_000_000, time.monotonic_ns() + 500_000_000)
            buttons = [{"x": item["x"], "y": item["y"]} for item in lines if item["text"] == "存草稿"]
            return buttons if kind == "menu" else dict(buttons=buttons, expires_at_ns=expires)
        elif kind == "reserve":
            persist_draft_phase(state, state_path, "filled_verified", "save_requested")
        elif kind == "album":
            album = phone.wait_for("相册", seconds=20)
            if any(item["text"] == "存草稿" for item in album):
                raise Halt("存草稿弹窗仍在，保存结果待核对")
        elif kind == "saved":
            persist_draft_phase(state, state_path, "save_requested", "saved_unverified")
        elif kind == "profile":
            profile = phone.wait_for(state["account"])
        return True

    phone.control._native_action("save_draft", interval_ms=round(phone.control.interval*1000), on_callback=evidence)
    if profile is None or state.get("status") != "saved_unverified":
        raise Halt("本次草稿保存结果待核对")
    return profile


@measured("verification", 1, 2)
def verify_draft(phone: Phone, state: dict, state_path: Path, *, existing: bool = False,
                 start_lines: list[dict] | None = None) -> None:
    if phone.control.native_executable:
        return verify_draft_native(phone, state, state_path, existing=existing)
    started = time.monotonic()
    state["verification_attempts"] = state.get("verification_attempts",0)+1
    state["verification_started_at"] = datetime.now().isoformat()
    save(state,state_path)
    phone.verification_deadline = time.monotonic()+60
    phone.control.deadline = phone.verification_deadline
    profile = phone.home(state["account"], lines=start_lines)
    phone.tap_text("草稿箱", lines=profile)
    # 新保存稿固定在列表首位。用真实窗口确认草稿箱，不调用其失效的 active-root 接口。
    time.sleep(.4)
    phone.control.require_activity("com.ss.android.ugc.aweme.tools.draftui.draftbox.DraftBoxActivity")
    listing = phone.control.capture()
    phone.tap(200,575)
    time.sleep(.8)
    editor = phone.control.capture()
    phone.tap(900,2500)
    lines = phone.wait_for("预览")
    # 首位只作为候选；完整标题和正文匹配后才认可为本任务。
    check_text(phone,state,lines)
    text_shot = str(phone.shot)
    phone.tap(1100,225)
    time.sleep(.4)
    phone.shot = phone.control.capture()
    count = preview_count(phone.shot)
    if count != len(state["images"]):
        raise Halt(f"重开草稿实际 {count} 张，预期 {len(state['images'])} 张")
    state["verification"] = dict(draft_count=None, draft_list_screenshot=str(listing), image_count=count,
        title=True, tags=True, published=False, editor_screenshot=str(editor),
        text_screenshot=text_shot, preview_screenshot=str(phone.shot),
        editor_sha256=sha256(editor), music_credit_source="selection_card_only",
        seconds=round(time.monotonic()-started,2))
    checkpoint(state,state_path,"content_verified")
    phone.tap(75,205)
    phone.tap(75,225)
    phone.tap(75,225)
    phone.verification_deadline = None
    phone.control.deadline = None
    print(json.dumps(dict(status=state["status"], state=str(state_path),
        visual_review=str(editor), elapsed_seconds=round(time.monotonic()-phone.control.started,2)),ensure_ascii=False))


def preview_count(path: Path) -> int:
    # Decode the narrow progress row via the existing macOS image helper; no new dependency.
    return int(command([str(OCR_BINARY), "--preview-count", str(path)]))


def verify_draft_native(phone: Phone, state: dict, state_path: Path, *, existing=False) -> None:
    phase = state.get("status")
    if phase not in ("save_requested", "saved_unverified") or not state.get("run_id"):
        raise Halt("本次草稿没有已保存或保存待核对断点")
    started = time.monotonic()
    phone.verification_deadline = started+60
    phone.control.deadline = phone.verification_deadline
    camera = "com.ss.android.ugc.aweme.shortvideo.ui.VideoRecordNewActivity"
    draft_box = "com.ss.android.ugc.aweme.tools.draftui.draftbox.DraftBoxActivity"
    song = (state.get("music_selection") or {}).get("name") or state["music"]
    labels = {"我的订单", "草稿箱", "预览", "下一步", "发布", "文字", "贴纸", "裁剪", "编辑", "剪辑", "滤镜", state["account"],
              "退出预览", "关闭预览", "预览效果", "返回编辑", "发布设置", "重试", "加载中", "正在加载", "无法预览", "网络异常"}
    evidence_names = set()

    def evidence(kind):
        if kind == "reserve":
            persist_draft_phase(state, state_path, phase, phase,
                                verification_attempts=state.get("verification_attempts", 0)+1,
                                verification_started_at=datetime.now().isoformat())
            return True
        if kind == "entry":
            activity = phone.control.activity()
            return "draft_list" if activity == draft_box else "camera" if activity == camera else "profile"
        began = time.monotonic_ns()
        nodes = []
        if kind in ("entry_list", "entry_camera", "listing"):
            phone.shot = phone.control.capture()
        elif kind == "profile":
            nodes = phone.wait_for("我的订单")
        elif kind in ("editor", "preview"):
            nodes = phone.screen()
        elif kind == "form":
            nodes = phone.wait_for("预览")
        else:
            raise Halt("回查页面与原草稿任务不符")
        buttons = []
        for node in nodes:
            text = node["text"].strip()
            if not node.get("editable") and (text in labels or (song and node["y"] < 400 and song in text)
                                               or (text.startswith("草稿") and node["x"] < 400)):
                button = dict(text=text, x=node["x"], y=node["y"])
                if button not in buttons:
                    buttons.append(button)
        if len(buttons) > 24:
            raise Halt("草稿回查页面回执冲突")
        if kind in ("entry_list", "entry_camera", "listing"):
            phone.control.require_activity(camera if kind == "entry_camera" else draft_box)
        else:
            phone.control.foreground()
        expires = min(began+3_000_000_000, time.monotonic_ns()+500_000_000)
        name = phone.shot.name
        evidence_names.add(name)
        fields = draft_text_evidence(nodes, song, expires) if kind == "form" else None
        return dict(shot=name, expires_at_ns=expires, buttons=buttons, fields=fields, foreground=True)

    try:
        inputs = dict(account=state["account"], song=song, title=state["title"], tags=state["tags"], count=len(state["images"]),
                      recovering=existing, interval_ms=round(phone.control.interval*1000))
        proof = phone.control._native_action("verify_draft", verify=inputs, on_callback=evidence)
        keys = ("draft_list", "editor", "text", "preview")
        if (not isinstance(proof, dict) or proof.get("image_count") != inputs["count"]
                or any(not isinstance(proof.get(key), str) or proof[key] not in evidence_names for key in keys)
                or not isinstance(proof.get("editor_sha256"), str) or not re.fullmatch(r"[a-f0-9]{64}", proof["editor_sha256"])):
            raise Halt("原草稿回查缺少本次证据")
        paths = {key:str(phone.control.root / proof[key]) for key in keys}
        verification = dict(draft_count=None, draft_list_screenshot=paths["draft_list"], image_count=proof["image_count"],
                            title=True, tags=True, published=False, editor_screenshot=paths["editor"], text_screenshot=paths["text"],
                            preview_screenshot=paths["preview"], editor_sha256=proof["editor_sha256"],
                            music_credit_source="selection_card_only", seconds=round(time.monotonic()-started,2))
        persist_draft_phase(state, state_path, phase, "content_verified", verification=verification)
        phone.tap(75,205)
        phone.tap(75,225)
        phone.tap(75,225)
        print(json.dumps(dict(status=state["status"], state=str(state_path), visual_review=paths["editor"],
                         elapsed_seconds=round(time.monotonic()-phone.control.started,2)),ensure_ascii=False))
    finally:
        phone.verification_deadline = None
        phone.control.deadline = None


def compose(args: argparse.Namespace) -> None:
    path = Path(args.state).resolve()
    state = json.loads(path.read_text())
    status = state["status"]
    if status in ("save_requested", "saved_unverified"):
        verify_existing(args)
        return
    if status not in ("staged_verified", "ui_started", "album_open", "images_selected", "music_search", "music_use_requested", "music_selected", "filling", "filled_verified"):
        raise Halt(f"状态 {status} 不能重新建稿；使用 status 查看断点与失败证据")
    ensure_device(state["serial"])
    with Phone(state["serial"], args.interval, path) as phone:
        profile_lines = None
        native_selection = bool(phone.control.native_executable)
        failure = path.with_suffix(".last-failure.json")
        if status == "images_selected" and failure.exists():
            lines = phone.screen()
            if any(n.get("editable") and n["y"] < 400 for n in lines):
                checkpoint(state,path,"music_search",recovered_from="confirmed_native_search_field")
        if status == "staged_verified":
            phone.home(state["account"])
            checkpoint(state,path,"ui_started")
            phone.tap(595,2540)
            if not native_selection:
                camera_lines=phone.wait_for("选择音乐")
        if native_selection and state["status"] in ("ui_started", "album_open"):
            with timed_step(state,path,"selection"):
                select_images_native(phone,state,path)
            checkpoint(state,path,"images_selected")
        if state["status"]=="ui_started":
            if status=="ui_started":
                lines = phone.screen()
                prefixes = [n['text'].strip().rstrip('…').rstrip('.') for n in lines
                            if n['y'] < 350 and n['text'].startswith('ND_')]
                own_album = len(prefixes) == 1 and len(prefixes[0]) >= 8 and state['album'].startswith(prefixes[0])
                if own_album and selected_count(lines) == 0:
                    checkpoint(state,path,'album_open',recovered_from='confirmed_own_empty_album')
                else:
                    phone.control.require_activity("com.ss.android.ugc.aweme.shortvideo.ui.VideoRecordNewActivity")
                    camera_lines=phone.wait_for("选择音乐",seconds=3)
        if state["status"]=="ui_started":
            album=phone.find("相册",lines=camera_lines)
            phone.tap(album["x"],album["y"])
            phone.wait_for("所有照片")
            phone.tap(563,225)
            for _ in range(5):
                lines = phone.screen()
                if any(state["album"] in n["text"] for n in lines):
                    phone.tap_stable_text(state["album"])
                    opened = phone.wait_for(state["album"][:7])
                    if not any(state["album"][:7] in n["text"] and n["y"] < 350 for n in opened):
                        raise Halt("未核实目标相册")
                    break
                phone.swipe(800,2300,800,650,500)
            else:
                raise Halt("未找到本任务相册")
            checkpoint(state,path,"album_open")
        if state["status"] == "album_open":
            with timed_step(state, path, "selection"):
                select_images(phone,len(state["images"]),state["cover_text"])
            checkpoint(state,path,"images_selected")
        if native_selection and state["status"] in ("images_selected", "music_search", "music_use_requested"):
            with timed_step(state,path,"music"):
                music_native(phone,state)
        elif state["status"] == "music_use_requested":
            raise Halt("使用音乐的结果待核对，保留原草稿")
        elif state["status"] in ("images_selected","music_search"):
            with timed_step(state, path, "music"):
                state["music_selection"] = music(phone,state)
            checkpoint(state,path,"music_selected")
        if state["status"] in ("music_selected","filling"):
            with timed_step(state, path, "text"):
                fill(phone,state)
            checkpoint(state,path,"filled_verified")
        if state["status"] == "filled_verified":
            if status == "filled_verified":
                if phone.control.native_executable:
                    fill_native(phone, state, verify_only=True)
                else:
                    check_text(phone,state,phone.screen())
            profile_lines = save_draft(phone,state,path)
        verify_draft(phone,state,path,start_lines=profile_lines)


def verify_existing(args: argparse.Namespace) -> None:
    path = Path(args.state).resolve()
    state = json.loads(path.read_text())
    if state["status"] not in ("verified", "saved_unverified", "save_requested", "content_verified"):
        raise Halt("任务未记录为已保存，不能当作现有草稿回查")
    if state["status"] == "verified":
        print("已有有效验收，直接复用，不再次操作手机")
        return
    if state.get("verification_attempts",0) >= 1 and not getattr(args,"retry",False):
        print(json.dumps(dict(status=state["status"],verification="本任务已尝试一次验收，自动停止；需要时明确执行 verify --retry",state=str(path)),ensure_ascii=False))
        return
    ensure_device(state["serial"])
    with Phone(state["serial"], args.interval, path) as phone:
        profile_lines=None
        if not phone.control.native_executable and state["status"] in ("save_requested","saved_unverified") and phone.control.activity()=="com.ss.android.ugc.aweme.shortvideo.ui.VideoRecordNewActivity":
            phone.tap(80,220)
            profile_lines=phone.wait_for("我的订单")
        if getattr(args,"preflight",False):
            phone.preflight(state["account"], state["music"])
        verify_draft(phone, state, path, existing=True,start_lines=profile_lines)


def configure(state: dict) -> None:
    global ADB_PORT
    port = state.get("adb_port",5038)
    if type(port) is not int or not 1024 <= port <= 65535:
        raise Halt("adb_port 必须是 1024 到 65535 的整数")
    ADB_PORT = port
    os.environ["ANDROID_ADB_SERVER_PORT"] = str(port)


def resume(args: argparse.Namespace) -> None:
    path = Path(args.state).resolve()
    state = json.loads(path.read_text())
    configure(state)
    failure = path.with_suffix(".last-failure.json")
    if failure.exists():
        previous = json.loads(failure.read_text())
        if previous.get("repeat_count",0) >= 2 and previous.get("code_sha256") == code_digest() and previous.get("status") == state["status"]:
            raise Halt("同一断点已失败两次；先修根因，不进行第三次相同尝试")
    if state["status"] in ("verified","content_verified"):
        print(json.dumps(dict(status=state["status"],state=str(path),verification=state.get("verification")),ensure_ascii=False))
        return
    if state["status"] == "validated":
        ensure_device(state["serial"])
        stage_images(state,path)
    compose(args)


def code_digest() -> str:
    sources=[Path(__file__),Path(__file__).with_name("douyin_native_control.py"),
             Path(__file__).with_name("douyin_ui_reader.py"),OCR_SOURCE,
             Path(__file__).parent/"android/DraftUiReader.java",Path(__file__).parent/"android/DraftUiReader.json"]
    return hashlib.sha256(b"".join(p.read_bytes() for p in sources)).hexdigest()


def run_config(args: argparse.Namespace) -> None:
    config = json.loads(Path(args.config).read_text())
    required={"run_id","source","serial","account","title","tag","music","cover_text"}
    allowed=required|{"adb_port","title_part","music_artist","music_version","music_fallback","cleanup_authorized","cleanup_keep"}
    if not isinstance(config,dict) or not required <= set(config) or set(config)-allowed:
        raise Halt("任务配置缺少必填字段或含未知字段，请按正式示例填写")
    if config.get("music_fallback","stop") not in ("stop","shortest","shortest-any"):
        raise Halt("未知音乐替代策略")
    if type(config.get("cleanup_authorized",False)) is not bool:
        raise Halt("cleanup_authorized 必须是布尔值")
    if not re.fullmatch(r"[a-z0-9]{8}",config.get("run_id","")):
        raise Halt("配置必须固定 run_id（8 位小写字母数字），用于重复执行时定位同一任务")
    args.state = str(STATE_ROOT / (config["run_id"]+".json"))
    path = Path(args.state)
    if path.exists():
        if getattr(args, "prepare_only", False):
            raise Halt("本次任务已有预检回执，请按原任务继续")
        state = json.loads(path.read_text())
        original = state.get("config_sha256")
        if original != hashlib.sha256(json.dumps(config,sort_keys=True,ensure_ascii=False).encode()).hexdigest():
            raise Halt("同一 run_id 的配置已变化，停止，避免用旧断点执行新任务")
        resume(args)
        return
    config.setdefault("title_part",None)
    config.setdefault("music_artist",None)
    config.setdefault("music_version",None)
    config.setdefault("music_fallback","stop")
    config.setdefault("adb_port",5038)
    configure(config)
    original = json.loads(Path(args.config).read_text())
    config["config_sha256"] = hashlib.sha256(json.dumps(original,sort_keys=True,ensure_ascii=False).encode()).hexdigest()
    config["dry_run"] = False
    # prepare 完成即持久化配置指纹，传图中断也能复用。
    prepare_only = getattr(args, "prepare_only", False)
    prepared = prepare(argparse.Namespace(**config), before_transfer=getattr(args, "before_transfer", None), transfer=not prepare_only)
    args.state = str(prepared)
    if not prepare_only:
        resume(args)


def approve_visual(args: argparse.Namespace) -> None:
    path = Path(args.state).resolve()
    state = json.loads(path.read_text())
    check = state.get("verification",{})
    if state["status"] != "content_verified":
        raise Halt("先完成重开、标题话题及实际页数验收")
    if sha256(Path(check["editor_screenshot"])) != args.screenshot_sha256 or args.screenshot_sha256 != check["editor_sha256"]:
        raise Halt("视觉复核与本次重开截图不匹配")
    check["cover"] = True
    check["music_retained"] = True
    check["visual_review"] = dict(screenshot_sha256=args.screenshot_sha256, time=datetime.now().isoformat())
    checkpoint(state,path,"verified")
    print(json.dumps(dict(status="verified",state=str(path)),ensure_ascii=False))


def cleanup_recipe(args: argparse.Namespace) -> None:
    raise Halt("运行副本不提供独立清理入口，请通过工作台服务完成验收后清理")


def record_execution(args: argparse.Namespace, started: float, started_at: str, failed: bool) -> None:
    if args.action not in ("run", "prepare", "resume", "compose", "verify", "approve-visual"):
        return
    path = Path(args.state) if getattr(args, "state", None) else None
    if path is None or not path.exists():
        return
    state = json.loads(path.read_text())
    if state["status"] == "verified" and args.action != "approve-visual":
        return  # Reusing a completed receipt leaves its original timing intact.
    timing = state.setdefault("timing", {})
    if args.action != "approve-visual":
        timing.setdefault("executions", []).append(dict(action=args.action, started_at=started_at,
            seconds=round(time.monotonic()-started, 3), failed=failed, status=state["status"], code_sha256=code_digest()))
    executions = timing.get("executions", [])
    if not executions:
        return
    finished = datetime.now()
    elapsed = (finished-datetime.fromisoformat(executions[0]["started_at"])).total_seconds()
    phases = {}
    for step in timing.get("steps", []):
        phases[step["phase"]] = round(phases.get(step["phase"], 0)+step["seconds"], 3)
    active = sum(item["seconds"] for item in executions)
    report = dict(status=state["status"], started_at=executions[0]["started_at"], ended_at=finished.isoformat(),
        total_seconds=round(elapsed, 3), execution_seconds=round(active, 3),
        outside_execution_seconds=round(max(0, elapsed-active), 3), phase_seconds=phases,
        connection_and_navigation_seconds=round(max(0, active-sum(phases.values())), 3),
        failed_executions=sum(item["failed"] for item in executions),
        code_changed=len({item["code_sha256"] for item in executions}) > 1,
        uninterrupted=len(executions)==1 and not executions[0]["failed"] and state["status"]=="verified",
        executions=executions)
    save(state, path)
    save(report, path.with_suffix(".timing.json"))


@contextmanager
def execution_timing(args, started, started_at):
    failed = False
    try:
        yield
    except BaseException:
        failed = True
        raise
    finally:
        if getattr(args, "workflow_locked", False):
            record_execution(args, started, started_at, failed)


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="action",required=True)
    first = commands.add_parser("prepare",help="兼容旧入口；新任务优先 run --config")
    for name in ("source","serial","title","music","account","cover-text"):
        first.add_argument("--"+name,required=True)
    first.add_argument("--tag",action="append",required=True)
    first.add_argument("--title-part",action="append")
    first.add_argument("--music-artist")
    first.add_argument("--music-version")
    first.add_argument("--music-fallback",choices=("stop","shortest","shortest-any"),default="stop")
    first.add_argument("--adb-port",type=int,default=5038)
    first.add_argument("--run-id")
    first.add_argument("--dry-run",action="store_true")
    run = commands.add_parser("run",help="唯一整流程入口；固定配置重复运行即续接")
    run.add_argument("--config",required=True)
    run.add_argument("--interval",type=float,default=.3)
    for action in ("resume","status","compose","verify","approve-visual","fit-title","authorize-cleanup","cleanup-recipe","record-cleanup"):
        part = commands.add_parser(action)
        part.add_argument("--state",required=True)
        part.add_argument("--interval",type=float,default=.3)
        if action == "verify":
            part.add_argument("--preflight",action="store_true")
            part.add_argument("--retry",action="store_true",help="仅在用户明确要求重新验收时使用；默认一次失败后不再自动回查")
        if action == "record-cleanup":
            part.add_argument("--request-id",required=True)
        if action == "authorize-cleanup":
            part.add_argument("--source",required=True,help="本轮用户授权的精确源目录")
        if action == "approve-visual":
            part.add_argument("--screenshot-sha256",required=True,help="查看重开截图确认封面及音乐保留后，传该图 SHA-256")
    args = parser.parse_args()
    started, started_at = time.monotonic(), datetime.now().isoformat()
    try:
        if not .3 <= getattr(args,"interval",.3) <= 2:
            raise Halt("点击间隔应为 0.3 到 2 秒")
        STATE_ROOT.mkdir(parents=True,exist_ok=True)
        # 从传图到草稿验收均由同一锁覆盖，不在步骤间允许另一个流程接管设备。
        with (STATE_ROOT/"workflow.lock").open("a") as lock, execution_timing(args, started, started_at):
            try:
                if args.action != "status":
                    fcntl.flock(lock,fcntl.LOCK_EX|fcntl.LOCK_NB)
                    args.workflow_locked = True
            except BlockingIOError as error:
                raise Halt("另一个草稿流程正在执行，不并行控制手机") from error
            if args.action == "run":
                run_config(args)
            elif args.action == "prepare":
                configure(vars(args)); prepare(args)
            else:
                path = Path(args.state).resolve()
                state = json.loads(path.read_text())
                configure(state)
                if args.action == "status":
                    print(json.dumps(dict(state=state,last_failure=json.loads(path.with_suffix(".last-failure.json").read_text()) if path.with_suffix(".last-failure.json").exists() else None),ensure_ascii=False,indent=2))
                elif args.action == "resume":
                    resume(args)
                elif args.action == "verify":
                    verify_existing(args)
                elif args.action == "approve-visual":
                    approve_visual(args)
                elif args.action == "fit-title":
                    if state["status"] in ("verified","content_verified","saved_unverified","save_requested"):
                        raise Halt("草稿已保存，不改写标题或再次保存")
                    original=state.get("title_requested",state["title"])
                    state["title_requested"]=original
                    state["title"]=fit_title(original)
                    if state["status"]=="filling":
                        state["replace_truncated_title"]=True
                    checkpoint(state,path,state["status"],reason="已确认平台20字上限，仅移除标点并保留全部文字")
                    print(state["title"])
                elif args.action == "authorize-cleanup":
                    if state["status"] != "verified" or args.source != state["source"]:
                        raise Halt("清理授权须匹配已验收任务的精确源目录")
                    state["cleanup_authorized"] = True
                    save(state,path)
                    print("已记录本套清理授权；下一步 cleanup-recipe")
                elif args.action == "record-cleanup":
                    if not re.fullmatch(r"[a-f0-9]{16}",args.request_id):
                        raise Halt("清理请求编号格式不符")
                    manifest=ROOT/".echo/cleanup-candidates"/(args.request_id+".json")
                    result=ROOT/".echo/cleanup-requests"/(args.request_id+".json")
                    frozen=json.loads(manifest.read_text());receipt=json.loads(result.read_text())
                    if receipt.get("state") != "succeeded" or receipt.get("manifest_sha256") != frozen.get("manifest_sha256") or [i["path"] for i in frozen["targets"]] != [state["source"]]:
                        raise Halt("受控清理回执未确认本套成功")
                    if Path(state["source"]).exists() or not all(Path(k).is_dir() for k in state.get("cleanup_keep",[])):
                        raise Halt("源目录或保留项与清理结果不符")
                    save(dict(request_id=args.request_id,receipt=receipt,source=state["source"],state_path=str(path)),path.with_suffix(".cleanup-result.json"))
                    print("已绑定受控清理成功回执；原验收回执保持冻结")
                elif args.action == "cleanup-recipe":
                    cleanup_recipe(args)
                else:
                    compose(args)
    except (Halt,RuntimeError,OSError,ValueError,ET.ParseError,subprocess.SubprocessError) as error:
        failure_path = Path(args.state).resolve().with_suffix(".last-failure.json") if hasattr(args,"state") else STATE_ROOT/"prepare-last-failure.json"
        previous = json.loads(failure_path.read_text()) if failure_path.exists() else {}
        state = json.loads(Path(args.state).read_text()) if hasattr(args,"state") and Path(args.state).exists() else {}
        same = previous.get("error") == str(error) and previous.get("status") == state.get("status") and previous.get("code_sha256") == code_digest()
        save(dict(action=args.action,error=str(error),status=state.get("status"),
            time=datetime.now().isoformat(),repeat_count=previous.get("repeat_count",0)+1 if same else 1,
            code_sha256=code_digest(),excluded_routes=["adb-input: INJECT_EVENTS","desktop-scrcpy: noWindowsAvailable","Vision OCR"],
            next="保留当前页面与断点；修根因后 resume；保存结果未知只回查草稿"),failure_path)
        print(f"已停止：{error}；回执 {failure_path}",file=sys.stderr)
        raise SystemExit(2) from error


if __name__ == "__main__":
    main()
