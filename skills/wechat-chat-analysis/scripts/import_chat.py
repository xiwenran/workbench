#!/usr/bin/env python3
"""Import explicitly supplied WeChat TXT/ZIP as inert, traceable local text."""

from __future__ import annotations

import argparse
import hashlib
import io
import json
import os
from pathlib import Path, PurePosixPath
import stat
import sys
import zipfile

MAX_INPUT = 64 * 1024 * 1024
MAX_TEXT = 16 * 1024 * 1024
MAX_EXPANDED = 128 * 1024 * 1024
MAX_MEMBERS = 1000


class ImportFailure(ValueError):
    pass


def decode_text(data: bytes) -> tuple[str, str]:
    if data.startswith((b"\xff\xfe", b"\xfe\xff")):
        encodings = ["utf-16"]
    else:
        encodings = ["utf-8-sig", "gb18030"]
    for encoding in encodings:
        try:
            value = data.decode(encoding)
        except UnicodeDecodeError:
            continue
        if "\x00" in value or any(ord(c) < 32 and c not in "\n\r\t" for c in value):
            raise ImportFailure("文件含二进制控制字符，无法作为聊天文本导入")
        return value, encoding
    raise ImportFailure("无法识别文本编码，请提供 UTF-8 或 UTF-16 文本")


def read_limited(stream, limit: int) -> bytes:
    data = stream.read(limit + 1)
    if len(data) > limit:
        raise ImportFailure("文本超过单文件大小上限")
    return data


def load_sources(source: Path, payload: bytes) -> tuple[list[dict], int]:
    if source.suffix.lower() == ".txt":
        data = read_limited(io.BytesIO(payload), MAX_TEXT)
        text, encoding = decode_text(data)
        return [{"member": source.name, "text": text, "encoding": encoding,
                 "source_text_sha256": hashlib.sha256(data).hexdigest()}], 0
    if source.suffix.lower() != ".zip":
        raise ImportFailure("仅支持手动提供的 ZIP 或 TXT 文件")
    sources = []
    skipped = 0
    with zipfile.ZipFile(io.BytesIO(payload)) as archive:
        members = archive.infolist()
        if len(members) > MAX_MEMBERS:
            raise ImportFailure("ZIP 成员数量超过上限")
        expanded = 0
        names = set()
        for info in members:
            name = info.filename.replace("\\", "/")
            path = PurePosixPath(name)
            if path.is_absolute() or ".." in path.parts or ":" in name or "\x00" in name:
                raise ImportFailure("ZIP 包含不安全的成员路径")
            normalized = str(path).casefold()
            if normalized in names:
                raise ImportFailure("ZIP 包含重复成员名")
            names.add(normalized)
            mode = info.external_attr >> 16
            if stat.S_ISLNK(mode) or (stat.S_IFMT(mode) not in (0, stat.S_IFREG, stat.S_IFDIR)):
                raise ImportFailure("ZIP 包含链接或特殊文件")
            if info.flag_bits & 1:
                raise ImportFailure("不支持加密 ZIP")
            expanded += info.file_size
            if expanded > MAX_EXPANDED:
                raise ImportFailure("ZIP 解压后的总大小超过上限")
            if info.is_dir():
                continue
            if path.suffix.lower() != ".txt":
                skipped += 1
                continue
            if info.file_size > MAX_TEXT:
                raise ImportFailure("ZIP 内文本超过单文件大小上限")
            with archive.open(info) as stream:
                data = read_limited(stream, MAX_TEXT)
            text, encoding = decode_text(data)
            sources.append({"member": name, "text": text, "encoding": encoding,
                            "source_text_sha256": hashlib.sha256(data).hexdigest()})
    if not sources:
        raise ImportFailure("ZIP 中没有可分析的 TXT；未把附件当作聊天正文")
    return sources, skipped


def ingest(input_path: Path, output: Path, expected_sha256: str | None = None) -> dict:
    if input_path.is_symlink() or not input_path.is_file():
        raise ImportFailure("输入必须是用户提供的普通文件，不能是目录或符号链接")
    source = input_path.resolve(strict=True)
    if source.stat().st_size > MAX_INPUT:
        raise ImportFailure("输入超过 64 MiB 上限")
    sensitive = {".ssh", "credentials", "secrets"}
    if any(p.lower() in sensitive for p in source.parts) or source.name.startswith(".env"):
        raise ImportFailure("受保护配置不能作为聊天材料导入")
    if output.exists() or output.is_symlink():
        raise ImportFailure("输出目录已存在，请使用本轮独立目录以免覆盖")
    descriptor = os.open(source, os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0))
    with os.fdopen(descriptor, "rb") as stream:
        if not stat.S_ISREG(os.fstat(stream.fileno()).st_mode):
            raise ImportFailure("输入不是普通文件")
        payload = stream.read(MAX_INPUT + 1)
    if len(payload) > MAX_INPUT:
        raise ImportFailure("输入超过 64 MiB 上限")
    digest = hashlib.sha256(payload).hexdigest()
    if expected_sha256 is not None:
        if len(expected_sha256) != 64 or any(c not in "0123456789abcdef" for c in expected_sha256):
            raise ImportFailure("预期摘要格式不正确")
        if digest != expected_sha256:
            raise ImportFailure("文件与接收时的摘要不一致，已停止导入")
    sources, skipped = load_sources(source, payload)
    if not any(item["text"].strip() for item in sources):
        raise ImportFailure("聊天文本为空")
    # All archive validation happens before any output directory is created.
    output.mkdir(parents=True, exist_ok=False, mode=0o700)
    entries = []
    for index, item in enumerate(sources, 1):
        name = f"source-{index:03d}.txt"
        payload = item["text"].encode("utf-8")
        target = output / name
        with target.open("xb") as f:
            os.fchmod(f.fileno(), 0o600)
            f.write(payload)
        entries.append({"file": name, "original_member": item["member"],
                        "original_encoding": item["encoding"],
                        "original_text_sha256": item["source_text_sha256"],
                        "utf8_sha256": hashlib.sha256(payload).hexdigest(),
                        "lines": len(item["text"].splitlines())})
    manifest = {"schema_version": 1, "source_name": source.name,
                "source_sha256": digest, "sources": entries,
                "skipped_attachments": skipped, "identity": "unconfirmed",
                "message_count": None,
                "warnings": ["未自动推断说话人、时间或消息条数；需结合原文确认本人身份"]}
    with (output / "manifest.json").open("x", encoding="utf-8") as f:
        os.fchmod(f.fileno(), 0o600)
        json.dump(manifest, f, ensure_ascii=False, indent=2)
        f.write("\n")
    return {"manifest": str((output / "manifest.json").resolve()),
            "text_files": len(entries), "lines": sum(e["lines"] for e in entries),
            "skipped_attachments": skipped}


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--input", required=True, type=Path)
    parser.add_argument("--output", required=True, type=Path)
    parser.add_argument("--expected-sha256")
    args = parser.parse_args()
    try:
        result = ingest(args.input.expanduser(), args.output.expanduser(), args.expected_sha256)
    except (ImportFailure, OSError, zipfile.BadZipFile, RuntimeError, UnicodeError) as error:
        print(json.dumps({"status": "error", "reason": str(error)}, ensure_ascii=False), file=sys.stderr)
        return 1
    print(json.dumps({"status": "ok", **result}, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
