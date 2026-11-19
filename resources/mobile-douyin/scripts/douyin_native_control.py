"""scrcpy 5.0.1 control protocol, direct touch and keyboard; standard library only."""
from __future__ import annotations

import fcntl
import json
import os
import re
import select
import shutil
import socket
import struct
import subprocess
import threading
import time
import uuid
import zlib
from pathlib import Path

PACKAGE = 'com.ss.android.ugc.aweme'
TOUCH = bytes.fromhex('050d0904a1010922a10209421500250175019501810295078103095175089501257f810205010930093116000026ff7f751095028102c0050d0954257f750895018102c0')
KEYBOARD = bytes.fromhex('05010906a101050719e029e71500250175019508810295017508810195057501050819012905910295017503910195067508150025650507190029658100c0')


def complete_png(data: bytes) -> bool:
    if not data.startswith(b'\x89PNG\r\n\x1a\n'):
        return False
    offset=8
    image_data=False
    while offset+12<=len(data):
        size=struct.unpack('>I',data[offset:offset+4])[0]
        end=offset+12+size
        if end>len(data):return False
        kind=data[offset+4:offset+8]
        payload=data[offset+8:offset+8+size]
        if zlib.crc32(kind+payload)!=struct.unpack('>I',data[end-4:end])[0]:return False
        if offset==8 and (kind!=b'IHDR' or size!=13 or struct.unpack('>II',payload[:8])!=(1200,2670)):return False
        if kind==b'IDAT':image_data=True
        if kind==b'IEND':return size==0 and image_data and end==len(data)
        offset=end
    return False


def focused_package(dump: str) -> str | None:
    # Read the top focused display, then resolve the exact window owner (including popups).
    top = re.search(r'mTopFocusedDisplayId=(\d+)', dump)
    displays = list(re.finditer(r'Display: mDisplayId=(\d+)', dump, re.M))
    candidates = []
    for index, match in enumerate(displays):
        if top and match[1] != top[1]:
            continue
        section = dump[match.start():displays[index + 1].start() if index + 1 < len(displays) else len(dump)]
        candidates += re.findall(r'mCurrentFocus=Window\{([^ ]+)', section)
    if not displays:
        candidates = re.findall(r'mCurrentFocus=Window\{([^ ]+)', dump)
    if len(set(candidates)) != 1:
        return None
    window = re.search(r'^  Window #\d+ Window\{' + re.escape(candidates[0]) + r' .*?(?=^  Window #|\Z)', dump, re.M | re.S)
    if window:
        owner = re.search(r'\bpackage=([^\s]+)', window[0])
        if owner:
            return owner[1]
    return None


