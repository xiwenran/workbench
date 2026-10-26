"""图言独立数据根的受管备份、恢复、派生缓存与跨进程占用。"""
from contextlib import contextmanager
import hashlib
import json
import os
from pathlib import Path, PurePosixPath
import re
import shutil
import stat
import time
import uuid
import zipfile

FORMAT = 'tuyan-rongjing-backup'
TEMPLATE_FIELDS = {'name', 'category', 'screen_points', 'output_width', 'output_height', 'template_type', 'render_preset'}
COLLAGE_FIELDS = {'name', 'layout', 'rows', 'cols', 'gap', 'padding', 'backgroundColor', 'cellAspectRatio', 'outputWidth', 'outputHeight', 'outputCount'}
UUID = re.compile(r'^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$')
SHA = re.compile(r'^[a-f0-9]{64}$')
MANAGED = ('templates', 'backgrounds', 'collages')
MAX_ZIP, MAX_EXPANDED, MAX_IMAGE = 512 * 1024**2, 1024**3, 20 * 1024**2


def clock():
    return int(time.time() * 1000)


def checked(path):
    path = Path(path)
    if not path.is_absolute() or any(p.is_symlink() for p in (path, *path.parents)):
        raise ValueError('数据路径必须为普通绝对路径')
    return path


def folder(root, name):
    target = checked(Path(root) / name)
    target.mkdir(parents=True, exist_ok=True)
    return target


def identifier(value):
    if not isinstance(value, str) or not UUID.fullmatch(value):
        raise ValueError('操作标识无效')
    return value


def digest(path):
    result = hashlib.sha256()
    with checked(path).open('rb') as stream:
        for block in iter(lambda: stream.read(1024**2), b''):
            result.update(block)
    return result.hexdigest()


def encoded(value):
    return json.dumps(value, ensure_ascii=False, separators=(',', ':'), allow_nan=False).encode('utf-8')


def value_sha(value):
    return hashlib.sha256(encoded(value)).hexdigest()


def read_json(path, limit=1024**2):
    path = checked(path)
    if not path.is_file() or path.stat().st_size > limit:
        raise ValueError('管理记录缺失或体积异常')
    return json.loads(path.read_text('utf-8'))


def write_json(path, value):
    path = checked(path)
    temporary = checked(path.with_name(path.name + '.' + uuid.uuid4().hex + '.stage'))
    with temporary.open('xb') as stream:
        stream.write(encoded(value))
        stream.flush()
        os.fsync(stream.fileno())
    os.replace(temporary, path)


def preferences(value):
    if (not isinstance(value, dict) or set(value) != {'cache', 'ai'}
            or not isinstance(value['cache'], dict) or set(value['cache']) != {'autoCleanup', 'retentionDays'}
            or not isinstance(value['ai'], dict) or set(value['ai']) != {'model'}):
        raise ValueError('备份偏好字段无效')
    cache, ai = value['cache'], value['ai']
    if (type(cache['autoCleanup']) is not bool or type(cache['retentionDays']) is not int
            or not 1 <= cache['retentionDays'] <= 365 or not isinstance(ai['model'], str)
            or not ai['model'].strip() or len(ai['model']) > 200):
        raise ValueError('备份偏好值无效')
    return {'cache': {'autoCleanup': cache['autoCleanup'], 'retentionDays': cache['retentionDays']}, 'ai': {'model': ai['model']}}


@contextmanager
def root_lock(root, exclusive=True):
    """稳定锁文件保留；不协作旧版本仍须用户先退出。"""
    root = checked(root)
    root.mkdir(parents=True, exist_ok=True)
    with checked(root / '.tuyan-data.lock').open('a+b') as stream:
        try:
            if os.name == 'nt':
                import msvcrt
                if stream.seek(0, os.SEEK_END) == 0:
                    stream.write(b'0')
                    stream.flush()
                stream.seek(0)
                msvcrt.locking(stream.fileno(), msvcrt.LK_NBLCK, 1)
            else:
                import fcntl
                fcntl.flock(stream.fileno(), (fcntl.LOCK_EX if exclusive else fcntl.LOCK_SH) | fcntl.LOCK_NB)
        except OSError as exc:
            raise ValueError('融景数据正在使用，请稍后重试') from exc
        try:
            yield
        finally:
            if os.name == 'nt':
                stream.seek(0)
                msvcrt.locking(stream.fileno(), msvcrt.LK_UNLCK, 1)
            else:
                fcntl.flock(stream.fileno(), fcntl.LOCK_UN)


