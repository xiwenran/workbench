"""同一显式工作目录内的同店串行、连续预算和远端步骤节奏。"""
from contextlib import contextmanager
import contextvars
import hashlib
import json
import math
from pathlib import Path
import re
import time
import uuid
from audit_log import AuditLog, ACTIVE as ACTIVE_AUDIT, record, sync_directory
from product_state import ProductLock, atomic_json

ACTIVE = contextvars.ContextVar('product_control', default=None)
DEFAULT_POLICY = {'read_interval_seconds': 2, 'upload_interval_seconds': 30, 'write_interval_seconds': 30,
                  'max_continuous_seconds': 1200, 'max_products_per_window': 3, 'cooldown_seconds': 600}


class ControlStop(RuntimeError):
    def __init__(self, code):
        self.code = code
        super().__init__('商品任务已停止：' + code + '。请查看控制状态与日志，不自动重试')


def scope_key(config):
    value = config.get('shop_name')
    if not isinstance(value, str) or not value.strip():
        raise ValueError('同店控制需要明确店铺名称')
    return hashlib.sha256(value.encode()).hexdigest()


def state_file(root, config):
    return Path(root) / 'runs' / 'controls' / (scope_key(config) + '.json')


def runtime_source_version():
    digest = hashlib.sha256()
    for file in sorted(Path(__file__).resolve().parent.glob('*.py')):
        digest.update(file.name.encode());digest.update(b'\0');digest.update(file.read_bytes())
    return digest.hexdigest()


def durable_state(file, state):
    atomic_json(file, state)
    for directory in (file.parent, file.parent.parent, file.parent.parent.parent):
        sync_directory(directory)


def load_state(file):
    if file.is_symlink() or file.exists() and file.stat().st_nlink != 1:
        raise RuntimeError('商品控制文件包含链接')
    if not file.exists():
        return {'version': 1, 'last_steps': {}, 'products': []}
    if file.stat().st_size > 100_000:
        raise RuntimeError('商品控制记录超过范围')
    state = json.loads(file.read_text(encoding='utf-8'))
    if (not isinstance(state, dict) or state.get('version') != 1
            or not isinstance(state.get('last_steps'), dict) or not isinstance(state.get('products'), list)):
        raise RuntimeError('商品控制记录无效，保留现场')
    return state


def control_status(root, config):
    with ProductLock(Path(root) / 'runs' / 'locks', config['shop_name'], '__shop_control__'):
        state = load_state(state_file(root, config))
        digest = hashlib.sha256(json.dumps(state, sort_keys=True, separators=(',', ':')).encode()).hexdigest()
        return {'status': 'stopped' if state.get('pending') or state.get('safety_stop') else 'recorded',
                'state': state, 'digest': digest}


def acknowledge_stop(root, config, digest, reason):
    if not isinstance(reason, str) or not reason.strip() or len(reason) > 240:
        raise ValueError('解除停机需要明确人工核对说明')
    with ProductLock(Path(root) / 'runs' / 'locks', config['shop_name'], '__shop_control__'):
        file = state_file(root, config)
        state = load_state(file)
        actual = hashlib.sha256(json.dumps(state, sort_keys=True, separators=(',', ':')).encode()).hexdigest()
        if digest != actual:
            raise ValueError('停机状态已变化，请重新核对')
        audit = AuditLog(Path(root) / 'runs' / 'audit', {'shop_key': scope_key(config),
                         'product_record': str(config['product_record']), 'command': 'acknowledge-stop'})
        try:
            audit.record('acknowledgement_intent', reference_sha256=hashlib.sha256(reason.encode()).hexdigest(), reason_code='human-reviewed')
            state.pop('pending', None)
            state.pop('safety_stop', None)
            state['acknowledgement'] = {'at': time.time(), 'reason_sha256': hashlib.sha256(reason.encode()).hexdigest()}
            durable_state(file, state)
            audit.close('complete')
        except BaseException:
            audit.close('stopped')
            raise
    return {'status': 'acknowledged', 'original_product_checkpoints_preserved': True,
            'cooldown_preserved': True}


