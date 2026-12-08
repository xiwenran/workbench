"""同店互斥锁、脱敏审计日志、原子落盘与安全归档。"""
from datetime import datetime, timezone
import hashlib
import json
import math
import os
from pathlib import Path
import re
import shutil
import time
import uuid

MIN_READ_INTERVAL_SECONDS = 2.0

AUDIT_FIELDS = frozenset((
    'shop_key', 'shop_name', 'window_id', 'command', 'run_id', 'module',
    'stage', 'status', 'reason', 'reason_code', 'range_preset',
    'start_date', 'end_date', 'archive_month', 'file_name', 'bytes',
    'sha256', 'count', 'attempt', 'duration_ms', 'wait_seconds',
    'url_path', 'verify_waited_seconds', 'download_mode',
))

SENSITIVE_RE = re.compile(
    r'[\x00-\x1f]|://|(?:token|password|cookie|authorization|secret|提取码)\s*[:=]',
    re.IGNORECASE,
)


def canonical(data):
    return json.dumps(data, ensure_ascii=False, sort_keys=True, separators=(',', ':'), allow_nan=False)


def digest_file(path):
    hasher = hashlib.sha256()
    with Path(path).open('rb') as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b''):
            hasher.update(chunk)
    return hasher.hexdigest()


def safe_filename(text, fallback='shop'):
    cleaned = re.sub(r'[\\/:*?"<>|\x00-\x1f]+', '_', str(text or '').strip())
    cleaned = re.sub(r'\s+', '_', cleaned).strip('._')
    return cleaned[:64] or fallback


def atomic_json(path, data):
    target = Path(path)
    target.parent.mkdir(parents=True, exist_ok=True)
    tmp = target.with_name(f'{target.name}.{uuid.uuid4().hex}.pending')
    with tmp.open('x', encoding='utf-8') as stream:
        stream.write(json.dumps(data, ensure_ascii=False, indent=2, allow_nan=False))
        stream.flush()
        os.fsync(stream.fileno())
    os.replace(tmp, target)


def sync_directory(directory):
    if os.name != 'posix':
        return
    fd = os.open(directory, os.O_RDONLY | getattr(os, 'O_DIRECTORY', 0) | getattr(os, 'O_NOFOLLOW', 0))
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def copy_archive_file(source, destination_dir, filename):
    """将下载产物安全归档到目标目录；若重名且内容不同则追加短哈希避免覆盖。"""
    src = Path(source)
    if not src.is_file():
        raise FileNotFoundError(f'归档源文件不存在：{src}')
    dest_dir = Path(destination_dir).expanduser().resolve()
    dest_dir.mkdir(parents=True, exist_ok=True)
    src_sha = digest_file(src)
    candidate = dest_dir / safe_filename(filename, fallback=src.name)
    if candidate.exists():
        if digest_file(candidate) == src_sha:
            return {'path': str(candidate), 'sha256': src_sha, 'bytes': candidate.stat().st_size, 'deduplicated': True}
        candidate = dest_dir / f'{candidate.stem}_{src_sha[:8]}{candidate.suffix}'
    tmp = candidate.with_name(f'{candidate.name}.{uuid.uuid4().hex}.pending')
    shutil.copy2(src, tmp)
    os.replace(tmp, candidate)
    return {'path': str(candidate), 'sha256': src_sha, 'bytes': candidate.stat().st_size, 'deduplicated': False}


