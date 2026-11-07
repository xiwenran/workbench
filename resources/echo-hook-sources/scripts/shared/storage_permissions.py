#!/usr/bin/env python3
"""Mounted external-storage path qualification, separate from exact task authorization.

Trust: the local program, settings and official Codex records retain integrity. This
is not protection against a same-user attacker rewriting their whole history/state.
Retained receipt digests detect corruption; they are not cryptographic signatures
authenticating consent against a same-user attacker. Receipts retain only verified
root identity fields and the original consent event, independently of old log files.
One terminal LF/CRLF is accepted as the evidenced transport shape; a human-entered
single terminal newline cannot be distinguished from it. No strip/keyword search.
"""
import argparse
from contextlib import contextmanager
import datetime
import fcntl
import hashlib
import json
import math
import os
from pathlib import Path
import plistlib
import re
import secrets
import shutil
import stat
import subprocess
import sys
import time

VOLUMES_ROOT = Path('/Volumes')
PURPOSE = {'kind': 'all-mounted-external-storage', 'operations': ['write', 'archive', 'bounded-trash'],
           'exact_task_authorization_required': True, 'volume_roots_and_secrets': 'protected'}
REQUEST_SECONDS = 900


class Refused(RuntimeError):
    pass


def require(value, reason):
    if not value:
        raise Refused(reason)


def digest(value):
    return hashlib.sha256(json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(',', ':')).encode()).hexdigest()


def sha(raw):
    return hashlib.sha256(raw).hexdigest()


def protect_path(p):
    p = Path(p)
    for part in p.parts:
        lower = part.lower()
        require(lower not in ('.git', '.ssh', '.obsidian', 'personalwiki') and not lower.startswith('.env')
                and 'credentials' not in lower and 'secrets' not in lower
                and not lower.endswith(('.key', '.pem')), 'protected path')
    require(not any(a.name.lower() == 'hooks' and a.parent.name.startswith('.') for a in [p, *p.parents]), 'protected hook path')


def canonical_path(value):
    require(isinstance(value, str) and value.startswith('/') and '\x00' not in value, 'absolute canonical path required')
    p = Path(value)
    require(str(p) == value and '..' not in p.parts and not any(c in value for c in '*?[]{}\n\r'), 'noncanonical path')
    protect_path(p)
    for part in [p, *p.parents]:
        require(not part.is_symlink(), 'symlink path rejected')
    require(p.resolve(strict=False) == p, 'resolved path differs')
    return p


def exact_user(event):
    p = event.get('payload', {})
    retained = event.get('metadata', {}).get('retained_source', {})
    if not (event.get('type') == 'response_item' and p.get('type') == 'message' and p.get('role') == 'user'
            and p.get('id') and retained.get('id', {}).get('role') == 'user'
            and retained['id'].get('message_id') == p['id'] and retained.get('complete') is True
            and p.get('internal_chat_message_metadata_passthrough', {}).get('content_item_kinds') == ['user.text']):
        return False
    blocks = p.get('content')
    if not isinstance(blocks, list) or len(blocks) != 1 or blocks[0].get('type') != 'input_text':
        return False
    text = blocks[0].get('text')
    if not isinstance(text, str):
        return False
    text = text[:-2] if text.endswith('\r\n') else text[:-1] if text.endswith('\n') else text
    return text == '强制许可'


def direct_user_reply(event):
    p = event.get('payload', {})
    retained = event.get('metadata', {}).get('retained_source', {})
    kinds = p.get('internal_chat_message_metadata_passthrough', {}).get('content_item_kinds', [])
    return (event.get('type') == 'response_item' and p.get('type') == 'message'
            and p.get('role') == 'user' and retained.get('complete') is True
            and retained.get('id', {}).get('role') == 'user'
            and retained['id'].get('message_id') == p.get('id')
            and isinstance(kinds, list) and any(isinstance(k, str) and k.startswith('user.') for k in kinds))


def timestamp(event):
    return datetime.datetime.fromisoformat(event['timestamp'].replace('Z', '+00:00')).timestamp()


def disk_info(volume):
    result = subprocess.run(['/usr/sbin/diskutil', 'info', '-plist', str(volume)], capture_output=True, timeout=5, check=False)
    require(result.returncode == 0, 'diskutil query failed')
    value = plistlib.loads(result.stdout)
    require(isinstance(value, dict), 'invalid diskutil response')
    return value