def active_records(root):
    result = {}
    for file in folder(root, 'activities').iterdir():
        if file.suffix != '.json':
            continue
        value = read_json(file, 4096)
        if (file.stem != identifier(value['id']) or type(value.get('pid')) is not int
                or value['pid'] < 1 or type(value.get('expiresAt')) is not int
                or value.get('kind') not in ('task', 'preview-generation', 'preview-playback')):
            raise ValueError('操作占用记录无效，请先检查数据目录')
        if value.get('state') != 'active' or value['expiresAt'] <= clock():
            continue
        try:
            os.kill(value['pid'], 0)
        except ProcessLookupError:
            continue
        except PermissionError:
            pass
        result[value['id']] = value
    return result


def activity(root, action, payload):
    key = identifier(payload.get('id'))
    pid = payload.get('pid')
    if type(pid) is not int or pid < 1:
        raise ValueError('操作占用进程无效')
    file = folder(root, 'activities') / (key + '.json')
    if action == 'activity-begin':
        kind = payload.get('kind')
        if kind not in ('task', 'preview-generation') or file.exists():
            raise ValueError('操作占用类型无效或标识已使用')
        ensure_ready(root)
        value = {'id': key, 'pid': pid, 'kind': kind, 'state': 'active', 'expiresAt': clock() + 86400000}
    else:
        value = read_json(file, 4096)
        if value.get('id') != key or value.get('pid') != pid:
            raise ValueError('操作占用不属于当前实例')
        playing = payload.get('playing', True)
        if type(playing) is not bool:
            raise ValueError('播放占用状态无效')
        value['state'] = 'finished' if action == 'activity-end' or not playing else 'active'
        if action == 'activity-renew':
            value['kind'] = 'preview-playback'
        value['expiresAt'] = clock() + (90000 if value['state'] == 'active' else 0)
    write_json(file, value)
    return {'ok': True, 'expiresAt': value['expiresAt']}


def ensure_ready(root):
    for journal in folder(root, 'restore-transactions').glob('*/journal.json'):
        if read_json(journal).get('status') not in ('restored', 'rolled_back'):
            raise ValueError('存在尚未结束的恢复事务，请先检查恢复状态')


def idle(root):
    if active_records(root):
        raise ValueError('融景任务或预览仍在使用，请停止后恢复')


def image_info(file):
    from PIL import Image
    file = checked(file)
    if not file.is_file() or file.stat().st_size > MAX_IMAGE:
        raise ValueError('背景图片过大或不存在')
    with Image.open(file) as image:
        if image.format not in ('PNG', 'JPEG') or image.width * image.height > 40_000_000:
            raise ValueError('背景图片格式或尺寸无效')
        image.load()
        return image.size, '.png' if image.format == 'PNG' else '.jpg'


def template(value, size):
    from agent_tools.tuyan_worker import safe_name, validate_points
    if not isinstance(value, dict) or set(value) != TEMPLATE_FIELDS | {'background_ref'}:
        raise ValueError('模板包含未知或缺失字段')
    result = {key: value[key] for key in sorted(TEMPLATE_FIELDS)}
    safe_name(result['name'])
    safe_name(result['category'])
    if result['template_type'] not in ('screen', 'document_paper') or result['render_preset'] not in ('clear', 'paper', 'photo'):
        raise ValueError('模板类型或渲染方式无效')
    validate_points(result['screen_points'], *size)
    width, height = result['output_width'], result['output_height']
    if (type(width) is not int or type(height) is not int
            or not ((width == height == 0) or (1 <= width <= 10000 and 1 <= height <= 10000 and width * height <= 40_000_000))):
        raise ValueError('模板输出尺寸无效')
    result['background_ref'] = value['background_ref']
    return result


