"""Workbench protocol for the proven phone runner. JSON stdin; no public publishing."""
import argparse
import contextlib
import hashlib
import io
import json
import math
import os
import re
import sys
from pathlib import Path

import douyin_draft_xiaomi as draft


def inspect_profile(root, serial=None):
    if serial is None:
        rows = draft.command(['adb', '-P', str(draft.ADB_PORT), 'devices', '-l']).splitlines()
        serials = [parts[0] for line in rows if len(parts := line.split()) >= 2 and parts[1] == 'device' and 'usb:' in line]
        if len(serials) != 1:
            raise draft.Halt('请只连接一台手机，并确认 USB 调试已授权。')
        serial = serials[0]
    draft.ensure_device(serial, usb=True)
    with draft.Phone(serial, .3, root / 'preflight.json') as phone:
        if phone.control.activity() == 'com.ss.android.ugc.aweme.tools.draftui.draftbox.DraftBoxActivity':
            phone.tap(75, 225)
            lines = phone.wait_for('我的订单')
        else:
            lines = phone.screen()
        if not phone.has('我的订单', lines=lines):
            raise draft.Halt('请解锁手机，并打开抖音当前账号的「我」页。')
        candidates = {n['text'] for n in lines if not n.get('clickable') and not n.get('resource_id')
                      and 120 < n['y'] < 360 and n['bounds'][0] < 100 and n['bounds'][2] > 400
                      and '\n' not in n['text'] and 1 < len(n['text']) <= 80}
        if len(candidates) != 1:
            raise draft.Halt('当前账号主页名称无法唯一读取，请停在完整的「我」页后继续。')
        return serial, candidates.pop()


def bound_serial(value):
    if not isinstance(value, str) or not re.fullmatch(r'[A-Za-z0-9._][A-Za-z0-9._-]{0,127}', value):
        raise draft.Halt('原任务的预检设备记录无效。')
    return value


