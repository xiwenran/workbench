#!/usr/bin/env python3
"""Bounded cleanup closeout. Local session/runtime integrity is a trust assumption.

No standalone OS identity guarantee. The hook constrains the shell invocation;
this helper rechecks official records and runtime context as defense in depth.
"""
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import secrets
import shlex
import stat
import struct
import subprocess
import sys

sys.path.insert(0, str(Path(__file__).resolve().parent))
import storage_permissions

LIVE_HELPER = str(Path(__file__).resolve())
PYTHON = '/Library/Frameworks/Python.framework/Versions/3.13/bin/python3'
SESSION_ROOT = Path.home() / '.codex/sessions'
REQUEST = re.compile(r'[a-f0-9]{16}')
CANDIDATE = re.compile(r'<cleanup-candidate>\s*(\{.*?\})\s*</cleanup-candidate>', re.S)
PROTECTED = {'.git', '.env', '.ssh'}


class Refused(RuntimeError):
    pass


class PreflightRefused(Refused):
    def __init__(self, reason, request_id, thread_id):
        super().__init__(reason)
        self.request_id = request_id
        self.thread_id = thread_id


UNIQUE_EXECUTION_ERROR = 'execute must be the unique current pending official tool call; consumed or unbound request'


def require(condition, reason):
    if not condition:
        raise Refused(reason)


def digest(value):
    return hashlib.sha256(json.dumps(value, sort_keys=True, separators=(',', ':'), ensure_ascii=False).encode()).hexdigest()


def strict_path(value):
    require(isinstance(value, str) and value.startswith('/') and '\x00' not in value, 'absolute path required')
    p = Path(value)
    require(str(p) == value and '..' not in p.parts and not any(c in value for c in '*?[]{}\n'), 'noncanonical path')
    require(not any(x in PROTECTED or x.startswith('.env') or x.endswith(('.key', '.pem')) or 'credentials' in x.lower() or 'secrets' in x.lower() for x in p.parts), 'protected path')
    return p


def identity(p):
    s = p.lstat()
    require(not stat.S_ISLNK(s.st_mode), 'symlink rejected')
    require(stat.S_ISREG(s.st_mode) or stat.S_ISDIR(s.st_mode), 'special file rejected')
    return [s.st_dev, s.st_ino, stat.S_IFMT(s.st_mode)]


ENGLISH_DELIVERY_ROOT = Path('/Volumes/西里/英语专题资料')
ENGLISH_DELIVERY_OBSOLETE_NAMES = frozenset({
    '旧版留存-20261020', '旧版留存-20261020补充前',
    '旧版留存-20261020视觉返修前', '资料导航.html', '资料导航.md',
})
ENGLISH_DELIVERY_KEEP_NAMES = frozenset({
    '00-资料总入口.html', '七选五专题', '完型填空专题', '应用文写作专题',
    '英语语法专题', '语法填空专题', '读后续写专题', '长难句专题', '阅读理解专题',
})


def registered_project_scope(candidate, workspace):
    """The root conversation judges authorization; this freezes its exact path registration."""
    if 'authorized_targets' not in candidate:
        return False
    scope = strict_path(candidate['scope'])
    paths = [item['path'] for item in candidate['targets']]
    require(isinstance(candidate['authorized_targets'], list) and candidate['authorized_targets'] == paths,
            'cross-project registration must exactly match target paths')
    if scope == ENGLISH_DELIVERY_ROOT:
        require(workspace == Path.home() / 'teacher', 'English delivery cleanup requires teacher workspace')
        require(scope.is_dir() and scope.resolve() == scope, 'English delivery root must be canonical')
        require(paths and all(strict_path(p).parent == scope and strict_path(p).name in ENGLISH_DELIVERY_OBSOLETE_NAMES
                              for p in paths), 'English delivery cleanup is limited to the approved obsolete entries')
        require({item['path'] for item in candidate['keep']} == {str(scope / name) for name in ENGLISH_DELIVERY_KEEP_NAMES},
                'English delivery cleanup must retain all current topics and the main entry')
        return True
    try:
        external = storage_permissions.authorize_path(str(scope), allow_volume_scope=True)
    except (storage_permissions.Refused, OSError, ValueError, KeyError, TypeError, subprocess.SubprocessError) as exc:
        raise Refused('external storage qualification failed: ' + str(exc)) from exc
    if external is not None:
        require(scope.is_dir() and scope.resolve() == scope, 'external scope must be a canonical directory')
        return True
    require(scope != workspace and scope.parent == workspace.parent, 'registered scope must be a sibling project root')
    require(scope.is_dir() and scope.resolve() == scope, 'registered project root must be a canonical directory')
    require(any(p.is_file() and not p.is_symlink() for p in (scope / 'CLAUDE.md', scope / 'AGENTS.md')),
            'registered project requires a regular project instruction file')
    return True


EXTERNAL_NOTES_ROOT = Path('/Volumes/西里/教师资料/笔记成品/引流号/初中')