def snapshot(root):
    from agent_tools.tuyan_worker import template_data, safe_name
    from agent_tools.tuyan_workspace import _collage, _collage_dto
    records, models = {}, {'templates': {}, 'backgrounds': {}, 'collages': {}}
    for group in MANAGED:
        folder(root, group)
    for file in sorted((root / 'templates').glob('*.json')):
        safe_name(file.stem)
        data = template_data(checked(file), root)
        background = checked(data['background_path'])
        size, extension = image_info(background)
        ref = 'backgrounds/' + digest(background) + extension
        models['templates'][file.stem] = template({**{key: data[key] for key in TEMPLATE_FIELDS}, 'background_ref': ref}, size)
        models['backgrounds'][ref] = background
        for item in (file, background):
            records[item.relative_to(root).as_posix()] = {'bytes': item.stat().st_size, 'sha256': digest(item)}
    for file in sorted((root / 'collages').glob('*.json')):
        safe_name(file.stem)
        value = read_json(file)
        if set(value) != COLLAGE_FIELDS:
            raise ValueError('拼图模板包含未知或缺失字段')
        models['collages'][file.stem] = _collage_dto(_collage(value))
        records[file.relative_to(root).as_posix()] = {'bytes': file.stat().st_size, 'sha256': digest(file)}
    return models, records


def counts(models):
    return {key: len(models[key]) for key in MANAGED}


def export_backup(root, prefs):
    ensure_ready(root)
    models, _records = snapshot(root)
    files = {}
    for group in ('templates', 'collages'):
        for key, value in models[group].items():
            files[group + '/' + key + '.json'] = encoded(value)
    index = {name: {'sha256': hashlib.sha256(data).hexdigest(), 'bytes': len(data)} for name, data in files.items()}
    for name, file in models['backgrounds'].items():
        index[name] = {'sha256': digest(file), 'bytes': file.stat().st_size}
    total = sum(item['bytes'] for item in index.values())
    if len(index) > 1999 or total > MAX_EXPANDED:
        raise ValueError('备份条目或展开体积超过限制')
    if shutil.disk_usage(root).free < total * 2 + 1024**2:
        raise ValueError('备份磁盘空间不足')
    manifest = {'format': FORMAT, 'version': 1, 'preferences': preferences(prefs), 'files': index}
    key = str(uuid.uuid4())
    file = folder(root, 'backups') / (key + '.zip')
    with zipfile.ZipFile(file, 'x', zipfile.ZIP_DEFLATED) as archive:
        archive.writestr('manifest.json', encoded(manifest))
        for name, data in files.items():
            archive.writestr(name, data)
        for name, source in models['backgrounds'].items():
            archive.write(source, name)
    with zipfile.ZipFile(file) as archive:
        for name, metadata in index.items():
            content_hash = hashlib.sha256()
            with archive.open(name) as stream:
                for block in iter(lambda: stream.read(1024**2), b''):
                    content_hash.update(block)
            if content_hash.hexdigest() != metadata['sha256']:
                raise ValueError('备份期间源文件发生变化，已保留未完成归档')
    if file.stat().st_size > MAX_ZIP:
        raise ValueError('备份归档超过体积限制，已保留未完成归档')
    return {'backupId': key, 'bytes': file.stat().st_size, 'sha256': digest(file), 'counts': counts(models), 'preferences': manifest['preferences']}


def file_record(path):
    path = checked(path)
    if not path.exists():
        return None
    if not path.is_file():
        raise ValueError('受管数据目标不是普通文件')
    return {'bytes': path.stat().st_size, 'sha256': digest(path)}


def managed_path(root, name):
    from agent_tools.tuyan_worker import safe_name
    if not isinstance(name, str) or '\\' in name or '\x00' in name:
        raise ValueError('受管路径无效')
    parts = name.split('/')
    if len(parts) != 2 or parts[0] not in MANAGED:
        raise ValueError('受管路径越界')
    safe_name(parts[1])
    if Path(parts[1]).suffix not in (('.png', '.jpg') if parts[0] == 'backgrounds' else ('.json',)):
        raise ValueError('受管文件类型无效')
    return checked(root / name)


