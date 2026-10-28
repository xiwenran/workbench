"""逐事件耐久审计，仅接受明确业务字段；不保存原始异常或网络载荷。"""
import contextvars
from datetime import datetime, timezone
import hashlib
import json
import os
from pathlib import Path
import re
import time
import uuid

ACTIVE = contextvars.ContextVar('product_audit', default=None)
FIELDS = frozenset(('product_id product_record sku_id share_record_id object_id source_version '
    'asset_id image_id seller_id sha256 link_sha256 reference_sha256 width height bytes count '
    'cache_hit cache_age_seconds reason_code stage attempt duration_ms wait_seconds kind name '
    'section commit_mode completed total reused uploaded failed pending status resume_at '
    'run_id shop_key shop_name window_id command operation_id result_code fingerprint record_id table_id action netdisk_object_id size cache reason '
    'read_interval_seconds upload_interval_seconds write_interval_seconds max_continuous_seconds max_products_per_window cooldown_seconds').split())


def sync_directory(directory):
    if os.name != 'posix':
        raise RuntimeError('当前系统的商品控制目录耐久写入尚未验收，未启动远端步骤')
    fd = os.open(directory, os.O_RDONLY | getattr(os, 'O_DIRECTORY', 0) | getattr(os, 'O_NOFOLLOW', 0))
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def safe_fields(data):
    result = {}
    for key, value in data.items():
        if key not in FIELDS:
            continue
        if value is None or isinstance(value, (bool, int)):
            result[key] = value
        elif isinstance(value, float):
            if not __import__('math').isfinite(value):
                raise ValueError('审计数字无效')
            result[key] = value
        elif isinstance(value, str):
            if len(value) > 512 or re.search(r'[\x00-\x1f]|://|(?:token|password|cookie|authorization|提取码)\s*[:=]', value, re.I):
                raise ValueError('审计字段含不支持或敏感内容')
            result[key] = value
        else:
            raise ValueError('审计字段类型无效')
    return result


def public_event(event, data):
    if not isinstance(event, str) or not re.fullmatch(r'[a-z][a-z0-9_]{0,95}', event):
        raise ValueError('审计事件名称无效')
    return {'event': event, **safe_fields(data)}


class AuditLog:
    def __init__(self, root, identity, clock=time.time):
        self.clock = clock
        self.run_id = uuid.uuid4().hex
        self.identity = safe_fields(identity)
        self.root = Path(root) / self.run_id
        self.root.mkdir(parents=True, mode=0o700, exist_ok=False)
        self.path = self.root / 'events.jsonl'
        self.stream = os.fdopen(os.open(self.path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), 'w', encoding='utf-8')
        for directory in (self.root, self.root.parent, self.root.parent.parent, self.root.parent.parent.parent):
            sync_directory(directory)
        self.counts = {}
        self.started = clock()
        self.sequence = 0
        self.closed = False

    def record(self, event, **data):
        payload = public_event(event, data)
        self.sequence += 1
        row = {**self.identity, **payload, 'run_id': self.run_id, 'sequence': self.sequence,
               'at': datetime.fromtimestamp(self.clock(), timezone.utc).isoformat()}
        self.stream.write(json.dumps(row, ensure_ascii=False, allow_nan=False) + '\n')
        self.stream.flush()
        os.fsync(self.stream.fileno())
        self.counts[event] = self.counts.get(event, 0) + 1
        return payload

    def close(self, status):
        if self.closed:
            return
        self.record('run_finished', status=status, duration_ms=round((self.clock() - self.started) * 1000))
        summary = {'run_id': self.run_id, 'status': status, 'identity': self.identity,
                   'events': self.sequence, 'counts': self.counts,
                   'duration_ms': round((self.clock() - self.started) * 1000)}
        path = self.root / 'summary.json'
        with os.fdopen(os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), 'w', encoding='utf-8') as target:
            json.dump(summary, target, ensure_ascii=False, indent=2)
            target.flush()
            os.fsync(target.fileno())
        labels = {'run_started': '运行开始', 'run_finished': '运行结束', 'policy_loaded': '本轮节奏参数', 'operation_intent': '远端步骤准备',
                  'operation_complete': '远端步骤完成', 'operation_failed': '远端步骤失败',
                  'operation_wait': '节奏等待', 'control_stopped': '连续预算停止', 'safety_stopped': '异常待核对',
                  'material_reuse_verified': '平台图片复用已核验'}
        lines = ['# 商品任务日志摘要', '', '运行编号：' + self.run_id,
                 '店铺：' + str(self.identity.get('shop_name', self.identity.get('shop_key', '未登记'))),
                 '商品记录：' + str(self.identity.get('product_record', '未登记')),
                 '状态：' + ('完成' if status == 'complete' else '已停止，保留断点'),
                 '耗时：' + str(summary['duration_ms']) + ' 毫秒', '', '## 事件统计', '']
        lines += ['- ' + labels.get(event, event) + '：' + str(count) for event, count in self.counts.items()]
        lines += ['', '逐步时间、资源编号、摘要、缓存依据与等待情况见同目录 events.jsonl。',
                  '本摘要不代替商品后台、原商品断点或上传结果核验。', '']
        with os.fdopen(os.open(self.root / 'summary.md', os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), 'w', encoding='utf-8') as target:
            target.write('\n'.join(lines));target.flush();os.fsync(target.fileno())
        sync_directory(self.root)
        self.stream.close()
        self.closed = True


def record(event, **data):
    payload = public_event(event, data)
    active = ACTIVE.get()
    if active is not None:
        active.record(event, **data)
    return payload


def reference_hash(value):
    return hashlib.sha256(str(value).encode('utf-8')).hexdigest()