def registered_draft_scope(candidate, workspace):
    """Exact single-note closeout; official root authorization still applies."""
    require(workspace == Path.home() / 'teacher', 'draft cleanup requires teacher workspace')
    scope = strict_path(candidate['scope'])
    require(scope == EXTERNAL_NOTES_ROOT and scope.resolve() == scope and scope.is_dir(),
            'external scope must be the canonical junior note output root')
    targets = candidate['targets']
    require(len(targets) == 1 and candidate.get('authorized_targets') == [targets[0]['path']],
            'draft closeout requires one exactly registered target')
    target = strict_path(targets[0]['path'])
    relative = target.relative_to(scope) if scope in target.parents else None
    require(relative is not None and len(relative.parts) == 3 and relative.parts[0] in ('七上','八上','九上')
            and relative.parts[2].startswith('实拍'), 'target must be one junior note variant directory')
    receipt = candidate['artifact_receipt']
    require(isinstance(receipt,dict) and set(receipt) == {'path','sha256'}, 'invalid draft receipt reference')
    path = strict_path(receipt['path'])
    require(path.parent == workspace / '.tmp/douyin-drafts' and path.suffix == '.json', 'receipt outside draft state directory')
    identity(path)
    raw = read_manifest_file(path)
    require(hashlib.sha256(raw).hexdigest() == receipt['sha256'], 'draft receipt changed')
    state = json.loads(raw)
    check = state.get('verification',{})
    require(state.get('source') == str(target) and state.get('cleanup_authorized') is True,
            'draft cleanup lacks matching source or authorization')
    mode = state.get('cleanup_mode', 'verified')
    require(mode in ('verified', 'discard_unverified'), 'unknown draft cleanup mode')
    if mode == 'discard_unverified':
        require(state.get('status') == 'saved_unverified', 'discard requires saved unverified draft')
    else:
        require(state.get('status') == 'verified', 'draft cleanup requires verification')
        require(all(check.get(k) is True for k in ('title','tags','cover','music_retained'))
                and check.get('published') is False and bool(check.get('visual_review')),
                'draft closeout verification incomplete')
    images = state.get('images',[])
    require(images and (mode == 'discard_unverified' or check.get('image_count') == len(images)),
            'draft image count mismatch')
    require([item['path'] for item in candidate['keep']] == state.get('cleanup_keep')
            and bool(state.get('cleanup_keep')), 'keep paths differ from authorized draft receipt')
    for item in candidate['keep']:
        keep = strict_path(item['path'])
        require(keep.parent == target.parent and keep != target, 'keep must be another variant of the same material')
    if target.exists():
        require(target.is_dir(), 'draft target must be a directory')
        expected = {i['source']: i['sha256'] for i in images}
        actual = {str(p) for p in target.iterdir()}
        extras = actual - set(expected)
        for value in extras:
            p = strict_path(value)
            require(p.name.startswith('._') and str(p.with_name(p.name[2:])) in expected
                    and p.is_file() and not p.is_symlink()
                    and read_manifest_file(p)[:4] == bytes.fromhex('00051607'), 'unexpected draft sidecar')
        require(len(expected) == len(images) and set(expected) <= actual,
                'draft directory contains unexpected or missing files')
        for value, expected_sha in expected.items():
            p = strict_path(value)
            require(p.parent == target and p.is_file() and not p.is_symlink(), 'invalid draft image path')
            require(hashlib.sha256(read_manifest_file(p)).hexdigest() == expected_sha, 'draft image changed')
    return True


# Explicitly verified generated artifacts, not declarations supplied by a target tree.
TRUSTED_PUBLIC_CA_BUNDLES = {
    'xhsbj/.tmp/protection/research-downloads-20261021-2decc69/work/replaced-application/工作台.app':
        'Contents/Resources/runtime-resources/rongjing/darwin-arm64/_internal/certifi/cacert.pem',
    'xhsbj/.tmp/protection/research-downloads-20261021-2decc69/dist/工作台-darwin-arm64/工作台.app':
        'Contents/Resources/runtime-resources/rongjing/darwin-arm64/_internal/certifi/cacert.pem',
    'xhsbj/.tmp/protection/research-sharing-20261021-0ab9d8d/dist/工作台-darwin-arm64/工作台.app':
        'Contents/Resources/runtime-resources/rongjing/darwin-arm64/_internal/certifi/cacert.pem',
    'xhsbj/.tmp/protection/tuyan-cloud-publisher-20261019/dist':
        '图言-darwin-arm64/图言.app/Contents/Resources/runtime-resources/rongjing/darwin-arm64/_internal/certifi/cacert.pem',
    'xhsbj/.tmp/workbuddy-20261020-a3ec7d5/failed-packager-worker':
        '_internal/certifi/cacert.pem',
    'xhsbj/.tmp/workbuddy-20261020-a3ec7d5/stage':
        'resources/rongjing/darwin-arm64/_internal/certifi/cacert.pem',
    'xhsbj/dist/electron/workbuddy-a3ec7d5/工作台-darwin-arm64/工作台.app':
        'Contents/Resources/app/resources/rongjing/darwin-arm64/_internal/certifi/cacert.pem',
}


def bundled_public_ca(root, path):
    if path.name != 'cacert.pem':
        return False
    home = Path.home()
    return any(root == home / directory and path == root / relative
               for directory, relative in TRUSTED_PUBLIC_CA_BUNDLES.items())


def verified_english_build_link(root, path, target):
    """One verified build-only link; snapshot the link without following it."""
    home = Path.home()
    expected_root = home / 'teacher/.tmp/english-notes-20261023'
    return (root == expected_root
            and path == expected_root / 'rule-change-baseline/zhifa/clean-snapshot/node_modules'
            and target == str(home / 'zhifa/node_modules'))


# Reviewed public distribution bytes: certifi CA-only bundles and CPython
# 3.13 secrets.py (the random-token implementation, not user secret storage).
# A new runtime version requires a reviewed pin update, never trust-on-first-use.
PUBLIC_RUNTIME_HASHES = {
    'video/python-packages/certifi/cacert.pem':
        '2ef52ad56b4803e264045c915e55c236cbfa045b84b81efefc218a19eb44bd2b',
    'echo/runtime/darwin-arm64/python/lib/python3.13/secrets.py':
        '277000574358a6ecda4bb40e73332ae81a3bc1c8e1fa36f50e5c6a7d4d3f0f17',
    'echo/runtime/darwin-arm64/python/lib/python3.13/site-packages/pip/_vendor/certifi/cacert.pem':
        '50f79f98dac192b20dbf73f35c56f0b0c557ab267ff5199d1117cc1180b70785',
    'rongjing/darwin-arm64/_internal/certifi/cacert.pem':
        'fc9165a12403263e7ebfbdad7be7a3eac0fa5d325d3c70465f28d3690072ca28',
}