def archive_models(archive_file, destination):
    """逐条读取并验证，单条上限受限，不调用 ZipFile.extract。"""
    from agent_tools.tuyan_worker import safe_name
    from agent_tools.tuyan_workspace import _collage, _collage_dto
    archive_file = checked(archive_file)
    if archive_file.stat().st_size > MAX_ZIP:
        raise ValueError('备份 ZIP 超过限制')
    with zipfile.ZipFile(archive_file) as archive:
        entries = archive.infolist()
        names = [item.filename for item in entries]
        if (not 1 <= len(entries) <= 2000 or len({name.casefold() for name in names}) != len(names)
                or sum(item.file_size for item in entries) > MAX_EXPANDED):
            raise ValueError('归档条目重复或展开体积异常')
        for item in entries:
            name = item.filename
            path = PurePosixPath(name)
            if (not name or '\\' in name or '\x00' in name or path.is_absolute()
                    or any(part in ('.', '..', '') for part in name.split('/')) or item.is_dir()
                    or stat.S_ISLNK(item.external_attr >> 16) or item.flag_bits & 1
                    or item.file_size > (1024**2 if name.endswith('.json') else MAX_IMAGE)):
                raise ValueError('归档路径或文件类型无效')
            if name != 'manifest.json':
                if len(path.parts) != 2 or path.parts[0] not in MANAGED:
                    raise ValueError('归档包含未知目录或文件')
                if path.parts[0] == 'backgrounds':
                    if not re.fullmatch(r'backgrounds/[a-f0-9]{64}\.(png|jpg)', name):
                        raise ValueError('背景标识无效')
                elif path.suffix != '.json':
                    raise ValueError('模板格式无效')
                else:
                    safe_name(path.stem)
        if 'manifest.json' not in names:
            raise ValueError('归档缺少格式清单')
        manifest = json.loads(archive.read('manifest.json'))
        if (not isinstance(manifest, dict) or set(manifest) != {'format', 'version', 'preferences', 'files'}
                or manifest['format'] != FORMAT or type(manifest['version']) is not int or manifest['version'] != 1
                or not isinstance(manifest['files'], dict) or set(manifest['files']) != set(names) - {'manifest.json'}):
            raise ValueError('归档清单与文件集合不一致')
        prefs = preferences(manifest['preferences'])
        required = sum(item.file_size for item in entries)
        if shutil.disk_usage(destination).free < required * 3 + 1024**2:
            raise ValueError('恢复暂存空间不足')
        for name, metadata in manifest['files'].items():
            if (not isinstance(metadata, dict) or set(metadata) != {'sha256', 'bytes'}
                    or not isinstance(metadata['sha256'], str) or not SHA.fullmatch(metadata['sha256'])
                    or type(metadata['bytes']) is not int or metadata['bytes'] != archive.getinfo(name).file_size):
                raise ValueError('归档字节数或校验值无效')
            target = checked(destination / name)
            target.parent.mkdir(parents=True, exist_ok=True)
            data = archive.read(name)  # ZipFile 同时校验 CRC，条目大小已限额。
            if len(data) != metadata['bytes'] or hashlib.sha256(data).hexdigest() != metadata['sha256']:
                raise ValueError('归档文件内容校验失败')
            with target.open('xb') as stream:
                stream.write(data)
    models = {'templates': {}, 'backgrounds': {}, 'collages': {}}
    for name in manifest['files']:
        file = destination / name
        if name.startswith('backgrounds/'):
            _size, extension = image_info(file)
            if file.name != digest(file) + extension:
                raise ValueError('背景内容与标识不一致')
            models['backgrounds'][name] = file
    referenced = set()
    for name in manifest['files']:
        file = destination / name
        if name.startswith('templates/'):
            value = read_json(file)
            if not isinstance(value, dict):
                raise ValueError('模板必须为字段对象')
            ref = value.get('background_ref')
            if ref not in models['backgrounds']:
                raise ValueError('模板引用了归档外背景')
            models['templates'][file.stem] = template(value, image_info(models['backgrounds'][ref])[0])
            referenced.add(ref)
        elif name.startswith('collages/'):
            value = read_json(file)
            if not isinstance(value, dict) or set(value) != COLLAGE_FIELDS:
                raise ValueError('拼图模板包含未知字段')
            models['collages'][file.stem] = _collage_dto(_collage(value))
    if referenced != set(models['backgrounds']):
        raise ValueError('归档包含未被模板引用的背景')
    return models, prefs