class ProductRun:
    def __init__(self, config, root, command, recovery=False, allow_result_writeback=False, clock=time.time, sleep=time.sleep):
        self.config, self.root, self.command, self.recovery = config, Path(root), command, recovery
        self.clock, self.sleep = clock, sleep
        self.allow_result_writeback = bool(recovery and allow_result_writeback)
        self.policy = dict(DEFAULT_POLICY)
        overrides = config.get('operation_policy', {})
        if not isinstance(overrides, dict) or set(overrides) - set(self.policy):
            raise ValueError('商品节奏参数无效')
        for key, value in overrides.items():
            if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value) or value <= 0:
                raise ValueError('商品节奏参数须为有限正数')
            if key == 'max_products_per_window' and (not isinstance(value, int) or value > 100):
                raise ValueError('商品批次数量无效')
            if ((key in ('max_products_per_window', 'max_continuous_seconds') and value > DEFAULT_POLICY[key])
                    or key not in ('max_products_per_window', 'max_continuous_seconds') and value < DEFAULT_POLICY[key]):
                raise ValueError('商品节奏只能收紧，不能缩短间隔或扩大连续预算')
            self.policy[key] = value
        self.product = str(config['product_record'])
        self.depth = 0
        self.executed_steps = 0
        self.waited_seconds = 0
        self.file = state_file(root, config)

    def __enter__(self):
        self.lock = ProductLock(self.root / 'runs' / 'locks', self.config['shop_name'], '__shop_control__')
        self.lock.__enter__()
        try:
            self.state = load_state(self.file)
            self.audit = AuditLog(self.root / 'runs' / 'audit', {'shop_key': scope_key(self.config),
                'shop_name': self.config['shop_name'], 'window_id': self.config.get('window_id'),
                'product_record': self.product, 'command': self.command,
                'source_version': runtime_source_version()}, self.clock)
            self.audit_token = ACTIVE_AUDIT.set(self.audit)
            self.token = ACTIVE.set(self)
            record('run_started', stage='preparing')
            record('policy_loaded', **self.policy)
            return self
        except BaseException:
            self.lock.__exit__(None, None, None)
            raise

    def __exit__(self, kind, error, traceback):
        try:
            if error and not isinstance(error, ControlStop) and self.executed_steps:
                self.state['safety_stop'] = ('platform-review-required'
                    if re.search(r'验证码|安全验证|滑块|登录失效|账号受限|频繁|captcha', str(error), re.I)
                    else 'task-needs-review')
                self.save()
                record('safety_stopped', reason_code=self.state['safety_stop'])
            self.audit.close('stopped' if error else 'complete')
        finally:
            ACTIVE.reset(self.token)
            ACTIVE_AUDIT.reset(self.audit_token)
            self.lock.__exit__(kind, error, traceback)

    def save(self):
        durable_state(self.file, self.state)

    def gate(self, kind, recovery, service='qianfan'):
        now = self.clock()
        recovery = kind == 'read' and (recovery or self.recovery)
        if not recovery and (self.state.get('pending') or self.state.get('safety_stop')):
            raise ControlStop('previous-result-needs-review')
        if not recovery and now < self.state.get('last_activity', now):
            raise ControlStop('clock-changed')
        if not recovery and service == 'qianfan':
            until = self.state.get('blocked_until', 0)
            if now < until:
                record('control_stopped', reason_code='cooldown', resume_at=until)
                raise ControlStop('cooldown')
            last = self.state.get('qianfan_last_activity')
            if last is not None and now < last:
                raise ControlStop('clock-changed')
            if last is None or now - last >= self.policy['cooldown_seconds']:
                self.state.update(window_start=now, products=[], attempts={}, qianfan_active_seconds=0)
            active = self.state.get('qianfan_active_seconds', 0)
            if isinstance(active, bool) or not isinstance(active, (int, float)) or not math.isfinite(active) or active < 0:
                raise ValueError('千帆实际操作时长无效')
            if (active >= self.policy['max_continuous_seconds']
                    or self.product not in self.state['products'] and len(self.state['products']) >= self.policy['max_products_per_window']):
                self.state['blocked_until'] = now + self.policy['cooldown_seconds']
                self.save()
                record('control_stopped', reason_code='continuous-budget', resume_at=self.state['blocked_until'])
                raise ControlStop('continuous-budget')
        bucket = ('read' if kind == 'read' else 'mutation') if service == 'qianfan' else service + ':' + ('read' if kind == 'read' else 'mutation')
        interval = self.policy[('write' if kind == 'writeback' else kind) + '_interval_seconds']
        delay = max(0, interval - (now - self.state['last_steps'].get(bucket, -1e20)))
        if delay:
            record('operation_wait', kind=kind, wait_seconds=delay)
            self.sleep(delay)
            self.waited_seconds += delay
        if service == 'qianfan' and not recovery and self.product not in self.state['products']:
            self.state['products'].append(self.product)
        self.state['last_activity'] = self.clock()
        self.state['last_steps'][bucket] = self.clock()
        if service == 'qianfan' and not recovery:
            self.state['qianfan_last_activity'] = self.clock()
        self.save()

    @contextmanager
    def operation(self, kind, name, recovery=False, service='qianfan', **fields):
        if service not in ('qianfan', 'lark'):
            raise ValueError('远端服务类型无效')
        if kind not in ('read', 'upload', 'write', 'writeback') or recovery and kind != 'read':
            raise ValueError('商品步骤类型无效')
        if self.recovery and kind != 'read' and not (kind == 'writeback' and self.allow_result_writeback):
            raise ControlStop('recovery-is-readonly')
        prior_depth = self.depth
        prior_kind = getattr(self, 'active_kind', None)
        prior_service = getattr(self, 'active_service', None)
        if prior_depth and kind != 'read':
            raise RuntimeError('嵌套远端写入必须拆为独立受控步骤')
        if prior_depth and self.state.get('pending', {}).get('run_id') == self.audit.run_id:
            recovery = True
        self.gate(kind, recovery, service)
        operation_id = uuid.uuid4().hex
        started = self.clock()
        waited_before = self.waited_seconds
        attempt_key = hashlib.sha256(json.dumps([self.product, kind, name]).encode()).hexdigest()
        attempts = self.state.setdefault('attempts', {})
        attempts[attempt_key] = attempts.get(attempt_key, 0) + 1
        self.save()
        record('operation_intent', kind=kind, name=name, operation_id=operation_id,
               **{**fields, 'attempt': attempts[attempt_key]})
        prior_pending = self.state.get('pending')
        if kind != 'read':
            self.state['pending'] = {'kind': kind, 'name': name, 'product_record': self.product,
                                     'run_id': self.audit.run_id, 'at': self.clock()}
            self.save()
        self.depth, self.active_kind, self.active_service = prior_depth + 1, kind, service
        self.executed_steps += 1
        try:
            yield
        except BaseException as error:
            if re.search(r'验证码|安全验证|滑块|登录失效|账号受限|频繁|captcha', str(error), re.I):
                self.state['safety_stop'] = 'platform-review-required'
            self.state['last_activity'] = self.clock()
            self.account_step(kind, service, recovery, started, waited_before, prior_depth, prior_service)
            self.save()
            record('operation_failed', kind=kind, name=name, operation_id=operation_id,
                   reason_code='result-unknown' if kind != 'read' else 'read-failed',
                   duration_ms=round((self.clock() - started) * 1000))
            raise
        else:
            if kind != 'read':
                if prior_pending is None:
                    self.state.pop('pending', None)
                else:
                    self.state['pending'] = prior_pending
            self.state['last_activity'] = self.clock()
            self.account_step(kind, service, recovery, started, waited_before, prior_depth, prior_service)
            self.save()
            record('operation_complete', kind=kind, name=name, operation_id=operation_id,
                   duration_ms=round((self.clock() - started) * 1000))
        finally:
            self.depth, self.active_kind, self.active_service = prior_depth, prior_kind, prior_service

    def account_step(self, kind, service, recovery, started, waited_before, prior_depth, prior_service):
        now = self.clock()
        bucket = 'read' if kind == 'read' else 'mutation'
        if service != 'qianfan':
            bucket = service + ':' + bucket
        self.state['last_steps'][bucket] = now
        if service == 'qianfan' and not recovery and not (prior_depth and prior_service == 'qianfan'):
            if now < started:
                raise ControlStop('clock-changed')
            elapsed = max(0, now - started - (self.waited_seconds - waited_before))
            self.state['qianfan_active_seconds'] = self.state.get('qianfan_active_seconds', 0) + elapsed
            self.state['qianfan_last_activity'] = now


@contextmanager
def operation(kind, name, recovery=False, service='qianfan', **fields):
    current = ACTIVE.get()
    if current is None:
        raise RuntimeError('远端商品步骤必须通过 scripts/upload.py 统一入口执行')
    with current.operation(kind, name, recovery=recovery, service=service, **fields):
        yield