def verified_rollback_public_files(root):
    """Use an installed-and-verified receipt, signed bundles and exact hashes.

    This applies only to a registered rollback application. Known public runtime
    files must still equal the current installed resource; arbitrary key names
    and additional protected entries remain rejected by the ordinary walk.
    """
    if root.suffix != '.app' or root.parent.name != 'rollback' or root.parent.parent.name != 'work':
        return frozenset()
    work = root.parent.parent
    run = work.parent
    if run.parent.name != 'protection' or run.parent.parent.name != '.tmp':
        return frozenset()
    receipt_path = work / 'installation-receipt.json'
    if not receipt_path.exists():
        return frozenset()
    receipt = json.loads(read_manifest_file(receipt_path))
    require(receipt.get('ownedRunRoot') == str(run) and receipt.get('rollback') == str(root), 'rollback registration mismatch')
    require(receipt.get('installed') is True and receipt.get('productionRuntimeVerified') is True
            and (receipt.get('runtimeResourcesIdentical') is True or receipt.get('publicRuntimeResourcesIdentical') is True),
            'rollback requires verified installed runtime')
    installed = strict_path(receipt.get('installedPath'))
    require(installed == Path('/Applications') / root.name and installed.resolve() == installed
            and root.resolve() == root, 'rollback application identity mismatch')
    def sha(file):
        h = hashlib.sha256()
        with file.open('rb') as stream:
            for block in iter(lambda: stream.read(1024 * 1024), b''):
                h.update(block)
        return h.hexdigest()
    for app, field in ((root, 'previousArchiveSha256'), (installed, 'candidateArchiveSha256')):
        for ancestor in (app, *app.parents):
            require(not ancestor.is_symlink(), 'rollback bundle ancestor is a symlink')
        try:
            subprocess.run(['/usr/bin/codesign', '--verify', '--deep', '--strict', str(app)],
                           check=True, capture_output=True, text=True)
        except (OSError, subprocess.SubprocessError) as exc:
            raise Refused('rollback signature verification failed: ' + str(exc)) from exc
        archive = app / 'Contents/Resources/app.asar'
        require(archive.is_file() and not archive.is_symlink() and sha(archive) == receipt.get(field), 'rollback archive hash mismatch')
    matched = set()
    for relative, expected_sha in PUBLIC_RUNTIME_HASHES.items():
        suffix = Path('Contents/Resources/runtime-resources') / relative
        candidate, current = root / suffix, installed / suffix
        if not candidate.exists():
            continue
        for file in (candidate, current):
            require(file.is_file() and not file.is_symlink(), 'public runtime file must be regular')
            require(all(not ancestor.is_symlink() for ancestor in file.parents), 'public runtime ancestor is a symlink')
            require(file.stat().st_nlink == 1, 'public runtime hardlink rejected')
        require(sha(candidate) == sha(current) == expected_sha, 'public runtime file differs from reviewed distribution bytes')
        matched.add(candidate)
    return frozenset(matched)


def snapshot(value):
    """Metadata tree, not content backup; ctime catches ordinary in-place changes.

    Does not defeat malicious concurrent changes between this scan and trash.
    """
    p = strict_path(value)
    try:
        external = storage_permissions.authorize_path(str(p))
    except (storage_permissions.Refused, OSError, ValueError, KeyError, TypeError, subprocess.SubprocessError) as exc:
        raise Refused('external storage qualification failed: ' + str(exc)) from exc
    ancestors = [[str(a), identity(a)] for a in reversed(p.parents)]
    rows = []
    rollback_public = verified_rollback_public_files(p)
    def walk(q):
        # 冻结程序随包携带的 certifi 公共根证书只参与元数据快照。
        # 不读取证书内容；其他敏感文件名及根／祖先限制保持。
        public_ca = bundled_public_ca(p, q) or q in rollback_public
        strict_path(str(q.parent) if public_ca else str(q))
        if external is not None:
            try:
                storage_permissions.protect_path(q.parent if public_ca else q)
            except storage_permissions.Refused as exc:
                raise Refused('protected external tree entry: ' + str(exc)) from exc
        s = q.lstat()
        if public_ca:
            require(stat.S_ISREG(s.st_mode), 'public CA must be a regular bundled file')
        if stat.S_ISLNK(s.st_mode):
            require(q != p, 'symlink root rejected')
            target = os.readlink(q)
            destination = Path(os.path.normpath(os.path.join(str(q.parent), target)))
            require(verified_english_build_link(p, q, target)
                    or (not os.path.isabs(target) and (destination == p or p in destination.parents)),
                    'symlink outside selected root rejected')
            rows.append([str(q.relative_to(p)), [s.st_dev, s.st_ino, stat.S_IFMT(s.st_mode)], s.st_size, s.st_mtime_ns, s.st_ctime_ns, stat.S_IMODE(s.st_mode), hashlib.sha256(os.fsencode(target)).hexdigest()])
            return
        ident = identity(q)
        rows.append([str(q.relative_to(p)), ident, s.st_size, s.st_mtime_ns, s.st_ctime_ns, stat.S_IMODE(s.st_mode)])
        if stat.S_ISDIR(s.st_mode):
            for child in sorted(q.iterdir()):
                walk(child)
    walk(p)
    return {'ancestors': ancestors, 'tree_sha256': digest(rows), 'identity': identity(p), **({'external_volume': external} if external is not None else {})}


def message_text(payload):
    blocks = payload.get('content', [])
    require(isinstance(blocks, list), 'invalid message content')
    return '\n'.join(x.get('text', '') for x in blocks if x.get('type') in ('input_text', 'output_text', 'text'))


def official_events(thread, session_root=SESSION_ROOT):
    require(bool(re.fullmatch(r'[a-f0-9-]{36}', thread or '')), 'runtime thread unavailable')
    volumes = []
    for path in sorted(session_root.glob('**/*.jsonl')):
        # Filename is a discovery hint only; authoritative identity is session_meta.
        if thread not in path.name:
            continue
        require(not path.is_symlink(), 'session symlink rejected')
        with path.open(encoding='utf-8') as f:
            records = [json.loads(line) for line in f if line.strip()]
        metas = [x['payload'] for x in records if x.get('type') == 'session_meta']
        require(len(metas) == 1, 'missing or ambiguous session identity')
        if metas[0].get('id') != thread:
            continue
        volumes.append((path, metas[0], records))
    require(bool(volumes), 'official thread records unavailable')
    events = []
    seen = set()
    root_cwd = None
    for path, meta, records in volumes:
        require(meta.get('thread_source') != 'subagent' and not isinstance(meta.get('source'), dict), 'subagent cleanup rejected')
        cwd = str(strict_path(meta.get('cwd')))
        require(root_cwd is None or root_cwd == cwd, 'workspace drift between volumes')
        root_cwd = cwd
        for rec in records:
            if rec.get('type') != 'response_item':
                continue
            key = json.dumps(rec, sort_keys=True)
            if key not in seen:
                seen.add(key); events.append(rec)
    events.sort(key=lambda x: x.get('timestamp', ''))
    return Path(root_cwd), events, {str(p.resolve()) for p, _, _ in volumes}