def staged_inventory(directory):
    result = {}
    for file in sorted(directory.rglob('*')):
        checked(file)
        name = file.relative_to(directory).as_posix()
        if file.is_dir():
            if name not in MANAGED:
                raise ValueError('恢复暂存包含未知目录')
            continue
        if not file.is_file() or len(PurePosixPath(name).parts) != 2:
            raise ValueError('恢复暂存包含未知文件')
        result[name] = file_record(file)
    return result


def target_state(root, names):
    _models, records = snapshot(root)
    return {'managed': records, 'targets': {name: file_record(managed_path(root, name)) for name in sorted(names)}}


def preview_restore(root, payload):
    ensure_ready(root)
    key = identifier(payload.get('archiveId'))
    mode = payload.get('mode')
    if mode not in ('merge', 'replace'):
        raise ValueError('恢复模式无效')
    before = preferences(payload.get('preferences'))
    archive = checked(root / 'restore-uploads' / (key + '.zip'))
    archive_sha = digest(archive)
    plan_id = str(uuid.uuid4())
    staging = folder(root, 'restore-staging') / plan_id
    staging.mkdir()
    unpacked, desired = folder(staging, 'archive'), folder(staging, 'files')
    incoming, after = archive_models(archive, unpacked)
    current, records = snapshot(root)
    changes = {'added': [], 'skipped': [], 'replaced': [], 'removed': []}
    chosen = {'templates': {}, 'collages': {}}
    for group in ('templates', 'collages'):
        identities = {(value['category'], value['name']) if group == 'templates' else value['name'] for value in current[group].values()}
        for name, value in incoming[group].items():
            identity = (value['category'], value['name']) if group == 'templates' else value['name']
            exists = name in current[group] or identity in identities
            if mode == 'merge' and exists:
                changes['skipped'].append(group + '/' + name)
                continue
            chosen[group][name] = value
            changes['replaced' if name in current[group] else 'added'].append(group + '/' + name)
        if mode == 'replace':
            changes['removed'].extend(group + '/' + name for name in current[group] if name not in incoming[group])
    selected_backgrounds = {value['background_ref'] for value in chosen['templates'].values()}
    for ref in selected_backgrounds:
        target = checked(desired / ref)
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(incoming['backgrounds'][ref], target)
    for group in ('templates', 'collages'):
        for name, value in chosen[group].items():
            final = dict(value)
            if group == 'templates':
                final['background_path'] = str(root / final.pop('background_ref'))
            target = checked(desired / group / (name + '.json'))
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(encoded(final))
    staged = staged_inventory(desired)
    # 没被选中的归档背景仍留在暂存，不参与正式数据替换。
    remove = sorted(records) if mode == 'replace' else []
    for name, metadata in staged.items():
        existing = file_record(managed_path(root, name))
        if existing is not None and name not in records and existing != metadata:
            raise ValueError('恢复目标与未受管文件冲突')
    targets = sorted(set(remove) | set(staged))
    state = target_state(root, targets)
    public = {'planId': plan_id, 'archiveSha256': archive_sha, 'targetSha256': value_sha(state),
              'expiresAt': clock() + 600000, 'mode': mode, 'changes': changes,
              'preferences': {'before': before, 'after': after},
              'warnings': ['恢复前请退出其它图言版本；旧版本不协作，无法由当前锁阻止其同时修改数据']}
    internal = {'public': public, 'archiveId': key, 'staged': staged, 'remove': remove, 'targets': targets, 'consumed': False}
    write_json(folder(root, 'restore-plans') / (plan_id + '.json'), internal)
    return public