def confirm_native_handoff(payload, state_path, action):
    if 'device_serial' not in payload and 'device_receipt_sha256' not in payload:
        return None
    if action not in ('resume', 'prepare-native') or 'device_receipt_sha256' not in payload:
        raise draft.Halt('原设备预检交接无效。')
    serial = bound_serial(payload.get('device_serial'))
    digest = payload['device_receipt_sha256']
    if action == 'prepare-native' and digest is not None:
        raise draft.Halt('已有任务回执，请继续原任务。')
    if state_path.is_symlink() or state_path.exists() != (digest is not None):
        raise draft.Halt('手机预检后原任务状态已变化，请回查原任务。')
    if digest is not None:
        with state_path.open('rb') as file:
            raw = file.read(16 * 1024 * 1024 + 1)
        if (len(raw) > 16 * 1024 * 1024 or not isinstance(digest, str)
                or not re.fullmatch(r'[a-f0-9]{64}', digest) or hashlib.sha256(raw).hexdigest() != digest):
            raise draft.Halt('手机预检后原任务回执已变化，请回查原任务。')
        prior = json.loads(raw)
        if prior.get('serial') != serial or prior.get('run_id') != payload['run_id']:
            raise draft.Halt('原任务设备或编号与手机预检不符。')
        if action == 'resume' and prior.get('status') == 'validated':
            raise draft.Halt('请先完成工作台传图，再继续原草稿。')
    return serial


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--data-root', required=True)
    parser.add_argument('action', choices=['run', 'resume', 'approve', 'prepare-native'])
    args = parser.parse_args()
    if sys.platform != 'darwin':
        raise draft.Halt('目前仅适配 macOS 与已验证的小米手机。')
    payload = json.load(sys.stdin)
    root = Path(args.data_root).resolve()
    root.mkdir(parents=True, exist_ok=True)
    draft.ROOT = root
    draft.STATE_ROOT = root / 'states'
    draft.STATE_ROOT.mkdir(exist_ok=True)
    draft.OCR_BINARY = root / 'preview-counter'
    draft.configure({'adb_port': 5038})
    run_id = payload.get('run_id', '')
    if not re.fullmatch('[a-f0-9]{8}', run_id):
        raise draft.Halt('任务编号无效。')
    state_path = draft.STATE_ROOT / (run_id + '.json')
    launch_path = draft.STATE_ROOT / (run_id + '.launch.json')
    options = argparse.Namespace(state=str(state_path), interval=.3, action='run')
    started = draft.time.monotonic()
    started_at = draft.datetime.now().isoformat()
    failed = False
    try:
        import fcntl
        with (draft.STATE_ROOT / 'workflow.lock').open('a') as lock:
            try:
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                raise draft.Halt('已有手机任务执行中，请等待该任务结束。')
            selected = confirm_native_handoff(payload, state_path, args.action)
            if args.action == 'prepare-native' and selected is None:
                raise draft.Halt('原设备预检交接无效。')
            if args.action == 'resume' and selected is not None:
                if not state_path.exists():
                    raise draft.Halt('原相册传图回执缺失，不能进入草稿。')
                if 'native_elapsed_seconds' in payload or 'native_started_at' in payload:
                    prior_seconds = payload.get('native_elapsed_seconds')
                    clock = payload.get('native_started_at')
                    if (type(prior_seconds) not in (int, float) or not math.isfinite(prior_seconds)
                            or prior_seconds < 0 or not isinstance(clock, str)
                            or draft.datetime.fromisoformat(clock).tzinfo is not None):
                        raise draft.Halt('原任务耗时交接无效。')
                    started -= prior_seconds
                    started_at = clock
            try:
                if args.action == 'approve' and not state_path.exists():
                    raise draft.Halt('原验收记录缺失，请先核对已经保存的草稿。')
                if args.action == 'run' or not state_path.exists():
                    if state_path.exists():
                        raise draft.Halt('任务已开始，使用原任务继续，避免重复建稿。')
                    launch = json.loads(launch_path.read_text()) if launch_path.exists() else None
                    if args.action != 'run' and (not launch or launch.get('phase') != 'preflight'):
                        raise draft.Halt('原任务状态缺失且无法证明尚未开始存稿，请保留手机现场核对，不重新建稿。')
                    if args.action == 'run' and launch is not None:
                        raise draft.Halt('任务已有启动记录，沿用原任务继续。')
                    pinned = bound_serial(launch['device_serial']) if launch and 'device_serial' in launch else None
                    if selected is not None and selected != pinned:
                        raise draft.Halt('原预检设备已变化，请回查原任务。')
                    marker = {'phase': 'preflight'} if pinned is None else {'phase': 'preflight', 'device_serial': pinned}
                    draft.save(marker, launch_path)
                    if pinned is None:
                        serial, account = inspect_profile(root)
                    else:
                        serial, account = inspect_profile(root, pinned)
                    music = payload['music']
                    config = dict(run_id=run_id, source=payload['source'], serial=serial, account=account,
                                  title=payload['title'], tag=payload['tags'], cover_text=payload['cover_text'],
                                  music=music['name'], music_artist=music.get('artist') or None,
                                  music_version=music.get('version') or None, music_fallback=payload.get('music_fallback') or 'shortest-any',
                                  adb_port=5038)
                    config_path = root / (run_id + '.config.json')
                    draft.save(config, config_path)
                    options.config = str(config_path)
                    options.prepare_only = args.action == 'prepare-native'
                    options.before_transfer = lambda: draft.save({**marker, 'phase': 'runner_entered'}, launch_path)
                    draft.run_config(options)
                elif args.action == 'resume':
                    options.action = 'resume'
                    if selected is not None:
                        draft.ensure_device(selected, usb=True)
                    draft.resume(options)
                else:
                    options.action = 'approve-visual'
                    options.screenshot_sha256 = payload['screenshot_sha256']
                    draft.approve_visual(options)
            except BaseException as error:
                failed = True
                if isinstance(error, Exception):
                    state = json.loads(state_path.read_text()) if state_path.exists() else {}
                    failure_path = state_path.with_suffix('.last-failure.json')
                    previous = json.loads(failure_path.read_text()) if failure_path.exists() else {}
                    same = (previous.get('error') == str(error) and previous.get('status') == state.get('status')
                            and previous.get('code_sha256') == draft.code_digest())
                    draft.save(dict(error=str(error), status=state.get('status'), code_sha256=draft.code_digest(),
                                    repeat_count=previous.get('repeat_count', 0)+1 if same else 1,
                                    time=draft.datetime.now().isoformat()), failure_path)
                raise
            finally:
                if args.action != 'prepare-native':
                    draft.record_execution(options, started, started_at, failed)
    finally:
        pass
    state = json.loads(state_path.read_text())
    return {'status': state['status'], 'state_path': str(state_path), 'receipt_sha256': draft.sha256(state_path)}


if __name__ == '__main__':
    output = io.StringIO()
    try:
        with contextlib.redirect_stdout(output):
            result = main()
        print(json.dumps(result, ensure_ascii=False))
    except Exception as error:
        print(json.dumps({'error': str(error)}, ensure_ascii=False))
        sys.exit(2)