def validate_manifest(candidate, workspace, thread):
    fields = {'candidate_id', 'thread_id', 'workspace', 'operation', 'scope', 'targets', 'keep', 'manifest_sha256'}
    require(set(candidate) in (fields, fields | {'authorized_targets'}, fields | {'authorized_targets','artifact_receipt'}), 'candidate schema mismatch')
    require(REQUEST.fullmatch(candidate['candidate_id']) is not None, 'invalid request id')
    require(candidate['manifest_sha256'] == digest({k: v for k, v in candidate.items() if k != 'manifest_sha256'}), 'manifest hash mismatch')
    require(candidate['workspace'] == str(workspace), 'workspace mismatch')
    registered = registered_draft_scope(candidate, workspace) if 'artifact_receipt' in candidate else registered_project_scope(candidate, workspace)
    require(registered or candidate['scope'] == str(workspace), 'workspace mismatch')
    require(candidate['thread_id'] == thread, 'candidate belongs to another runtime thread')
    require(candidate['operation'] == 'trash' and candidate['targets'] and candidate['keep'], 'trash targets and explicit keep items required')
    paths = []
    for group in ('targets', 'keep'):
        for item in candidate[group]:
            require(set(item) == {'path', 'snapshot'}, 'path schema mismatch')
            p = strict_path(item['path'])
            scope = strict_path(candidate['scope'])
            require(group == 'keep' or (p != scope and scope in p.parents), 'path outside workspace or workspace root')
            paths.append((group, p))
    require(len({p for _, p in paths}) == len(paths), 'duplicate path')
    for i, (kind, p) in enumerate(paths):
        for other_kind, q in paths[i+1:]:
            require(p not in q.parents and q not in p.parents, 'overlapping targets or keep items')
    return candidate


def candidate_path(workspace, request_id):
    require(REQUEST.fullmatch(request_id) is not None, 'invalid request id')
    return workspace / '.echo/cleanup-candidates' / (request_id + '.json')


def reference_for(candidate, path, raw):
    return {'candidate_id': candidate['candidate_id'], 'thread_id': candidate['thread_id'],
            'workspace': candidate['workspace'], 'manifest_path': str(path),
            'file_sha256': hashlib.sha256(raw).hexdigest(),
            'manifest_sha256': candidate['manifest_sha256'],
            'target_count': len(candidate['targets']), 'keep_count': len(candidate['keep'])}


def read_manifest_file(path):
    path = strict_path(str(path))
    for ancestor in reversed(path.parents):
        identity(ancestor)
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW)
    with os.fdopen(fd, 'rb') as f:
        require(stat.S_ISREG(os.fstat(f.fileno()).st_mode), 'manifest must be a regular file')
        return f.read()


def load_reference(reference, workspace, thread):
    require(set(reference) == {'candidate_id', 'thread_id', 'workspace', 'manifest_path',
                              'file_sha256', 'manifest_sha256', 'target_count', 'keep_count'}, 'reference schema mismatch')
    path = strict_path(reference['manifest_path'])
    require(path == candidate_path(workspace, reference['candidate_id']), 'manifest path mismatch')
    raw = read_manifest_file(path)
    candidate = validate_manifest(json.loads(raw), workspace, thread)
    require(reference == reference_for(candidate, path, raw), 'reference hash or summary mismatch')
    require(type(reference['target_count']) is int and type(reference['keep_count']) is int, 'invalid summary counts')
    return candidate


def store_candidate(candidate, workspace):
    path = candidate_path(workspace, candidate['candidate_id'])
    for ancestor in (workspace, workspace / '.echo', path.parent):
        if ancestor.exists() or ancestor.is_symlink():
            require(ancestor.is_dir() and not ancestor.is_symlink(), 'unsafe candidate directory')
    path.parent.mkdir(parents=True, exist_ok=True)
    raw = json.dumps(candidate, ensure_ascii=False, sort_keys=True, separators=(',', ':')).encode()
    try:
        fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
    except FileExistsError:
        reference = reference_for(candidate, path, raw)
        require(load_reference(reference, workspace, candidate['thread_id']) == candidate, 'candidate id reused')
        return reference
    with os.fdopen(fd, 'wb') as f:
        f.write(raw); f.flush(); os.fsync(f.fileno())
    return reference_for(candidate, path, raw)


def official_command_args(payload):
    """Decode one literal tool invocation, never execute JavaScript.

    Only a flat object of scalar literals is accepted. Identifiers are allowed
    as property names; expressions, duplicate keys and additional calls fail.
    """
    require(payload.get('type') == 'custom_tool_call'
            and payload.get('name') in ('functions.exec', 'exec'), 'unsupported official tool')
    code = payload.get('input', '')
    require(isinstance(code, str), 'tool input must be text')
    match = re.fullmatch(r'\s*text\(\s*await\s+tools\.exec_command\(\s*(\{.*\})\s*\)\s*\)\s*;?\s*', code, re.S)
    require(match is not None, 'unsupported tool wrapper')
    source = match[1]
    pos = 0

    def whitespace():
        nonlocal pos
        while pos < len(source) and source[pos].isspace():
            pos += 1

    def string():
        nonlocal pos
        quote = source[pos]
        pos += 1
        result = []
        escapes = {'n': '\n', 'r': '\r', 't': '\t', 'b': '\b', 'f': '\f',
                   '/': '/', '"': '"', "'": "'", '\\': '\\'}
        while pos < len(source):
            char = source[pos]
            pos += 1
            if char == quote:
                return ''.join(result)
            require(ord(char) >= 32, 'control character in literal')
            if char == '\\':
                require(pos < len(source), 'unfinished escape')
                char = source[pos]
                pos += 1
                if char == 'u':
                    digits = source[pos:pos + 4]
                    require(re.fullmatch(r'[a-fA-F0-9]{4}', digits) is not None, 'invalid unicode escape')
                    result.append(chr(int(digits, 16)))
                    pos += 4
                else:
                    require(char in escapes, 'unsupported string escape')
                    result.append(escapes[char])
            else:
                result.append(char)
        raise Refused('unterminated string')

    args = {}
    pos = 1
    whitespace()
    while pos < len(source) and source[pos] != '}':
        if source[pos] in ('"', "'"):
            key = string()
        else:
            key_match = re.match(r'[A-Za-z_$][A-Za-z0-9_$]*', source[pos:])
            require(key_match is not None, 'literal property name required')
            key = key_match[0]
            pos += len(key)
        require(key not in args, 'duplicate tool parameter')
        whitespace()
        require(pos < len(source) and source[pos] == ':', 'property colon required')
        pos += 1
        whitespace()
        require(pos < len(source), 'literal value required')
        if source[pos] in ('"', "'"):
            value = string()
        else:
            try:
                value, end = json.JSONDecoder(parse_constant=lambda value: (_ for _ in ()).throw(ValueError('nonliteral constant'))).raw_decode(source[pos:])
            except ValueError as exc:
                raise Refused('scalar literal required') from exc
            require(value is None or type(value) in (bool, int, float), 'scalar literal required')
            pos += end
        args[key] = value
        whitespace()
        require(pos < len(source) and source[pos] in ',}', 'literal separator required')
        if source[pos] == ',':
            pos += 1
            whitespace()
        else:
            break
    require(pos == len(source) - 1 and source[pos] == '}', 'invalid object end')
    return args