def transaction_result(journal):
    status = journal['status'] if journal['status'] in ('restored', 'rolled_back') else 'recovery_required'
    result = {'transactionId': journal['id'], 'status': status, 'counts': journal['counts']}
    if status == 'recovery_required':
        result.update(recoveryId=journal['id'], error='恢复尚未结束，已保留全部恢复材料，请先检查恢复状态')
    return result


def transaction_file(root, key):
    return checked(root / 'restore-transactions' / identifier(key) / 'journal.json')


def rollback(root, key, move=os.rename):
    journal_file = transaction_file(root, key)
    journal = read_json(journal_file)
    if journal['status'] == 'rolled_back':
        return transaction_result(journal)
    if journal['status'] == 'restored':
        raise ValueError('已完成事务不能再次回滚')
    recovery = checked(root / 'restore-recovery' / key)
    try:
        for entry in reversed(journal['moves']):
            live = managed_path(root, entry['name'])
            old = managed_path(recovery / 'before', entry['name'])
            aborted = managed_path(recovery / 'aborted', entry['name'])
            if entry['new'] and live.exists():
                if file_record(live) != entry['new']:
                    raise ValueError('恢复后数据发生变化，保留现场供检查')
                aborted.parent.mkdir(parents=True, exist_ok=True)
                move(live, aborted)
            if entry['old'] and old.exists():
                if live.exists() or file_record(old) != entry['old']:
                    raise ValueError('恢复副本与目标不一致')
                live.parent.mkdir(parents=True, exist_ok=True)
                move(old, live)
            elif entry['old'] and file_record(live) != entry['old']:
                raise ValueError('恢复副本缺失')
        journal['counts'] = counts(snapshot(root)[0])
        journal['status'] = 'rolled_back'
    except Exception:
        journal['status'] = 'recovery_required'
    try:
        write_json(journal_file, journal)
    except OSError:
        journal['status'] = 'recovery_required'
    return transaction_result(journal)


def apply_restore(root, payload, move=os.rename):
    ensure_ready(root)
    if payload.get('confirm') is not True or payload.get('otherInstancesClosed') is not True:
        raise ValueError('请确认变更并勾选已退出其它图言版本')
    idle(root)
    key = identifier(payload.get('planId'))
    plan_file = checked(root / 'restore-plans' / (key + '.json'))
    plan = read_json(plan_file, 4 * 1024**2)
    public = plan['public']
    if plan['consumed'] or public['expiresAt'] <= clock():
        raise ValueError('恢复计划已使用或过期，请重新预览')
    if value_sha(preferences(payload.get('preferences'))) != value_sha(public['preferences']['before']):
        raise ValueError('恢复偏好已发生变化，请重新预览')
    if digest(root / 'restore-uploads' / (identifier(plan['archiveId']) + '.zip')) != public['archiveSha256']:
        raise ValueError('备份归档已发生变化，请重新预览')
    if value_sha(target_state(root, plan['targets'])) != public['targetSha256']:
        raise ValueError('恢复目标已发生变化，请重新预览')
    staging = checked(root / 'restore-staging' / key / 'files')
    if staged_inventory(staging) != plan['staged']:
        raise ValueError('恢复暂存已发生变化，请重新预览')
    required = sum(item['bytes'] for item in plan['staged'].values())
    if shutil.disk_usage(root).free < required + 1024**2:
        raise ValueError('恢复磁盘空间不足')
    transaction_id = str(uuid.uuid4())
    transaction = folder(root, 'restore-transactions') / transaction_id
    transaction.mkdir()
    journal_file = transaction / 'journal.json'
    journal = {'id': transaction_id, 'status': 'applying', 'moves': [], 'counts': {'templates': 0, 'backgrounds': 0, 'collages': 0},
               'preferences': public['preferences']}
    write_json(journal_file, journal)
    try:
        plan['consumed'] = True
        write_json(plan_file, plan)
        recovery = folder(root, 'restore-recovery') / transaction_id
        recovery.mkdir()
        for name in sorted(set(plan['remove']) | set(plan['staged'])):
            live = managed_path(root, name)
            old, new = file_record(live), plan['staged'].get(name)
            if old == new:
                continue
            entry = {'name': name, 'old': old, 'new': new}
            journal['moves'].append(entry)
            write_json(journal_file, journal)
            if old:
                saved = managed_path(recovery / 'before', name)
                saved.parent.mkdir(parents=True, exist_ok=True)
                move(live, saved)
            if new:
                live.parent.mkdir(parents=True, exist_ok=True)
                move(managed_path(staging, name), live)
        models, _records = snapshot(root)
        journal['counts'] = counts(models)
        journal['installed'] = _records
        journal['status'] = 'preferences'
        write_json(journal_file, journal)
        return {'transactionId': transaction_id, 'preferences': public['preferences']['after'], 'counts': journal['counts']}
    except Exception:
        return rollback(root, transaction_id, move)