class StoragePermissions:
    def __init__(self, home=None, now=None, query_disk=None, is_mount=None):
        self.home = Path.home() if home is None else Path(home)
        self.settings = self.home / 'Echo/.echo/storage-permissions.json'
        self.sessions = self.home / '.codex/sessions'
        self.now = time.time if now is None else now
        self.query_disk = disk_info if query_disk is None else query_disk
        self.is_mount = os.path.ismount if is_mount is None else is_mount
        self.refresh()

    def refresh(self):
        """Only process-local reuse; cleanup explicitly refreshes at preflight boundaries."""
        self._volume_cache = {}

    def _read(self):
        for p in [self.settings, *self.settings.parents]:
            require(not p.is_symlink(), 'settings symlink rejected')
        if not self.settings.exists():
            return {'version': 1, 'enabled': False, 'pending': None, 'activation': None, 'consumed': []}
        require(self.settings.is_file(), 'settings must be a regular file')
        state = json.loads(self.settings.read_text(encoding='utf-8'))
        require(isinstance(state, dict) and set(state) == {'version', 'enabled', 'pending', 'activation', 'consumed'}
                and state['version'] == 1 and type(state['enabled']) is bool and isinstance(state['consumed'], list), 'invalid settings schema')
        return state

    @contextmanager
    def _locked(self):
        self._read()
        self.settings.parent.mkdir(parents=True, exist_ok=True)
        lock = self.settings.with_suffix('.lock')
        fd = os.open(lock, os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW, 0o600)
        with os.fdopen(fd, 'a') as f:
            fcntl.flock(f, fcntl.LOCK_EX)
            yield

    def _write(self, state):
        raw = json.dumps(state, ensure_ascii=False, sort_keys=True).encode()
        tmp = self.settings.with_name('.storage-permissions-' + secrets.token_hex(8) + '.tmp')
        fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
        with os.fdopen(fd, 'wb') as f:
            f.write(raw); f.flush(); os.fsync(f.fileno())
        os.replace(tmp, self.settings)
        self.refresh()

    def _source(self, thread):
        require(isinstance(thread, str) and re.fullmatch(r'[a-f0-9-]{36}', thread), 'root Codex thread required')
        found = []
        candidates = (p for root in (self.sessions, self.sessions.parent / 'archived_sessions')
                      for pattern in ('**/*' + thread + '*.jsonl', '**/*' + thread + '*.jsonl.zst')
                      for p in root.glob(pattern))
        for p in candidates:
            require(not p.is_symlink() and p.is_file() and p.resolve() == p, 'unsafe official session path')
            with self._open_source(p) as f:
                meta = json.loads(f.readline())
            value = meta.get('payload', {})
            if meta.get('type') != 'session_meta' or value.get('id') != thread:
                continue
            require(value.get('source') == 'vscode' and value.get('originator') == 'Codex Desktop'
                    and value.get('thread_source') != 'subagent', 'only root Codex Desktop input is supported')
            found.append((p, value))
        require(len(found) == 1, 'official root session missing or ambiguous')
        return found[0]

    @contextmanager
    def _open_source(self, source):
        """Read uncompressed bytes, checking the entire compressed stream on exit."""
        if source.suffix != '.zst':
            with source.open('rb') as stream:
                yield stream
            return
        decoder = shutil.which('zstd')
        require(decoder is not None, 'zstd decompressor missing; install/restore zstd to verify official source')
        with source.open('rb') as compressed:
            process = subprocess.Popen([decoder, '-d', '-q', '-c'], stdin=compressed,
                                       stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
            try:
                yield process.stdout
            finally:
                try:
                    while process.stdout.read(1024 * 1024):
                        pass
                finally:
                    process.stdout.close()
                    result = process.wait()
                require(result == 0, 'official source zstd decompression failed')

    @staticmethod
    def _skip(stream, count):
        while count:
            chunk = stream.read(min(1024 * 1024, count))
            require(bool(chunk), 'official source anchor truncated')
            count -= len(chunk)

    def _validate_request(self, request):
        require(isinstance(request, dict) and set(request) == {'request_id', 'thread_id', 'workspace', 'created_at', 'anchor_bytes', 'anchor_sha256', 'purpose_sha256'}, 'invalid pending request')
        require(isinstance(request['request_id'], str) and re.fullmatch(r'[a-f0-9]{32}', request['request_id'])
                and request['purpose_sha256'] == digest(PURPOSE), 'request purpose mismatch')
        require(isinstance(request['thread_id'], str) and re.fullmatch(r'[a-f0-9-]{36}', request['thread_id'])
                and isinstance(request['workspace'], str) and Path(request['workspace']).is_absolute(), 'invalid request identity')
        require(type(request['anchor_bytes']) is int and request['anchor_bytes'] > 0
                and type(request['created_at']) in (int, float) and math.isfinite(request['created_at'])
                and isinstance(request['anchor_sha256'], str) and re.fullmatch(r'[a-f0-9]{64}', request['anchor_sha256']), 'invalid request anchor')

    def _validate_event(self, request, proof, raw):
        require(isinstance(proof, dict) and set(proof) == {'offset', 'event_sha256', 'message_id', 'timestamp'}, 'invalid activation proof')
        require(type(proof['offset']) is int and proof['offset'] >= request['anchor_bytes'], 'historical keyword cannot activate this request')
        require(isinstance(proof['message_id'], str) and bool(proof['message_id'])
                and isinstance(proof['timestamp'], str) and isinstance(proof['event_sha256'], str)
                and re.fullmatch(r'[a-f0-9]{64}', proof['event_sha256']), 'invalid activation event identity')
        event = json.loads(raw)
        require(isinstance(event, dict) and isinstance(event.get('payload'), dict)
                and isinstance(event.get('metadata'), dict), 'invalid retained user event')
        payload = event['payload']; retained = event['metadata'].get('retained_source')
        require(isinstance(retained, dict) and isinstance(retained.get('id'), dict)
                and isinstance(payload.get('internal_chat_message_metadata_passthrough'), dict)
                and isinstance(payload.get('content'), list)
                and all(isinstance(block, dict) for block in payload['content']), 'invalid retained user event')
        require(sha(raw) == proof['event_sha256'] and exact_user(event), 'exact direct user keyword proof required')
        require(event['payload']['id'] == proof['message_id'] and event['timestamp'] == proof['timestamp'], 'activation event mismatch')
        require(request['created_at'] <= timestamp(event) <= request['created_at'] + REQUEST_SECONDS
                and timestamp(event) <= self.now(), 'keyword outside pending request window or in future')

    def _request_binding(self, request):
        self._validate_request(request)
        source, meta = self._source(request['thread_id'])
        require(meta.get('cwd') == request['workspace'], 'root workspace changed')
        with self._open_source(source) as f:
            remaining = request['anchor_bytes']; h = hashlib.sha256(); last = b''
            while remaining:
                chunk = f.read(min(1024 * 1024, remaining))
                require(bool(chunk), 'official source anchor truncated')
                h.update(chunk); remaining -= len(chunk); last = chunk[-1:]
        require(h.hexdigest() == request['anchor_sha256'] and last == b'\n', 'official request anchor changed')
        return source

    def _proof(self, request, proof):
        source = self._request_binding(request)
        require(isinstance(proof, dict) and set(proof) == {'offset', 'event_sha256', 'message_id', 'timestamp'}, 'invalid activation proof')
        require(type(proof['offset']) is int and proof['offset'] >= request['anchor_bytes'], 'historical keyword cannot activate this request')
        with self._open_source(source) as f:
            meta_raw = f.readline(); meta = json.loads(meta_raw)
            require(len(meta_raw) <= request['anchor_bytes'], 'invalid session metadata anchor')
            self._skip(f, request['anchor_bytes'] - len(meta_raw))
            first_reply = None
            position = request['anchor_bytes']
            while position <= proof['offset']:
                offset = position; raw = f.readline(); position += len(raw)
                require(bool(raw), 'activation proof is outside the official source')
                if direct_user_reply(json.loads(raw)):
                    first_reply = (offset, raw)
                    break
            require(first_reply is not None and first_reply[0] == proof['offset'],
                    'proof must bind the first direct user reply to this request')
            raw = first_reply[1]
        self._validate_event(request, proof, raw)
        identity = {'type': meta['type'], 'payload': {key: meta['payload'].get(key)
                    for key in ('id', 'cwd', 'source', 'originator', 'thread_source')}}
        return {'version': 1, 'session_meta': identity, 'event_raw': raw.decode('utf-8'),
                'request_sha256': digest(request), 'proof_sha256': digest(proof), 'purpose': PURPOSE}

    def _receipt(self, request, proof, receipt, consumed):
        self._validate_request(request)
        require(isinstance(receipt, dict) and set(receipt) == {'version', 'session_meta', 'event_raw', 'request_sha256', 'proof_sha256', 'purpose', 'sha256'}, 'invalid retained authorization receipt')
        require(type(receipt['version']) is int and receipt['version'] == 1
                and receipt['sha256'] == digest({k: v for k, v in receipt.items() if k != 'sha256'}), 'retained authorization receipt damaged')
        require(receipt['request_sha256'] == digest(request) and receipt['proof_sha256'] == digest(proof)
                and receipt['purpose'] == PURPOSE, 'retained authorization binding mismatch')
        meta = receipt['session_meta']
        require(isinstance(meta, dict) and set(meta) == {'type', 'payload'}
                and isinstance(meta['payload'], dict)
                and set(meta['payload']) == {'id', 'cwd', 'source', 'originator', 'thread_source'}, 'invalid retained session metadata')
        value = meta['payload']
        require(meta.get('type') == 'session_meta' and value.get('id') == request['thread_id']
                and value.get('cwd') == request['workspace'] and value.get('source') == 'vscode'
                and value.get('originator') == 'Codex Desktop' and value.get('thread_source') != 'subagent', 'retained root session mismatch')
        require(isinstance(receipt['event_raw'], str), 'invalid retained user event')
        self._validate_event(request, proof, receipt['event_raw'].encode('utf-8'))
        require(consumed.count(proof['message_id']) == 1, 'activation is not uniquely consumed')

    def _seal_receipt(self, request, proof, consumed):
        receipt = self._proof(request, proof)
        receipt['sha256'] = digest(receipt)
        self._receipt(request, proof, receipt, consumed)
        return receipt

    def request(self):
        thread = os.environ.get('CODEX_THREAD_ID', '')
        source, meta = self._source(thread)
        require(Path.cwd().resolve() == Path(meta.get('cwd', '')).resolve(), 'request must run in the official root workspace')
        with self._locked():
            state = self._read()
            require(not state['enabled'], 'already enabled; revoke before a new request')
            count = 0; h = hashlib.sha256(); last = b''
            with self._open_source(source) as stream:
                while chunk := stream.read(1024 * 1024):
                    count += len(chunk); h.update(chunk); last = chunk[-1:]
            require(last == b'\n', 'official log is currently incomplete; retry request after it settles')
            request = {'request_id': secrets.token_hex(16), 'thread_id': thread, 'workspace': meta['cwd'],
                       'created_at': self.now(), 'anchor_bytes': count, 'anchor_sha256': h.hexdigest(), 'purpose_sha256': digest(PURPOSE)}
            state.update(pending=request, activation=None)
            self._write(state)
            return {'enabled': False, 'pending': request, 'purpose': PURPOSE}

    def activate(self, request_id):
        with self._locked():
            state = self._read(); request = state['pending']
            require(not state['enabled'] and request is not None and request['request_id'] == request_id, 'pending request not found or already consumed')
            require(os.environ.get('CODEX_THREAD_ID', '') == request['thread_id'], 'activation must use the same root thread')
            require(request['created_at'] <= self.now() <= request['created_at'] + REQUEST_SECONDS, 'pending request expired')
            source = self._request_binding(request)
            reply = None
            with self._open_source(source) as f:
                self._skip(f, request['anchor_bytes'])
                position = request['anchor_bytes']
                while True:
                    offset = position; raw = f.readline(); position += len(raw)
                    if not raw: break
                    event = json.loads(raw)
                    if direct_user_reply(event):
                        reply = (offset, raw, event)
                        break
            require(reply is not None and exact_user(reply[2]), 'first direct root user reply must be exactly the keyword; create a new request after another reply')
            offset, raw, event = reply
            proof = {'offset': offset, 'event_sha256': sha(raw), 'message_id': event['payload']['id'], 'timestamp': event['timestamp']}
            require(timestamp(event) <= self.now() and proof['message_id'] not in state['consumed'], 'future or consumed user event rejected')
            state['consumed'].append(proof['message_id'])
            receipt = self._seal_receipt(request, proof, state['consumed'])
            state.update(enabled=True, pending=None, activation={'request': request, 'proof': proof, 'receipt': receipt})
            self._write(state)
            return self.status()

    def revoke(self):
        with self._locked():
            state = self._read(); state.update(enabled=False, pending=None, activation=None); self._write(state)
            return {'enabled': False, 'revoked': True}

    def retain(self):
        """Explicitly preserve a legacy grant after verifying its official evidence."""
        with self._locked():
            state = self._read(); activation = state['activation']
            require(state['enabled'] and isinstance(activation, dict)
                    and set(activation) in ({'request', 'proof'}, {'request', 'proof', 'receipt'}), 'enabled activation required for retain')
            if 'receipt' not in activation:
                activation['receipt'] = self._seal_receipt(activation['request'], activation['proof'], state['consumed'])
                self._write(state)
            return self.status()

    def status(self):
        state = self._read()
        if not state['enabled']:
            return {'enabled': False, 'pending': state['pending'], 'purpose': PURPOSE}
        activation = state['activation']
        require(isinstance(activation, dict) and set(activation) in ({'request', 'proof'}, {'request', 'proof', 'receipt'}), 'enabled flag lacks activation proof')
        if 'receipt' in activation:
            self._receipt(activation['request'], activation['proof'], activation['receipt'], state['consumed'])
        else:
            try:
                self._proof(activation['request'], activation['proof'])
                require(state['consumed'].count(activation['proof']['message_id']) == 1, 'activation is not uniquely consumed')
            except (Refused, OSError, ValueError, KeyError, TypeError, subprocess.SubprocessError) as exc:
                raise Refused('外置盘授权凭据无法复核：' + str(exc)
                              + '；请恢复原官方日志及 zstd 后执行 retain，或 revoke 后重新请求本人授权') from exc
        return {'enabled': True, 'purpose': PURPOSE, 'request_id': activation['request']['request_id'],
                'thread_id': activation['request']['thread_id']}

    def authorize_path(self, value, *, allow_volume_scope=False):
        p = Path(value)
        if VOLUMES_ROOT not in p.parents and p != VOLUMES_ROOT:
            return None
        if not self.status()['enabled']:
            return None
        p = canonical_path(str(value))
        relative = p.relative_to(VOLUMES_ROOT)
        require(len(relative.parts) >= (1 if allow_volume_scope else 2), 'volume root operation rejected')
        volume = VOLUMES_ROOT / relative.parts[0]
        require(volume.is_dir() and volume.resolve() == volume and self.is_mount(volume), 'not a real mounted volume')
        s = volume.stat(); key = (str(volume), s.st_dev, s.st_ino)
        if key not in self._volume_cache:
            info = self.query_disk(volume)
            require(info.get('Internal') is False and info.get('Writable') is True
                    and info.get('MountPoint') == str(volume) and isinstance(info.get('VolumeUUID'), str)
                    and bool(info['VolumeUUID']), 'volume must be external, writable and match its current mount point')
            self._volume_cache[key] = {'mount_point': str(volume), 'volume_uuid': info['VolumeUUID'],
                                       'device': s.st_dev, 'inode': s.st_ino}
        return dict(self._volume_cache[key])


_DEFAULT = None


def default_policy():
    global _DEFAULT
    if _DEFAULT is None:
        _DEFAULT = StoragePermissions()
    return _DEFAULT


def authorize_path(value, *, allow_volume_scope=False):
    return default_policy().authorize_path(value, allow_volume_scope=allow_volume_scope)


def refresh():
    default_policy().refresh()


def main(argv=None):
    parser = argparse.ArgumentParser(description='外置磁盘路径资格：默认关闭，具体任务仍须精确授权')
    parser.add_argument('action', choices=['request', 'activate', 'retain', 'status', 'revoke'])
    parser.add_argument('request_id', nargs='?')
    args = parser.parse_args(argv)
    policy = default_policy()
    if args.action == 'activate':
        require(bool(args.request_id), 'activate requires request_id')
        return policy.activate(args.request_id)
    require(args.request_id is None, 'unexpected request_id')
    return getattr(policy, args.action)()


if __name__ == '__main__':
    try:
        print(json.dumps(main(), ensure_ascii=False))
    except (Refused, OSError, ValueError, KeyError, TypeError, subprocess.SubprocessError) as exc:
        print(json.dumps({'enabled': False, 'refused': str(exc)}, ensure_ascii=False), file=sys.stderr)
        sys.exit(1)