def official_prepare_args(payload, workspace):
    if payload.get('type') != 'custom_tool_call' or payload.get('name') not in ('functions.exec', 'exec'):
        return None
    try:
        args = official_command_args(payload)
        require(set(args) <= {'cmd', 'workdir', 'yield_time_ms', 'max_output_tokens', 'sandbox_permissions', 'justification'}, 'unsupported prepare parameters')
        require(args.get('workdir') == str(workspace) and valid_sandbox_parameters(args), 'prepare workspace or permissions mismatch')
        parts = command_parts(args.get('cmd'))
        require(parts[2] == 'prepare', 'not prepare')
        return parts[3]
    except (Refused, ValueError, TypeError):
        return None


def prepare_result(payload, recipe, workspace, thread):
    blocks = payload.get('output')
    if not isinstance(blocks, list) or len(blocks) != 2 or any(not isinstance(b, dict) or b.get('type') != 'input_text' for b in blocks):
        return None
    if not re.fullmatch(r'Script completed\nWall time [0-9.]+ seconds\nOutput:\n', blocks[0].get('text', '')):
        return None
    outer = decode_transport_json(blocks[1].get('text', ''))
    if not isinstance(outer, dict) or type(outer.get('exit_code')) is not int or outer['exit_code'] != 0:
        return None
    text = outer.get('output', '')
    obj = decode_transport_json(text)
    if isinstance(obj, dict) and 'candidate_id' in obj:
        return load_reference(obj, workspace, thread) if 'manifest_path' in obj else validate_manifest(obj, workspace, thread)
    # Legacy transport truncation is useful only as a cryptographic commitment:
    # both endpoints must be unique, and the rebuilt complete snapshot must hash identically.
    prefix = re.match(r'^Warning: truncated output \(original token count: [0-9]+\)\nTotal output lines: 1\n\n\{"candidate_id": "([a-f0-9]{16})", "thread_id": "([a-f0-9-]{36})", "workspace": "([^"\n]+)", "scope": "([^"\n]+)", "operation": "trash", "targets": ', text)
    tail = re.search(r', "manifest_sha256": "([a-f0-9]{64})"\}\n?$', text)
    if not prefix or not tail:
        return None
    require(len(re.findall(r'"candidate_id"\s*:', text)) == 1 and len(re.findall(r'"manifest_sha256"\s*:', text)) == 1, 'ambiguous truncated commitment')
    require(prefix[2] == thread and prefix[3] == str(workspace) and prefix[4] == str(workspace), 'legacy prepare binding mismatch')
    path = candidate_path(workspace, prefix[1])
    for directory in (workspace / '.echo', path.parent):
        if os.path.lexists(directory):
            require(directory.is_dir() and not directory.is_symlink(), 'unsafe candidate directory')
    if os.path.lexists(path):
        candidate = validate_manifest(json.loads(read_manifest_file(path)), workspace, thread)
        require(candidate['candidate_id'] == prefix[1], 'legacy candidate id mismatch')
    else:
        candidate = build_candidate(recipe, workspace, thread, request_id=prefix[1])
    require(candidate['manifest_sha256'] == tail[1], 'legacy prepare snapshot or recipe changed')
    return candidate


def evidence(events, request_id, workspace, thread):
    """Load bound candidate evidence; the root conversation judges human authorization."""
    candidates = {}
    calls = {}
    output_counts = {}
    for event in events:
        p = event['payload']
        if p.get('type') in ('custom_tool_call_output', 'function_call_output'):
            output_counts[p.get('call_id')] = output_counts.get(p.get('call_id'), 0) + 1

    def register(obj):
        key = obj['candidate_id']
        require(key not in candidates or candidates[key] == obj, 'candidate id reused with different manifest')
        candidates[key] = obj

    for event in events:
        p = event['payload']
        recipe = official_prepare_args(p, workspace)
        if recipe is not None:
            call_id = p.get('call_id')
            require(call_id and call_id not in calls, 'ambiguous prepare call')
            calls[call_id] = recipe
        if p.get('type') in ('custom_tool_call_output', 'function_call_output') and p.get('call_id') in calls:
            require(output_counts[p['call_id']] == 1, 'ambiguous prepare output')
            obj = prepare_result(p, calls[p['call_id']], workspace, thread)
            if obj is not None:
                register(obj)
        if p.get('type') != 'message':
            continue
        role = p.get('role')
        text = message_text(p)
        if role == 'assistant':
            for match in CANDIDATE.finditer(text):
                try:
                    obj = json.loads(match.group(1))
                except ValueError:
                    continue
                if not isinstance(obj, dict) or 'candidate_id' not in obj:
                    continue
                if obj.get('candidate_id') != request_id and obj.get('thread_id') != thread:
                    continue
                register(load_reference(obj, workspace, thread) if 'manifest_path' in obj else validate_manifest(obj, workspace, thread))
    require(request_id in candidates, 'candidate not found')
    return candidates[request_id]


def runtime(env=None, session_root=SESSION_ROOT):
    env = os.environ if env is None else env
    thread = env.get('CODEX_THREAD_ID', '')
    workspace, events, paths = official_events(thread, session_root)
    require(Path.cwd().resolve() == workspace, 'execution cwd differs from official workspace')
    return thread, workspace, events, paths


def command_parts(command):
    require(isinstance(command, str) and not re.search(r'[$`|;&<>\n*?{}\[\]\\]', command), 'shell combinations or expansions rejected')
    parts = shlex.split(command)
    require(len(parts) == 4 and parts[:2] == [PYTHON, LIVE_HELPER] and parts[2] in ('prepare', 'preview', 'status', 'execute'), 'fixed cleanup command required')
    if parts[2] == 'prepare':
        strict_path(parts[3])
    else:
        require(REQUEST.fullmatch(parts[3]), 'invalid request id')
    require(command == ' '.join(parts), 'canonical invocation required')
    return parts


def valid_sandbox_parameters(args):
    permissions = args.get('sandbox_permissions', 'use_default')
    if permissions == 'require_escalated':
        justification = args.get('justification')
        return isinstance(justification, str) and bool(justification.strip()) and '\x00' not in justification
    return permissions == 'use_default' and 'justification' not in args