def finalize(root, key):
    file = transaction_file(root, key)
    journal = read_json(file)
    if journal['status'] != 'preferences':
        return transaction_result(journal)
    if snapshot(root)[1] != journal['installed']:
        journal['status'] = 'recovery_required'
        write_json(file, journal)
        return transaction_result(journal)
    journal['status'] = 'restored'
    write_json(file, journal)
    return transaction_result(journal)


def cache_days(value):
    if type(value) is not int or not 1 <= value <= 365:
        raise ValueError('预览缓存保留天数须为 1 至 365')
    return value


def cache_entry(root, key):
    identifier(key)
    directory = checked(root / 'derived-previews' / key)
    if not directory.is_dir():
        raise ValueError('预览缓存不是普通目录')
    metadata = read_json(directory / 'manifest.json', 16384)
    if not isinstance(metadata, dict):
        raise ValueError('预览清单不是字段对象')
    created = metadata.get('createdAt')
    if (metadata.get('kind') != 'tuyan-rongjing-preview' or metadata.get('id') != key
            or type(created) is not int or not 0 <= created <= clock()):
        raise ValueError('预览缓存归属不匹配')
    if 'version' not in metadata:
        if set(metadata) != {'kind', 'id', 'createdAt', 'sha256'}:
            raise ValueError('旧预览清单字段无效')
        files = [{'name': 'preview.png', 'sha256': metadata['sha256']}]
    elif metadata.get('version') == 2 and type(metadata['version']) is int:
        if set(metadata) != {'kind', 'version', 'type', 'id', 'createdAt', 'files'}:
            raise ValueError('预览清单字段无效')
        allowed = {'dewatermark': ['original.png', 'preview.png'], 'page-video': ['preview.mp4']}.get(metadata.get('type'))
        files = metadata.get('files')
        if (not allowed or not isinstance(files, list) or any(not isinstance(item, dict) for item in files)
                or sorted(item.get('name', '') for item in files) != allowed):
            raise ValueError('预览文件集合无效')
        if any(set(item) != {'name', 'sha256', 'bytes'} or type(item['bytes']) is not int for item in files):
            raise ValueError('预览文件字段无效')
    else:
        raise ValueError('预览格式版本未知')
    expected = sorted(['manifest.json'] + [item['name'] for item in files])
    if sorted(file.name for file in directory.iterdir()) != expected:
        raise ValueError('预览目录包含未知文件，已保留')
    identities = {}
    for name in expected:
        file = checked(directory / name)
        info = file.stat()
        if not file.is_file() or info.st_size > 512 * 1024**2:
            raise ValueError('预览文件类型或体积异常')
        identities[name] = {'dev': info.st_dev, 'ino': info.st_ino, 'size': info.st_size, 'mtime': info.st_mtime_ns, 'sha256': digest(file)}
    for item in files:
        if (not isinstance(item['sha256'], str) or not SHA.fullmatch(item['sha256'])
                or identities[item['name']]['sha256'] != item['sha256']
                or ('bytes' in item and identities[item['name']]['size'] != item['bytes'])):
            raise ValueError('预览内容校验不匹配，已保留')
    info = directory.stat()
    return {'id': key, 'createdAt': created, 'bytes': sum(item['size'] for item in identities.values()),
            'files': identities, 'directory': {'dev': info.st_dev, 'ino': info.st_ino}}