class NativeControl:
    def __init__(self, serial: str, evidence: Path, interval: float = .3, adb_port: int | None = None):
        if not re.fullmatch(r'[A-Za-z0-9._:-]+', serial):
            raise ValueError('无效设备序列号')
        self.serial, self.root, self.interval = serial, evidence, interval
        self.native_executable = os.environ.get('WORKBENCH_MOBILE_UI_EXE')
        adb = os.environ.get('WORKBENCH_MOBILE_ADB_EXE', 'adb') if self.native_executable else 'adb'
        self.adb_prefix = [adb, '-P', str(adb_port or int(os.environ.get('ANDROID_ADB_SERVER_PORT', '5038'))), '-s', serial]
        self.sock = self.server = self.lock = self.log = None
        self.native = None
        self.native_session = False
        self.native_cancel = None
        self.native_reader = None
        self.native_request = 0
        self.native_failed = False
        self.sequence = 0
        self.started = time.monotonic()
        self.instance = uuid.uuid4().hex[:8]
        self.root.mkdir(parents=True, exist_ok=True)
        self.forward = None
        self.deadline = None

    def adb(self, *args: str, include_stderr: bool = False, timeout: float = 20) -> bytes:
        if self.deadline is not None:
            remaining = self.deadline - time.monotonic()
            if remaining <= 0:
                raise RuntimeError('本次验收已到60秒上限，保留已保存草稿')
            timeout = min(timeout, remaining)
        result = subprocess.run([*self.adb_prefix, *args], stdin=subprocess.DEVNULL,
                                stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=timeout, check=True)
        return result.stdout + result.stderr if include_stderr else result.stdout

    def __enter__(self):
        try:
            if self.native_executable:
                self._open_native()
                self.record('connected', transport='scrcpy-uhid')
                return self
            self.lock = (self.root.parent / ('device-' + self.serial + '.lock')).open('a')
            fcntl.flock(self.lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            executable = shutil.which('scrcpy')
            if not executable:
                raise RuntimeError('缺少 scrcpy；未传图、未点击')
            version = subprocess.check_output([executable, '--version'], stdin=subprocess.DEVNULL, timeout=5).decode()
            if not re.search(r'^scrcpy 5\.0\.1\b', version):
                raise RuntimeError('当前原生协议仅核对过 scrcpy 5.0.1，请先核对新版本协议')
            jar = Path(executable).resolve().parent.parent / 'share/scrcpy/scrcpy-server'
            if not jar.is_file():
                raise RuntimeError(f'找不到已安装的 scrcpy 服务端：{jar}')
            remote = f'/data/local/tmp/scrcpy-draft-{self.instance}.jar'
            self.adb('push', str(jar), remote)
            scid = uuid.uuid4().hex[:8]
            scid = f'{int(scid, 16) & 0x7fffffff:08x}'
            self.forward = self.adb('forward', 'tcp:0', 'localabstract:scrcpy_' + scid).decode().strip()
            self.log = (self.root / f'{self.instance}-server.log').open('wb')
            self.server = subprocess.Popen([*self.adb_prefix, 'shell', 'CLASSPATH=' + remote,
                'app_process', '/', 'com.genymobile.scrcpy.Server', '5.0.1', 'scid=' + scid,
                'tunnel_forward=true', 'video=false', 'audio=false', 'control=true', 'cleanup=false',
                'clipboard_autosync=false', 'send_device_meta=false', 'send_dummy_byte=true', 'power_on=false'],
                stdin=subprocess.DEVNULL, stdout=self.log, stderr=self.log)
            deadline = time.monotonic() + 8
            while time.monotonic() < deadline:
                candidate = None
                try:
                    candidate = socket.create_connection(('127.0.0.1', int(self.forward)), timeout=.5)
                    if candidate.recv(1) == b'\0':
                        self.sock = candidate
                        break
                except OSError:
                    pass
                if candidate:
                    candidate.close()
                if self.server.poll() is not None:
                    raise RuntimeError('scrcpy 服务端退出，见本次 server.log')
                time.sleep(.1)
            if not self.sock:
                raise RuntimeError('原生控制连接超时；停止，不重试旧桌面窗口或 ADB 点击路线')
            self.sock.settimeout(3)
            threading.Thread(target=self._drain, daemon=True).start()
            self._create(21, b'Draft Touch', TOUCH)
            self._create(22, b'Draft Keyboard', KEYBOARD)
            time.sleep(.5)
            devices = self.adb('shell', 'dumpsys', 'input').decode(errors='replace')
            if not all(name in devices for name in ('Draft Touch', 'Draft Keyboard')):
                raise RuntimeError('手机未注册原生触控和键盘；停止传图与创作')
            self.record('connected', transport='scrcpy-uhid', excluded_routes=['adb-input: INJECT_EVENTS', 'desktop-scrcpy: noWindowsAvailable'])
            return self
        except BaseException as error:
            self.record("connection_failed", error=str(error))
            self.close()
            raise

    def _drain(self):
        sock = self.sock
        try:
            while sock.recv(4096):
                pass
        except OSError:
            pass

    def _open_native(self):
        if not Path(self.native_executable).is_absolute():
            raise RuntimeError('工作台手机控制组件路径无效')
        evidence = parent = cancel_read = cancel_write = None
        try:
            flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
            evidence = os.open(self.root, flags)
            parent = os.open(self.root.parent, flags)
            cancel_read, cancel_write = os.pipe()
            self.log = (self.root / f'{self.instance}-control.log').open('xb')
            self.native = subprocess.Popen([self.native_executable, '--mobile-control', str(evidence), str(parent),
                str(cancel_read), self.serial, self.instance, self.root.name], stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                stderr=self.log, pass_fds=(evidence, parent, cancel_read))
            self.native_session = True
            self.native_cancel, cancel_write = cancel_write, None
        finally:
            for fd in (evidence, parent, cancel_read, cancel_write):
                if fd is not None:
                    os.close(fd)
        if self._native_reply(40).get('ready') is not True:
            raise RuntimeError('工作台手机控制组件未完成握手')

    def _native_reply(self, timeout):
        deadline = time.monotonic()+timeout
        line = bytearray()
        while b'\n' not in line:
            left = deadline-time.monotonic()
            if left <= 0 or not select.select([self.native.stdout], [], [], left)[0]:
                raise RuntimeError('手机控制结果待核对，停止后续输入')
            chunk = os.read(self.native.stdout.fileno(), 1025-len(line))
            if not chunk or len(line)+len(chunk) > 1024:
                raise RuntimeError('工作台手机控制回执不完整')
            line.extend(chunk)
        try:
            result = json.loads(line)
        except (ValueError, UnicodeError) as error:
            raise RuntimeError('工作台手机控制回执格式无效') from error
        if not isinstance(result, dict):
            raise RuntimeError('工作台手机控制回执格式无效')
        return result

    def _native_action(self, kind, *, on_callback=None, **arguments):
        if self.native is None or self.native_failed:
            raise RuntimeError('原手机控制连接已关闭')
        now = time.monotonic_ns()
        expires = now + (75_000_000_000 if on_callback is not None else 8_000_000_000)
        if self.deadline is not None:
            expires = min(expires, int(self.deadline*1_000_000_000))
        if expires <= now:
            raise RuntimeError('本次验收已到60秒上限，保留已保存草稿')
        self.native_failed = True
        self.native_request += 1
        packet = dict(id=self.native_request, expires_at_ns=expires, action=dict(kind=kind, **arguments))
        try:
            self.native.stdin.write(json.dumps(packet, ensure_ascii=False).encode('utf-8')+b'\n')
            self.native.stdin.flush()
            callback_id = 0
            while True:
                remaining = (expires-time.monotonic_ns())/1_000_000_000
                if remaining <= 0:
                    raise RuntimeError('手机控制结果待核对，停止后续输入')
                result = self._native_reply(remaining)
                if result.get('id') != self.native_request:
                    raise RuntimeError('手机控制回执与本次操作不符')
                if time.monotonic_ns() >= expires:
                    raise RuntimeError('手机控制结果待核对，停止后续输入')
                if 'callback' not in result:
                    if result.get('ok') is not True:
                        raise RuntimeError(result.get('error') or '手机控制结果待核对，停止后续输入')
                    break
                if on_callback is None or result.get('callback_id') != callback_id+1:
                    raise RuntimeError('手机控制状态回执与本次操作不符')
                callback_id += 1
                value = on_callback(result['callback'])
                if time.monotonic_ns() >= expires:
                    raise RuntimeError('手机控制结果待核对，停止后续输入')
                response = dict(id=self.native_request, callback_id=callback_id, value=value)
                self.native.stdin.write(json.dumps(response, ensure_ascii=False).encode('utf-8')+b'\n')
                self.native.stdin.flush()
        except (OSError, RuntimeError) as error:
            self._interrupt_native()
            if isinstance(error, RuntimeError):
                raise
            raise RuntimeError('手机控制结果待核对，停止后续输入') from error
        self.native_failed = False
        return result.get('value')

    def _interrupt_native(self):
        if self.native_session:
            self._signal_cancel()
            try:
                self.native.stdin.close()
            except OSError:
                pass
            return
        try:
            self.sock.shutdown(socket.SHUT_RDWR)
        except OSError:
            pass
        try:
            self.native.kill()
        except OSError:
            pass

    def _signal_cancel(self):
        if self.native_cancel is not None:
            fd, self.native_cancel = self.native_cancel, None
            os.close(fd)

    def _create(self, ident: int, name: bytes, descriptor: bytes):
        self.sock.sendall(struct.pack('>BHHHB', 12, ident, 0, 0, len(name)) + name + struct.pack('>H', len(descriptor)) + descriptor)

    def report(self, ident: int, data: bytes):
        self.sock.sendall(struct.pack('>BHH', 13, ident, len(data)) + data)

    def foreground(self):
        if self.native_executable:
            if self._read_evidence('foreground',f'{self.instance}-window',8).get('ok') is not True:
                raise RuntimeError('手机前台回执无效')
            return
        deadline=time.monotonic()+1.5
        while True:
            owner = focused_package(self.adb('shell', 'dumpsys', 'window').decode(errors='replace'))
            if owner==PACKAGE:
                return
            if owner is not None or time.monotonic()>=deadline:
                raise RuntimeError(f'前台窗口归属为 {owner!r}，停止输入')
            time.sleep(.1)  # Window transitions may briefly have no owner; never send input then.

    def activity(self) -> str | None:
        if self.native_executable:
            current = self._read_evidence('activity',f'{self.instance}-activity',8).get('activity')
            if current is not None and not isinstance(current,str):
                raise RuntimeError('手机页面回执无效')
            return current
        dump = self.adb('shell','dumpsys','window').decode(errors='replace')
        activities = set(re.findall(r'mCurrentFocus=Window\{[^}\n]*\s' + re.escape(PACKAGE) + r'/([^}\s]+)\s*\}',dump))
        if focused_package(dump) != PACKAGE:
            raise RuntimeError('前台窗口不属于抖音，停止读取页面')
        return next(iter(activities)) if len(activities) == 1 else None

    def require_activity(self, expected: str):
        if self.activity() != expected:
            raise RuntimeError(f'未到达预期抖音页面 {expected}，停止点击')

    def touch(self, x: int, y: int, down: bool):
        if not (0 <= x < 1200 and 0 <= y < 2670):
            raise ValueError('触控坐标越界')
        self.report(21, struct.pack('<BBHHB', int(down), 0, round(x * 32767 / 1199), round(y * 32767 / 2669), int(down)))

    def tap(self, x: int, y: int):
        self.foreground()
        if self.native_executable:
            self._native_action('tap', x=x, y=y)
        else:
            self.touch(x, y, True)
            time.sleep(.06)
            self.touch(x, y, False)
        time.sleep(self.interval)
        self.record('tap', x=x, y=y)

    def swipe(self, x1: int, y1: int, x2: int, y2: int, duration: int = 550):
        self.foreground()
        if self.native_executable:
            self._native_action('swipe', x1=x1, y1=y1, x2=x2, y2=y2, duration_ms=duration)
        else:
            for i in range(26):
                self.touch(round(x1 + (x2 - x1) * i / 25), round(y1 + (y2 - y1) * i / 25), True)
                time.sleep(duration / 26000)
            self.touch(x2, y2, False)
        time.sleep(self.interval)
        self.record('swipe')

    def key(self, key: int, mod: int = 0):
        self.foreground()
        if self.native_executable:
            self._native_action('key', key=key, modifiers=mod)
        else:
            self.report(22, bytes([mod, 0, key, 0, 0, 0, 0, 0]))
            time.sleep(.06)
            self.report(22, b'\0' * 8)
        time.sleep(.2)

    def paste(self, text: str):
        self.foreground()
        if self.native_executable:
            self._native_action('clipboard', text=text)
        else:
            value = text.encode()
            self.sock.sendall(struct.pack('>BQBI', 9, 1, False, len(value)) + value)
        time.sleep(.2)
        self.key(25, 1)  # Ctrl+V through the physical keyboard channel.
        self.record('paste', characters=len(text))

    def capture(self) -> Path:
        if self.native_executable:
            sequence = self.sequence + 1
            request_id = f'{self.instance}-{sequence:04d}'
            expected = f'{request_id}.png'
            if self._read_evidence('capture',request_id,20).get('shot') != expected:
                raise RuntimeError('截图回执与当前手机会话不符')
            self.sequence = sequence
            path = self.root / expected
            self.record('capture_complete', sequence=sequence, screenshot=str(path))
            return path
        self.foreground()
        self.sequence += 1
        path = self.root / f'{self.instance}-{self.sequence:04d}.png'
        data = self.adb('exec-out', 'screencap', '-p')
        if not complete_png(data):
            raise RuntimeError('截图失败，未生成完成回执')
        path.write_bytes(data)
        self.record('capture_complete', sequence=self.sequence, screenshot=str(path))
        return path

    def _read_evidence(self,kind,request_id,timeout):
        if self.native_reader is None:
            raise RuntimeError('本次原手机证据读取会话不在运行')
        if self.deadline is not None:
            timeout = min(timeout,self.deadline-time.monotonic())
        return self.native_reader.request(kind,request_id,timeout)

    def record(self, action: str, **values):
        with (self.root / f'{self.instance}-events.jsonl').open('a') as stream:
            stream.write(json.dumps(dict(action=action, elapsed=round(time.monotonic() - self.started, 3), **values), ensure_ascii=False) + '\n')

    def close(self):
        if self.native:
            native, self.native = self.native, None
            try:
                native.stdin.close()
                native.wait(timeout=7 if self.native_session else 3)
            except (OSError, subprocess.TimeoutExpired):
                try:
                    if self.native_session:
                        self._signal_cancel()
                    else:
                        native.kill()
                    native.wait(timeout=3)
                except (OSError, subprocess.TimeoutExpired) as error:
                    self.record('cleanup_warning', operation='stop_native_control', error=str(error))
            finally:
                self._signal_cancel()
                native.stdout.close()
        if self.sock:
            try:
                if not self.native_executable:
                    for ident in (21, 22):
                        self.sock.sendall(struct.pack('>BH', 14, ident))
                self.sock.shutdown(socket.SHUT_RDWR)
            except OSError:
                pass
            self.sock.close()
            self.sock = None
        if self.server:
            self.server.terminate()
            try:
                self.server.wait(timeout=3)
            except subprocess.TimeoutExpired:
                self.server.kill()
                self.server.wait(timeout=3)
        if self.forward:
            try:
                self.adb('forward', '--remove', 'tcp:' + self.forward)
            except (OSError, subprocess.SubprocessError) as error:
                # USB reconnect may already have removed this forwarding entry.
                # Keep the actual operation error; still release logs and the device lock.
                self.record('cleanup_warning', operation='remove_forward', error=str(error))
            self.forward = None
        if self.log:
            self.log.close()
        if self.lock:
            self.lock.close()

    def __exit__(self, *exc):
        self.deadline = None  # Always release the control channel after the bounded operation.
        if exc and exc[1] is not None:
            error = exc[1]
            self.record('operation_failed', error=str(error), stderr=getattr(error,'stderr',b'').decode(errors='replace') if isinstance(getattr(error,'stderr',None),bytes) else None)
        self.close()