def validate_hook(payload, env=None, session_root=SESSION_ROOT):
    env = os.environ if env is None else env
    require(payload.get('tool_name') == 'Bash', 'Bash hook required')
    inp = payload.get('tool_input', {})
    require(set(inp) <= {'cmd', 'command', 'workdir', 'cwd', 'yield_time_ms', 'max_output_tokens', 'timeout', 'description', 'login', 'tty', 'sandbox_permissions', 'justification'}, 'unsupported tool parameters')
    require(valid_sandbox_parameters(inp), 'invalid sandbox permissions or justification')
    command = inp.get('command') or inp.get('cmd', '')
    parts = command_parts(command)
    # Hook processes need not inherit the execution process's CODEX_THREAD_ID.
    # Identity comes from the trusted outer event, never similarly named tool args.
    thread = payload.get('session_id', '')
    workspace, events, paths = official_events(thread, session_root)
    runtime_thread = env.get('CODEX_THREAD_ID', '')
    require(not runtime_thread or runtime_thread == thread, 'hook/runtime thread mismatch')
    transcript = payload.get('transcript_path', '')
    require(isinstance(transcript, str) and bool(transcript), 'hook transcript missing')
    transcript_path = Path(transcript)
    require(transcript_path.is_absolute() and not transcript_path.is_symlink(), 'hook transcript must be an official absolute nonsymlink path')
    require(str(transcript_path) in paths and str(transcript_path.resolve()) == str(transcript_path), 'hook transcript is not current official thread')
    require(payload.get('cwd') == str(workspace), 'hook workspace mismatch')
    require(inp.get('workdir', inp.get('cwd', str(workspace))) == str(workspace), 'tool workspace mismatch')
    require(not payload.get('agent_id'), 'subagent hook rejected')
    if parts[2] == 'prepare':
        read_recipe(parts[3], workspace, thread)
    elif parts[2] != 'status':
        evidence(events, parts[3], workspace, thread)
    return parts


def read_recipe(recipe_path, workspace, thread):
    storage_permissions.refresh()
    path = strict_path(recipe_path)
    require(workspace in path.parents, 'recipe must be inside current workspace')
    for ancestor in reversed(path.parents):
        identity(ancestor)
    require(stat.S_ISREG(path.lstat().st_mode), 'recipe must be a regular file')
    identity(path)
    recipe = json.loads(path.read_text(encoding='utf-8'))
    require(isinstance(recipe, dict) and {'targets', 'keep'} <= set(recipe) <= {'targets', 'keep', 'scope', 'authorized_targets', 'artifact_receipt'}, 'recipe requires targets and keep arrays with optional bounded scope and exact target registration')
    require(all(isinstance(recipe[k], list) and recipe[k] and all(isinstance(p, str) for p in recipe[k]) for k in ('targets', 'keep')), 'nonempty path arrays required')
    candidate = {'candidate_id': secrets.token_hex(8), 'thread_id': thread,
                 'workspace': str(workspace), 'scope': recipe.get('scope', str(workspace)), 'operation': 'trash',
                 'targets': [{'path': p, 'snapshot': None} for p in recipe['targets']],
                 'keep': [{'path': p, 'snapshot': None} for p in recipe['keep']]}
    if 'authorized_targets' in recipe:
        candidate['authorized_targets'] = recipe['authorized_targets']
    if 'artifact_receipt' in recipe:
        candidate['artifact_receipt'] = recipe['artifact_receipt']
    candidate['manifest_sha256'] = digest(candidate)
    validate_manifest(candidate, workspace, thread)
    return candidate


def build_candidate(recipe_path, workspace, thread, request_id=None):
    candidate = read_recipe(recipe_path, workspace, thread)
    if request_id is not None:
        candidate['candidate_id'] = request_id
    for group in ('targets', 'keep'):
        for item in candidate[group]:
            item['snapshot'] = snapshot(item['path'])
    candidate['manifest_sha256'] = digest({k: v for k, v in candidate.items() if k != 'manifest_sha256'})
    return validate_manifest(candidate, workspace, thread)


def prepare(recipe_path, workspace, thread):
    return store_candidate(build_candidate(recipe_path, workspace, thread), workspace)


def check_snapshots(candidate):
    storage_permissions.refresh()
    for group in ('targets', 'keep'):
        for item in candidate[group]:
            require(snapshot(item['path']) == item['snapshot'], 'filesystem snapshot changed: ' + item['path'])


def state_dir(workspace):
    p = workspace / '.echo/cleanup-requests'
    # Execution cache is not authorization; reject symlink ancestors before writing it.
    for a in (workspace, workspace / '.echo', p):
        if a.exists() or a.is_symlink():
            require(a.is_dir() and not a.is_symlink(), 'unsafe state directory')
    p.mkdir(parents=True, exist_ok=True)
    return p


def write_state(path, value):
    # Locked append-only request lifecycle; O_EXCL creation below prevents replay.
    fd = os.open(path, os.O_WRONLY | os.O_TRUNC | os.O_NOFOLLOW)
    with os.fdopen(fd, 'w', encoding='utf-8') as f:
        json.dump(value, f, ensure_ascii=False); f.flush(); os.fsync(f.fileno())


def decode_transport_json(text):
    try:
        return json.loads(text)
    except (ValueError, TypeError):
        # Official output can contain one extra transport escaping layer.
        try:
            return json.loads(json.loads('"' + text + '"'))
        except (ValueError, TypeError):
            return None


def completed_preflight_refusal(output, legacy_newline, request_id, thread):
    blocks = output.get('output')
    if not isinstance(blocks, list) or len(blocks) != 2 or any(not isinstance(b, dict) or b.get('type') != 'input_text' for b in blocks):
        return False
    if not re.fullmatch(r'Script completed\nWall time [0-9.]+ seconds\nOutput:\n', blocks[0].get('text', '')):
        return False
    outer = decode_transport_json(blocks[1].get('text', ''))
    if not isinstance(outer, dict) or type(outer.get('exit_code')) is not int or outer['exit_code'] != 1:
        return False
    refusal = decode_transport_json(outer.get('output', ''))
    if isinstance(refusal, dict) and refusal.get('code') == 'execution_binding_not_unique':
        refusal = {key: value for key, value in refusal.items() if key != 'code'}
    if refusal == {'refused': UNIQUE_EXECUTION_ERROR}:
        # The old strict regex necessarily refused this raw newline wrapper at
        # its FIRST guard. A canonical legacy error cannot prove its phase.
        return legacy_newline
    return thread is not None and refusal == {
        'refused': UNIQUE_EXECUTION_ERROR, 'phase': 'preflight',
        'request_id': request_id, 'thread_id': thread, 'side_effects': False,
    }


