"""Workbench protocol for the proven phone runner. JSON stdin; no public publishing."""
import argparse
import contextlib
import io
import json
import os
import sys
from pathlib import Path

import douyin_draft_xiaomi as draft


def inspect_profile(root):
    rows = draft.command(['adb', '-P', str(draft.ADB_PORT), 'devices', '-l']).splitlines()
    serials = [parts[0] for line in rows if len(parts := line.split()) >= 2 and parts[1] == 'device' and 'usb:' in line]
    if len(serials) != 1:
        raise draft.Halt('请只连接一台手机，并确认 USB 调试已授权。')
    serial = serials[0]
    draft.ensure_device(serial)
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


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--data-root', required=True)
    parser.add_argument('action', choices=['run', 'resume', 'approve'])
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
    import re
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
                    draft.save({'phase': 'preflight'}, launch_path)
                    serial, account = inspect_profile(root)
                    music = payload['music']
                    config = dict(run_id=run_id, source=payload['source'], serial=serial, account=account,
                                  title=payload['title'], tag=payload['tags'], cover_text=payload['cover_text'],
                                  music=music['name'], music_artist=music.get('artist') or None,
                                  music_version=music.get('version') or None, music_fallback=payload.get('music_fallback') or 'shortest-any',
                                  adb_port=5038)
                    config_path = root / (run_id + '.config.json')
                    draft.save(config, config_path)
                    options.config = str(config_path)
                    options.before_transfer = lambda: draft.save({'phase': 'runner_entered'}, launch_path)
                    draft.run_config(options)
                elif args.action == 'resume':
                    options.action = 'resume'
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
                draft.record_execution(options, started, started_at, failed)
    finally:
        pass
    state = json.loads(state_path.read_text())
    return {'status': state['status'], 'state_path': str(state_path)}


if __name__ == '__main__':
    output = io.StringIO()
    try:
        with contextlib.redirect_stdout(output):
            result = main()
        print(json.dumps(result, ensure_ascii=False))
    except Exception as error:
        print(json.dumps({'error': str(error)}, ensure_ascii=False))
        sys.exit(2)