def cache_scan(root, days):
    days = cache_days(days)
    active = active_records(root)
    stats = {'totalCount': 0, 'totalBytes': 0, 'expiredCount': 0, 'expiredBytes': 0, 'activeCount': 0, 'rejectedCount': 0}
    entries, errors = [], []
    for file in sorted(folder(root, 'derived-previews').iterdir()):
        try:
            entry = cache_entry(root, file.name)
        except (ValueError, OSError, KeyError, TypeError, json.JSONDecodeError):
            stats['rejectedCount'] += 1
            errors.append('存在未知或归属校验失败的缓存项，已保留')
            continue
        stats['totalCount'] += 1
        stats['totalBytes'] += entry['bytes']
        if entry['id'] in active:
            stats['activeCount'] += 1
        elif entry['createdAt'] < clock() - days * 86400000:
            stats['expiredCount'] += 1
            stats['expiredBytes'] += entry['bytes']
            entries.append(entry)
    return stats, entries, errors


def cache_plan(root, days):
    ensure_ready(root)
    stats, entries, errors = cache_scan(root, days)
    key = str(uuid.uuid4())
    public = {'planId': key, 'expiresAt': clock() + 300000, 'days': days, 'stats': stats,
              'entries': [{'id': entry['id'], 'bytes': entry['bytes']} for entry in entries]}
    write_json(folder(root, 'cache-plans') / (key + '.json'), {'public': public, 'entries': entries, 'errors': errors, 'consumed': False})
    return public


def cache_commit(root, payload, unlink=None, rmdir=None):
    """仅确认提交实际删除受管可再生成缓存；测试注入执行器，不删 fixture。"""
    ensure_ready(root)
    if payload.get('confirm') is not True:
        raise ValueError('请确认清理预览中的缓存')
    unlink = unlink or os.unlink
    rmdir = rmdir or os.rmdir
    key = identifier(payload.get('planId'))
    file = checked(root / 'cache-plans' / (key + '.json'))
    plan = read_json(file)
    if plan['consumed'] or plan['public']['expiresAt'] <= clock():
        raise ValueError('清理计划已使用或过期，请重新预览')
    plan['consumed'] = True
    write_json(file, plan)
    stats = plan['public']['stats']
    result = {'removedCount': 0, 'removedBytes': 0, 'retainedCount': stats['totalCount'] + stats['rejectedCount'], 'errors': list(plan['errors'])}
    for expected in plan['entries']:
        try:
            current = cache_entry(root, expected['id'])
            if current != expected or expected['id'] in active_records(root):
                result['errors'].append('缓存已变化或正在使用，已保留')
                continue
            directory = checked(root / 'derived-previews' / expected['id'])
            # 固定、完整文件集合已经重新核对；逐文件统计实际成功 unlink 的逻辑字节。
            for name, identity in expected['files'].items():
                unlink(checked(directory / name))
                result['removedBytes'] += identity['size']
            rmdir(directory)
            result['removedCount'] += 1
            result['retainedCount'] -= 1
        except (ValueError, OSError, KeyError, TypeError, json.JSONDecodeError):
            result['errors'].append('部分缓存未能清理，已保留剩余文件')
    return result


def execute(action, payload, root):
    """调用方必须在 root_lock 内执行，管理结果不返回内部路径。"""
    if action.startswith('activity-'):
        return activity(root, action, payload)
    if action == 'backup-export':
        return export_backup(root, payload.get('preferences'))
    if action == 'backup-preview':
        return preview_restore(root, payload)
    if action == 'backup-apply':
        return apply_restore(root, payload)
    if action == 'backup-finalize':
        return finalize(root, payload.get('transactionId'))
    if action == 'backup-rollback':
        return rollback(root, identifier(payload.get('transactionId')))
    if action == 'cache-stats':
        ensure_ready(root)
        return cache_scan(root, payload.get('days'))[0]
    if action == 'cache-plan':
        return cache_plan(root, payload.get('days'))
    if action == 'cache-commit':
        return cache_commit(root, payload)
    raise ValueError('未知管理动作')