def completed_hook_refusal(output, request_id, thread):
    blocks = output.get('output')
    if thread is None or not isinstance(blocks, list) or len(blocks) != 2 or any(not isinstance(b, dict) or b.get('type') != 'input_text' for b in blocks):
        return False
    if not re.fullmatch(r'Script failed\nWall time [0-9.]+ seconds\nOutput:\n', blocks[0].get('text', '')):
        return False
    command = ' '.join([PYTHON, LIVE_HELPER, 'execute', request_id])
    prefix = 'Script error:\nCommand blocked by PreToolUse hook: ⛔ Echo[Codex] 清理入口拒绝：'
    text = blocks[1].get('text', '')
    if any(text == prefix + reason + '. Command: ' + command
           for reason in ('candidate not found', 'related human instruction requires clarification')):
        return True
    missing = re.fullmatch(re.escape(prefix + '[Errno 2] No such file or directory: ') + r"'(/[^'\n]+)'" + re.escape('. Command: ' + command), text)
    if missing is None:
        return False
    try:
        strict_path(missing[1])
    except Refused:
        return False
    return True


def running_execution_receipt(payload):
    blocks = payload.get('output')
    if not isinstance(blocks, list) or len(blocks) != 2 or any(not isinstance(b, dict) or b.get('type') != 'input_text' for b in blocks):
        return False
    if not re.fullmatch(r'Script completed\nWall time [0-9.]+ seconds\nOutput:\n', blocks[0].get('text', '')):
        return False
    receipt = decode_transport_json(blocks[1].get('text', ''))
    if not isinstance(receipt, dict) or set(receipt) != {'chunk_id', 'wall_time_seconds', 'session_id', 'original_token_count', 'output'}:
        return False
    return (isinstance(receipt['chunk_id'], str) and re.fullmatch(r'[a-f0-9]+', receipt['chunk_id']) is not None
            and type(receipt['session_id']) is int and receipt['session_id'] > 0
            and type(receipt['wall_time_seconds']) in (int, float) and 0 <= receipt['wall_time_seconds'] < float('inf')
            and type(receipt['original_token_count']) is int and receipt['original_token_count'] == 0
            and receipt['output'] == '')


def require_unique_execution(events, request_id, workspace, thread=None, active_call=None):
    command = ' '.join([PYTHON, LIVE_HELPER, 'execute', request_id])
    calls = []
    argument_hashes = {}
    outputs = {}
    for event in events:
        p = event['payload']
        if p.get('type') in ('custom_tool_call_output', 'function_call_output'):
            outputs.setdefault(p.get('call_id'), []).append(p)
        if p.get('type') != 'custom_tool_call' or p.get('name') not in ('functions.exec', 'exec'):
            continue
        code = p.get('input', '')
        # A single canonical JS wrapper; reject arbitrary JS and multiple nested calls.
        normalized = code.rstrip('\r\n')
        try:
            args = official_command_args(p)
        except Refused as exc:
            if command in code or request_id in code and 'execute' in code and 'cleanup-authorization.py' in code:
                calls.append((p.get('call_id'), False, False))
                if p.get('call_id') not in outputs:
                    raise Refused('tool_arguments_unparseable: ' + str(exc)) from exc
            continue
        if args.get('cmd') == command:
            safe = set(args) <= {'cmd', 'workdir', 'yield_time_ms', 'max_output_tokens', 'sandbox_permissions', 'justification'} and args.get('workdir') == str(workspace) and valid_sandbox_parameters(args)
            calls.append((p.get('call_id'), safe, code != normalized))
            argument_hashes[p.get('call_id')] = digest(args)
    pending = []
    running = set()
    excluded = []
    for call_id, safe, legacy_newline in calls:
        result = outputs.get(call_id, [])
        if safe and len(result) == 1 and (completed_preflight_refusal(result[0], legacy_newline, request_id, thread) or completed_hook_refusal(result[0], request_id, thread)):
            excluded.append(call_id)
        else:
            pending.append((call_id, safe))
            # Only the same invocation that passed the first pending-call check
            # may yield while this execution still owns its reservation lock.
            if safe and active_call == (call_id, argument_hashes[call_id]) and len(result) == 1 and running_execution_receipt(result[0]):
                running.add(call_id)
    require(len(pending) == 1 and pending[0][1] and (pending[0][0] not in outputs or pending[0][0] in running), UNIQUE_EXECUTION_ERROR)
    binding = (pending[0][0], argument_hashes[pending[0][0]])
    require(active_call is None or binding == active_call, UNIQUE_EXECUTION_ERROR)
    return excluded, binding


def require_unreserved_recovery(workspace, request_id):
    directory = workspace / '.echo/cleanup-requests'
    for parent in (workspace / '.echo', directory):
        require(not parent.is_symlink(), 'unsafe recovery state directory')
    require(all(not os.path.lexists(directory / (request_id + suffix)) for suffix in ('.json', '.lock')), 'recovery requires absent state and lock; never retry consumed or unknown requests')


def trash_batches(paths, env=None, arg_max=None):
    env = os.environ if env is None else env
    arg_max = os.sysconf('SC_ARG_MAX') if arg_max is None else arg_max
    require(type(arg_max) is int and arg_max > 0, 'system argument limit unavailable')
    pointer_bytes = struct.calcsize('P')
    environment_bytes = sum(len(os.fsencode(k + '=' + v)) + 1 for k, v in env.items())
    environment_bytes += (len(env) + 1) * pointer_bytes
    # Reserve space for kernel/interpreter bookkeeping beyond argv and envp.
    available = arg_max - environment_bytes - 8192
    base_bytes = len(os.fsencode('/usr/bin/trash')) + 1 + 2 * pointer_bytes
    require(available >= base_bytes, 'environment exceeds safe argument budget')
    batches = []
    batch = []
    used = base_bytes
    for path in paths:
        cost = len(os.fsencode(path)) + 1 + pointer_bytes
        require(base_bytes + cost <= available, 'single target exceeds safe argument budget')
        if used + cost > available:
            batches.append(batch)
            batch = []
            used = base_bytes
        batch.append(path)
        used += cost
    if batch:
        batches.append(batch)
    return batches


