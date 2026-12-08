"""规范值、内容指纹和本机持久化；不包含平台操作。"""
from decimal import Decimal, InvalidOperation
import hashlib
import json
import os
from pathlib import Path
import time
import uuid


def money(value):
    if value is None or isinstance(value, bool) or str(value).strip() == '':
        raise ValueError('价格必须明确提供')
    try:
        amount = Decimal(str(value))
        if not amount.is_finite() or amount <= 0 or amount != amount.quantize(Decimal('.01')):
            raise ValueError('价格必须为正数，最多两位小数')
        return format(amount, '.2f')
    except InvalidOperation as error:
        raise ValueError('价格格式不正确') from error


def digest_file(path):
    h = hashlib.sha256()
    with Path(path).open('rb') as source:
        for block in iter(lambda: source.read(1024 * 1024), b''): h.update(block)
    return h.hexdigest()


def canonical(data):
    return json.dumps(data, ensure_ascii=False, sort_keys=True, separators=(',', ':'), allow_nan=False)


def selected_values(data, sections, images=digest_file):
    values = {}
    for section in sections:
        if section in ('main', 'detail'):
            key = 'main' if section == 'main' else 'details'
            values[section] = [images(p) for p in data[key]]
        elif section == 'price':
            values[section] = {s['record_id']: money(s['price']) for s in data['skus']}
        elif section == 'delivery':
            values[section] = {s['record_id']: {k:s[k] for k in ('link','note')} for s in data['skus']}
        elif section == 'order':
            values[section] = data['order']
        elif section == 'name':
            values[section] = {s['record_id']:s['name'] for s in data['skus']}
        elif section == 'specs':
            values[section] = {s['record_id']: {'name':s['name'],'image':images(s['image'])} for s in data['skus']}
        else:
            raise ValueError('未知修改项：' + section)
    return values


def fingerprints(data, sections):
    return {k:hashlib.sha256(canonical(v).encode()).hexdigest()
            for k,v in selected_values(data, sections).items()}


def atomic_json(path, data):
    path = Path(path); path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_name(path.name + '.' + uuid.uuid4().hex + '.pending')
    with temporary.open('x', encoding='utf-8') as stream:
        stream.write(json.dumps(data, ensure_ascii=False, indent=2, allow_nan=False))
        stream.flush(); os.fsync(stream.fileno())
    os.replace(temporary, path)


def assert_no_terminal(config, root):
    """兼容旧入口：正式商品存在时不允许回退到草稿工作流。"""
    candidates=[config]
    sibling=Path(root)/'optimized-config.json'
    if sibling.exists():
        other=json.loads(sibling.read_text(encoding='utf-8'))
        if other.get('product_record')==config.get('product_record'): candidates.append(other)
    state=Path(config['submission_state_path']) if config.get('submission_state_path') else None
    if state is not None and not state.is_absolute(): state=Path(root)/state
    if state is not None and state.exists():
        terminal=json.loads(state.read_text(encoding='utf-8'))
        if terminal.get('submitted') and (not config.get('draft_id') or terminal.get('draft_id')==config.get('draft_id')):
            raise RuntimeError('已有正式提交终态；旧草稿入口已拒绝，请使用 product_updates.py 分项入口')
    if any(c.get('product_id') or c.get('submitted_product_id') or c.get('submitted') for c in candidates):
        raise RuntimeError('已有正式商品；拒绝旧草稿状态倒退，请使用 product_updates.py 分项入口')


class ProductLock:
    """OS 持有锁；锁文件永久保留，进程结束由 OS 释放，不依据 PID/超时抢锁。"""
    def __init__(self, root, shop, product, wait_seconds=0):
        key = hashlib.sha256(canonical([shop, product]).encode()).hexdigest()
        self.path = Path(root) / (key + '.lock')
        self.wait_seconds = max(0.0, float(wait_seconds or 0))

    def __enter__(self):
        self.path.parent.mkdir(parents=True, exist_ok=True)
        self.stream = self.path.open('a+b')
        deadline = time.monotonic() + self.wait_seconds
        while True:
            try:
                if os.name == 'nt':
                    import msvcrt
                    self.stream.seek(0)
                    if not self.stream.read(1): self.stream.write(b'0'); self.stream.flush()
                    self.stream.seek(0); msvcrt.locking(self.stream.fileno(), msvcrt.LK_NBLCK, 1)
                else:
                    import fcntl
                    fcntl.flock(self.stream, fcntl.LOCK_EX | fcntl.LOCK_NB)
                return self
            except OSError as error:
                if time.monotonic() < deadline:
                    time.sleep(0.2)
                    continue
                self.stream.close()
                raise RuntimeError('同机该店铺商品已有执行任务；不抢占占用锁') from error

    def __exit__(self, *args):
        if os.name == 'nt':
            import msvcrt
            self.stream.seek(0); msvcrt.locking(self.stream.fileno(), msvcrt.LK_UNLCK, 1)
        else:
            import fcntl
            fcntl.flock(self.stream, fcntl.LOCK_UN)
        self.stream.close()
