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
        self.log = None
        self.buffer = bytearray()

    def __enter__(self):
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

    def _line(self, deadline: float) -> bytes:
        while b'\n' not in self.buffer:
            remaining = deadline-time.monotonic()
            if remaining <= 0:
                raise RuntimeError('只读界面组件超时，停止，不读取旧树')
            ready,_,_ = select.select([self.process.stdout],[],[],remaining)
            if not ready:
                raise RuntimeError('只读界面组件超时，停止，不读取旧树')
            chunk = os.read(self.process.stdout.fileno(),65536)
            if not chunk:
                raise RuntimeError('只读界面组件已退出，查看本次 reader.log')
            self.buffer.extend(chunk)
            if len(self.buffer)>4*1024*1024:
                raise RuntimeError('界面响应超过大小上限')
        line,_,rest = self.buffer.partition(b'\n')
        self.buffer = bytearray(rest)
        return bytes(line).rstrip(b'\r')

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