def bounded_diagnostic(value):
    """Keep useful tool errors while removing access-bearing values."""
    text = str(value or '')
    text = re.sub(r'https?://\S+', '[URL]', text, flags=re.I)
    text = re.sub(r'\bBearer\s+\S+', 'Bearer [REDACTED]', text, flags=re.I)
    text = re.sub(r'(?i)["\x27]?\b(?:(?:access_|refresh_)?token|password|passwd|(?:client_)?secret|api[_-]?key|authorization)\b["\x27]?\s*[:=]\s*(?:"[^"]*"|\x27[^\x27]*\x27|\S+)', '[REDACTED]', text)
    text = re.sub(r'\b(?:sk-|cli_)[A-Za-z0-9_-]+|[A-Za-z0-9_+/=-]{24,}', '[REDACTED]', text)
    text = re.sub(r'[\x00-\x08\x0b-\x1f\x7f]', '', text)
    return text[:1024] + ('…[truncated]' if len(text) > 1024 else '')


def execute(request_id, workspace, events, thread, runner=None):
    candidate = evidence(events, request_id, workspace, thread)
    try:
        excluded, execution_call = require_unique_execution(events, request_id, workspace, thread)
    except Refused as exc:
        # Only this guard is known to precede ALL state/lock/trash side effects.
        raise PreflightRefused(str(exc), request_id, thread) from exc
    check_snapshots(candidate)
    if excluded:
        require_unreserved_recovery(workspace, request_id)
    batches = trash_batches([i['path'] for i in candidate['targets']])
    directory = state_dir(workspace)
    lock_path = directory / (request_id + '.lock')
    fd = os.open(lock_path, os.O_WRONLY | os.O_CREAT | os.O_NOFOLLOW, 0o600)
    with os.fdopen(fd, 'w') as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise Refused('request already executing')
        path = directory / (request_id + '.json')
        try:
            fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
        except FileExistsError:
            raise Refused('request already consumed; never automatically retry')
        reservation = {'state': 'executing', 'manifest_sha256': candidate['manifest_sha256']}
        if excluded:
            reservation['excluded_preflight_call_ids'] = excluded
        with os.fdopen(fd, 'w') as f:
            json.dump(reservation, f); f.flush(); os.fsync(f.fileno())
        result = {'state': 'unknown', 'manifest_sha256': candidate['manifest_sha256'],
                  'completed_batches': 0, 'completed_targets': 0}
        if excluded:
            result['excluded_preflight_call_ids'] = excluded
        try:
            # Re-read bound candidate and invocation records before any trash action.
            current_thread, current_workspace, current_events, _ = runtime()
            require(current_thread == thread, 'runtime thread changed before execution')
            require(current_workspace == workspace, 'workspace changed before execution')
            require(require_unique_execution(current_events, request_id, workspace, thread, active_call=execution_call) == (excluded, execution_call), 'preflight recovery evidence changed after reservation')
            fresh = evidence(current_events, request_id, current_workspace, current_thread)
            require(fresh == candidate, 'candidate changed before execution')
            check_snapshots(fresh)
            run = runner or subprocess.run
            for index, batch in enumerate(batches, 1):
                result['failed_batch'] = index
                result['failed_batch_target_offset'] = result['completed_targets']
                completed = run(['/usr/bin/trash', *batch], check=False, capture_output=True, text=True)
                if completed.returncode != 0:
                    result['trash_returncode'] = completed.returncode
                    result['trash_stderr'] = bounded_diagnostic(completed.stderr)
                    result['trash_stdout'] = bounded_diagnostic(completed.stdout)
                    detail = result['trash_stderr'] or result['trash_stdout'] or 'no diagnostic output'
                    raise Refused(f'trash exited nonzero; outcome unknown; exit={completed.returncode}; {detail}')
                require(all(not os.path.lexists(path) for path in batch), 'source still exists; outcome unknown')
                result['completed_batches'] += 1
                result['completed_targets'] += len(batch)
            result.pop('failed_batch', None)
            result.pop('failed_batch_target_offset', None)
            require(all(not os.path.lexists(i['path']) for i in fresh['targets']), 'source still exists; outcome unknown')
            require(all(snapshot(i['path']) == i['snapshot'] for i in fresh['keep']), 'keep snapshot changed; outcome unknown')
            result['state'] = 'succeeded'
        except BaseException as exc:
            result['error'] = bounded_diagnostic(exc)
            write_state(path, result)
            raise
        write_state(path, result)
        return result


def main(argv=None):
    args = sys.argv[1:] if argv is None else argv
    require(len(args) == 2 and args[0] in ('prepare', 'preview', 'status', 'execute'), 'usage: prepare RECIPE_PATH | preview|status|execute REQUEST_ID')
    thread, workspace, events, _ = runtime()
    action, request_id = args
    if action == 'prepare':
        return prepare(request_id, workspace, thread)
    require(REQUEST.fullmatch(request_id), 'invalid request id')
    if action == 'execute':
        return execute(request_id, workspace, events, thread)
    if action == 'preview':
        candidate = evidence(events, request_id, workspace, thread)
        check_snapshots(candidate)
        return store_candidate(candidate, workspace)
    p = workspace / '.echo/cleanup-requests' / (request_id + '.json')
    for ancestor in (workspace / '.echo', p.parent, p):
        require(not ancestor.is_symlink(), 'state symlink rejected')
    return json.loads(p.read_text()) if p.exists() else {'state': 'unconsumed'}


if __name__ == '__main__':
    try:
        print(json.dumps(main(), ensure_ascii=False))
    except (Refused, OSError, ValueError, KeyError, TypeError) as exc:
        reason = str(exc)
        code = ('tool_arguments_unparseable' if reason.startswith('tool_arguments_unparseable:') else
                'execution_binding_not_unique' if reason == UNIQUE_EXECUTION_ERROR else
                'request_already_executing' if reason == 'request already executing' else
                'request_already_consumed' if reason.startswith('request already consumed') else
                'snapshot_changed' if reason.startswith('filesystem snapshot changed:') else
                'cleanup_refused')
        error = {'refused': reason, 'code': code, 'phase': 'unclassified'}
        if isinstance(exc, PreflightRefused):
            error.update(phase='preflight', request_id=exc.request_id, thread_id=exc.thread_id, side_effects=False)
        print(json.dumps(error, ensure_ascii=False), file=sys.stderr)
        sys.exit(1)
