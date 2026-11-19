"""Persistent read-only Android hierarchy reader, scoped to this scrcpy session."""
from __future__ import annotations

import base64
import hashlib
import json
import os
from pathlib import Path
import select
import subprocess
import time

ASSET = Path(__file__).with_name('android') / 'DraftUiReader.jar'
LOCK = ASSET.with_suffix('.json')


class UiReader:
    def __init__(self, control):
        self.control = control
        self.process = None
        self.native = None
        self.native_failed = False
        self.log = None
        self.buffer = bytearray()

    def __enter__(self):
        executable = self.control.native_executable
        if executable:
            try:
                if not Path(executable).is_absolute():
                    raise RuntimeError('工作台界面读取组件路径无效')
                self.log = (self.control.root / f'{self.control.instance}-reader-control.log').open('xb')
                evidence = os.open(self.control.root, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
                try:
                    self.native = subprocess.Popen([executable, '--mobile-ui-reader', str(evidence), self.control.serial, self.control.instance],
                        stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=self.log, pass_fds=(evidence,), bufsize=0)
                finally:
                    os.close(evidence)
                status = self._native_line(time.monotonic()+25)
                if status.get('ready') is not True:
                    raise RuntimeError(status.get('error') or '工作台界面读取组件未完成握手')
                self.control.native_reader = self
                self.control.record('ui_reader_ready', backend='persistent-all-windows-clear-cache')
                return self
            except BaseException:
                self.close()
                raise
        manifest = json.loads(LOCK.read_text())
        if hashlib.sha256(ASSET.read_bytes()).hexdigest() != manifest['jar_sha256']:
            raise RuntimeError('只读界面组件哈希不符，停止启动')
        source = ASSET.with_suffix('.java')
        if hashlib.sha256(source.read_bytes()).hexdigest() != manifest['source_sha256']:
            raise RuntimeError('界面组件源文件变化，须先重新编译')
        remote = '/data/local/tmp/draft-ui-' + self.control.instance + '.jar'
        self.control.adb('push', str(ASSET), remote)
        self.log = (self.control.root / (self.control.instance+'-reader.log')).open('wb')
        try:
            self.process = subprocess.Popen([*self.control.adb_prefix,'shell',
                'CLASSPATH='+remote+':/data/local/tmp/scrcpy-draft-'+self.control.instance+'.jar app_process / DraftUiReader'],
                stdin=subprocess.PIPE,stdout=subprocess.PIPE,stderr=self.log,bufsize=0)
            deadline = time.monotonic()+10
            while True:
                line=self._line(deadline)
                if line==b'READY':break
                self.log.write(line+b'\n');self.log.flush()
            self.control.record('ui_reader_ready', backend='persistent-all-windows-clear-cache')
            return self
        except BaseException:
            self.close()
            raise

    def _line(self, deadline: float, process=None, limit: int = 4 * 1024 * 1024) -> bytes:
        process = self.process if process is None else process
        while b'\n' not in self.buffer:
            remaining = deadline-time.monotonic()
            if remaining <= 0:
                raise RuntimeError('只读界面组件超时，停止，不读取旧树')
            ready,_,_ = select.select([process.stdout],[],[],remaining)
            if not ready:
                raise RuntimeError('只读界面组件超时，停止，不读取旧树')
            chunk = os.read(process.stdout.fileno(),65536)
            if not chunk:
                raise RuntimeError('只读界面组件已退出，查看本次 reader.log')
            self.buffer.extend(chunk)
            if len(self.buffer)>limit:
                raise RuntimeError('界面响应超过大小上限')
        line,_,rest = self.buffer.partition(b'\n')
        self.buffer = bytearray(rest)
        return bytes(line).rstrip(b'\r')

    def _native_line(self, deadline):
        line = self._line(deadline, self.native, limit=8*1024*1024)
        try:
            result = json.loads(line)
        except (ValueError, UnicodeError) as error:
            raise RuntimeError('工作台界面读取回执格式无效') from error
        if not isinstance(result, dict):
            raise RuntimeError('工作台界面读取回执格式无效')
        return result

    def request(self, kind, request_id, timeout):
        if self.native is None or self.native_failed:
            raise RuntimeError('本次手机证据读取已关闭')
        now = time.monotonic_ns()
        expires = now + int(min(20 if kind == 'capture' else 8, timeout)*1_000_000_000)
        if expires <= now:
            raise RuntimeError('本次手机证据请求已到时限')
        self.native_failed = True
        packet = {'id': request_id, 'expires_at_ns': expires, 'kind': kind}
        try:
            self.native.stdin.write(json.dumps(packet).encode('utf-8')+b'\n')
            self.native.stdin.flush()
        except OSError as error:
            raise RuntimeError('工作台界面读取组件已退出') from error
        data = self._native_line(expires/1_000_000_000)
        if data.get('id') != request_id:
            raise RuntimeError('界面响应与本次截图编号不符')
        if isinstance(data.get('error'), str):
            raise RuntimeError(data['error'])
        if time.monotonic_ns() >= expires:
            raise RuntimeError('手机证据读取结果已过期')
        self.native_failed = False
        return data

    def dump_with_nodes(self, request_id, timeout=8):
        if self.native is None:
            if self.control is not None and self.control.native_executable:
                raise RuntimeError('本次手机证据读取已关闭')
            return self.dump(request_id, timeout=timeout), None
        data = self.request('dump', request_id, timeout)
        if not isinstance(data.get('xml'), str) or not isinstance(data.get('nodes'), list):
            raise RuntimeError('工作台界面读取回执缺少当次证据')
        try:
            raw = base64.b64decode(data['xml'], validate=True)
        except ValueError as error:
            raise RuntimeError('工作台界面读取证据格式无效') from error
        return raw, data['nodes']

    def dump(self, request_id: str, timeout: float = 8) -> bytes:
        if not request_id or any(c not in '0123456789abcdefghijklmnopqrstuvwxyz-' for c in request_id):
            raise ValueError('非法界面读取编号')
        self.process.stdin.write(('DUMP '+request_id+'\n').encode())
        self.process.stdin.flush()
        deadline=time.monotonic()+timeout
        while True:
            line=self._line(deadline)
            if line.startswith((b'XML ',b'ERR ')):
                kind,actual,payload=line.split(b' ',2)
                if actual.decode()!=request_id:
                    raise RuntimeError('界面响应与本次截图编号不符')
                decoded=base64.b64decode(payload,validate=True)
                if kind==b'ERR':
                    raise RuntimeError('界面读取失败：'+decoded.decode(errors='replace'))
                return decoded
            self.log.write(line+b'\n')
            self.log.flush()

    def close(self):
        try:
            self._close_native()
        finally:
            self._close_device()

    def _close_native(self):
        if self.native:
            native, self.native = self.native, None
            if getattr(self.control, 'native_reader', None) is self:
                self.control.native_reader = None
            try:
                native.stdin.close()
            except OSError:
                pass
            finally:
                native.stdout.close()
            try:
                native.wait(timeout=12)
            except subprocess.TimeoutExpired:
                self.control.record('cleanup_warning', operation='stop_native_ui_reader', error='只读进程退出结果待核对')

    def _close_device(self):
        if self.process:
            try:
                self.process.stdin.write(b'EXIT\n');self.process.stdin.flush()
                self.process.wait(timeout=3)
            except (OSError,subprocess.TimeoutExpired):
                self.process.terminate()
                try:
                    self.process.wait(timeout=3)
                except subprocess.TimeoutExpired:
                    self.process.kill();self.process.wait(timeout=3)
            finally:
                self.process.stdin.close();self.process.stdout.close()
                self.process=None
        if self.log:
            self.log.close();self.log=None

    def __exit__(self,*exc):
        self.close()