class ShopLock:
    """与商品上传包同口径的 OS 级同店互斥锁，防止同店并发冲突。"""

    def __init__(self, workdir, shop_name, scope='__shop_control__'):
        if not isinstance(shop_name, str) or not shop_name.strip():
            raise ValueError('同店锁需要明确的 shop_name')
        key = hashlib.sha256(canonical([shop_name, scope]).encode('utf-8')).hexdigest()
        self.path = Path(workdir) / 'runs' / 'locks' / f'{key}.lock'
        self.stream = None

    def __enter__(self):
        self.path.parent.mkdir(parents=True, exist_ok=True)
        self.stream = self.path.open('a+b')
        try:
            if os.name == 'nt':
                import msvcrt
                self.stream.seek(0)
                if not self.stream.read(1):
                    self.stream.write(b'0')
                    self.stream.flush()
                self.stream.seek(0)
                msvcrt.locking(self.stream.fileno(), msvcrt.LK_NBLCK, 1)
            else:
                import fcntl
                fcntl.flock(self.stream, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError as error:
            self.stream.close()
            self.stream = None
            raise RuntimeError('该店铺当前已有其他运行任务（如商品上架或导出），已停止以避免冲突') from error
        return self

    def __exit__(self, *args):
        if self.stream is None:
            return
        try:
            if os.name == 'nt':
                import msvcrt
                self.stream.seek(0)
                msvcrt.locking(self.stream.fileno(), msvcrt.LK_UNLCK, 1)
            else:
                import fcntl
                fcntl.flock(self.stream, fcntl.LOCK_UN)
        finally:
            self.stream.close()
            self.stream = None


def safe_audit_fields(data):
    cleaned = {}
    for key, value in data.items():
        if key not in AUDIT_FIELDS:
            continue
        if value is None or isinstance(value, (bool, int)):
            cleaned[key] = value
        elif isinstance(value, float):
            if not math.isfinite(value):
                raise ValueError('审计字段数值无效')
            cleaned[key] = round(value, 3)
        elif isinstance(value, str):
            if len(value) > 512 or SENSITIVE_RE.search(value):
                raise ValueError(f'审计字段包含不支持或敏感内容：{key}')
            cleaned[key] = value
        else:
            raise ValueError(f'审计字段类型不支持：{key}')
    return cleaned


class OpsAuditLog:
    """逐事件落盘的脱敏审计日志。"""

    def __init__(self, workdir, identity, clock=time.time):
        self.clock = clock
        self.run_id = uuid.uuid4().hex[:16]
        self.identity = safe_audit_fields(identity)
        self.root = Path(workdir) / 'runs' / 'audit' / self.run_id
        self.root.mkdir(parents=True, mode=0o700, exist_ok=False)
        self.events_path = self.root / 'events.jsonl'
        self.stream = os.fdopen(
            os.open(self.events_path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600),
            'w',
            encoding='utf-8',
        )
        self.counts = {}
        self.started = clock()
        self.sequence = 0
        self.closed = False

    def record(self, event, **data):
        if not isinstance(event, str) or not re.fullmatch(r'[a-z][a-z0-9_]{0,95}', event):
            raise ValueError(f'无效的审计事件名：{event}')
        payload = {'event': event, **safe_audit_fields(data)}
        self.sequence += 1
        row = {
            **self.identity,
            **payload,
            'run_id': self.run_id,
            'sequence': self.sequence,
            'at': datetime.fromtimestamp(self.clock(), timezone.utc).isoformat(),
        }
        self.stream.write(json.dumps(row, ensure_ascii=False, allow_nan=False) + '\n')
        self.stream.flush()
        os.fsync(self.stream.fileno())
        self.counts[event] = self.counts.get(event, 0) + 1
        return payload

    def close(self, status):
        if self.closed:
            return
        duration_ms = round((self.clock() - self.started) * 1000)
        self.record('run_finished', status=status, duration_ms=duration_ms)
        summary = {
            'run_id': self.run_id,
            'status': status,
            'identity': self.identity,
            'events': self.sequence,
            'counts': self.counts,
            'duration_ms': duration_ms,
        }
        atomic_json(self.root / 'summary.json', summary)
        lines = [
            '# 千帆店铺运营任务日志摘要',
            '',
            f'运行编号：{self.run_id}',
            f'店铺：{self.identity.get("shop_name", "未登记")}',
            f'命令：{self.identity.get("command", "未知")}',
            f'状态：{status}',
            f'耗时：{duration_ms} 毫秒',
            '',
            '## 事件统计',
            '',
            *[f'- {event}：{count}' for event, count in self.counts.items()],
            '',
        ]
        (self.root / 'summary.md').write_text('\n'.join(lines), encoding='utf-8')
        sync_directory(self.root)
        self.stream.close()
        self.closed = True


class ReadPacer:
    """只读操作节奏控制器，保证连续页面动作之间留出自然间隔。"""

    def __init__(self, interval_seconds=MIN_READ_INTERVAL_SECONDS, clock=time.monotonic, sleep=time.sleep):
        value = float(interval_seconds)
        if not math.isfinite(value) or value < MIN_READ_INTERVAL_SECONDS:
            raise ValueError(f'只读节奏间隔不得小于 {MIN_READ_INTERVAL_SECONDS} 秒')
        self.interval = value
        self.clock = clock
        self.sleep = sleep
        self.last_at = None

    def wait(self, audit=None, stage='read'):
        now = self.clock()
        if self.last_at is not None:
            remaining = self.interval - (now - self.last_at)
            if remaining > 0:
                if audit is not None:
                    audit.record('read_wait', stage=stage, wait_seconds=round(remaining, 3))
                self.sleep(remaining)
        self.last_at = self.clock()
