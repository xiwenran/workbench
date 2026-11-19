import argparse
import base64
import io
import json
import os
import sys
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock, patch

import worker


class WorkerRecoveryTests(unittest.TestCase):
    def test_native_control_delegates_capture_and_focus_to_the_evidence_reader(self):
        with tempfile.TemporaryDirectory() as directory:
            control = worker.draft.NativeControl('sample', Path(directory))
            control.native_executable = '/sample-workbench'
            control.native_reader = Mock()
            expected = f'{control.instance}-0001.png'
            control.native_reader.request.side_effect = [{'ok': True}, {'activity':'Editor'}, {'shot':expected}, {'shot':'wrong.png'}]
            with patch.object(control,'adb') as adb:
                control.foreground()
                self.assertEqual(control.activity(),'Editor')
                self.assertEqual(control.capture(),Path(directory)/expected)
                with self.assertRaisesRegex(RuntimeError,'截图回执与当前手机会话不符'):
                    control.capture()
            adb.assert_not_called()
            self.assertEqual(control.sequence,1)
            self.assertEqual([item.args[0] for item in control.native_reader.request.call_args_list],
                             ['foreground','activity','capture','capture'])

    def test_native_ui_reader_delegates_device_startup_and_releases_its_host_pipes(self):
        with tempfile.TemporaryDirectory() as directory:
            control = Mock(native_executable='/sample-workbench', root=Path(directory), serial='original-usb', instance='1a2b3c4d')
            reader = worker.draft.UiReader(control)
            with patch.object(reader,'_native_line',return_value=dict(ready=True)), patch.object(worker.draft.subprocess,'Popen') as popen:
                reader.__enter__()
                command = popen.call_args.args[0]
                self.assertEqual(command[:2], ['/sample-workbench','--mobile-ui-reader'])
                self.assertEqual(command[-2:], ['original-usb','1a2b3c4d'])
                control.adb.assert_not_called()
                reader.close()
                process = popen.return_value
                process.stdin.close.assert_called_once()
                process.stdout.close.assert_called_once()
                process.kill.assert_not_called()

    def test_rust_session_cancellation_signals_cleanup_without_killing_the_owner(self):
        with tempfile.TemporaryDirectory() as directory:
            control = worker.draft.NativeControl('sample', Path(directory))
            receiver, control.native_cancel = os.pipe()
            try:
                control.native_session = True
                control.native = Mock()
                control._interrupt_native()
                self.assertEqual(os.read(receiver,1), b'')
                control.native.stdin.close.assert_called_once()
                control.native.kill.assert_not_called()
            finally:
                os.close(receiver)

    def test_native_pending_music_only_reads_back_without_selecting_again(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / 'task.json'
            selected = dict(name='原曲',artist='原作者',seconds=39,query='原曲 原作者',card_title='原曲')
            state = dict(run_id='abc12345',status='music_use_requested',music='原曲',music_artist='原作者',
                         music_fallback='stop',music_selection=selected)
            path.write_text(json.dumps(state))
            phone = Mock()
            phone.state_path = path
            phone.shot = Path('1234abcd-0001.png')
            phone.control.root = path.parent
            phone.control.interval = .3
            phone.screen.return_value = []

            def readback(action, *, music, on_callback):
                self.assertEqual(action, 'use_music')
                self.assertIs(music['apply'], False)
                self.assertEqual(music['track']['artist'], '原作者')
                return dict(editor_screenshot=on_callback('screen')['shot'])

            phone.control._native_action.side_effect = readback
            worker.draft.music_native(phone, state)
            saved = json.loads(path.read_text())
            self.assertEqual(saved['status'], 'music_selected')
            self.assertEqual(saved['music_selection']['editor_screenshot'], str(path.parent / phone.shot.name))
            phone.control._native_action.assert_called_once()

    def test_native_reopened_draft_reserves_attempt_and_rejects_unobserved_proof(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / 'task.json'
            state = dict(run_id='abc12345', status='save_requested', account='原账号', music='原曲', title='原题',
                         tags=['甲', '乙', '丙', '丁', '戊'], images=[{}])
            path.write_text(json.dumps(state))
            phone = Mock()
            phone.control.interval = .3

            def absent(kind, *, verify, on_callback):
                self.assertEqual(kind, 'verify_draft')
                self.assertIs(verify['recovering'], True)
                self.assertIs(on_callback('reserve'), True)
                self.assertEqual(json.loads(path.read_text())['verification_attempts'], 1)
                return dict(image_count=1, draft_list='outside.png')

            phone.control._native_action.side_effect = absent
            with self.assertRaisesRegex(worker.draft.Halt, '缺少本次证据'):
                worker.draft.verify_draft_native(phone, state, path, existing=True)
            self.assertEqual(json.loads(path.read_text())['status'], 'save_requested')
            phone.tap.assert_not_called()
            self.assertIsNone(phone.control.deadline)

    def test_native_filled_draft_replay_uses_read_only_field_values(self):
        state = {'run_id': 'abc12345', 'status': 'filled_verified', 'title': '原题', 'tags': ['一', '二', '三', '四', '五']}
        phone = Mock()
        phone.control.interval = .3
        phone.screen.return_value = [dict(text='添加标题', actual_text='添加标题', focused=True, editable=True, bounds=[200,1040,900,1170])]
        saved = dict(state)

        def readback(kind, *, fill, on_callback):
            self.assertEqual(kind, 'fill_draft')
            self.assertIs(fill['verify_only'], True)
            self.assertEqual(on_callback('screen')['controls'][0]['actual_text'], '添加标题')
            self.assertIs(on_callback('screen')['controls'][0]['focused'], True)
            with self.assertRaisesRegex(worker.draft.Halt, '原草稿状态'):
                on_callback('reserve')

        phone.control._native_action.side_effect = readback
        worker.draft.fill_native(phone, state, verify_only=True)
        self.assertEqual(state, saved)
        phone.control.record.assert_not_called()

    def test_native_selection_restarts_in_editor_readback_after_next_was_requested(self):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / 'task.json'
            state = dict(run_id='abc12345', album='ND_abc12345', status='album_open', images=[{}])
            path.write_text(json.dumps(state))
            phone = Mock()
            phone.shot = Path('abc12345-0020.png')
            phone.control.interval = .3
            phone.screen.return_value = [dict(text='选择音乐', x=650, y=220), dict(text='文字', x=100, y=800)]

            def interrupted(action, *, selection, on_callback):
                self.assertEqual(action, 'select_images')
                self.assertFalse(selection['next_requested'])
                self.assertIs(on_callback('next_requested'), True)
                raise RuntimeError('下一步结果未知')

            phone.control._native_action.side_effect = interrupted
            with self.assertRaisesRegex(RuntimeError, '下一步结果未知'):
                worker.draft.select_images_native(phone, state, path)
            reopened = json.loads(path.read_text())
            self.assertIs(reopened['selection_next_requested'], True)

            def verify_only(action, *, selection, on_callback):
                self.assertTrue(selection['next_requested'])
                self.assertEqual(on_callback('editor')['shot'], phone.shot.name)
                with self.assertRaisesRegex(worker.draft.Halt, '与原任务状态不符'):
                    on_callback('next_requested')

            phone.control._native_action.side_effect = verify_only
            worker.draft.select_images_native(phone, reopened, path)
            phone.tap.assert_not_called()

    def test_native_draft_unknown_result_keeps_original_save_intent_and_refuses_second_attempt(self):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / 'task.json'
            state = dict(run_id='abc12345', status='filled_verified')
            path.write_text(json.dumps(state))
            phone = Mock()
            phone.control.interval = .3
            phone.wait_for.return_value = [dict(text='存草稿', x=100, y=100), dict(text='不存草稿', x=120, y=110)]

            def interrupted(action, *, on_callback, **_):
                self.assertEqual(action, 'save_draft')
                on_callback('foreground');on_callback('foreground')
                self.assertEqual(on_callback('menu'), [dict(x=100,y=100)])
                self.assertIs(on_callback('reserve'), True)
                self.assertEqual(json.loads(path.read_text())['status'], 'save_requested')
                raise RuntimeError('保存结果未知')

            phone.control._native_action.side_effect = interrupted
            with self.assertRaisesRegex(RuntimeError, '保存结果未知'):
                worker.draft.save_draft_native(phone, state, path)
            with self.assertRaisesRegex(RuntimeError, '已请求保存'):
                worker.draft.save_draft_native(phone, state, path)
            phone.control._native_action.assert_called_once()
            self.assertEqual(len(json.loads(path.read_text())['history']), 1)

    def test_native_control_timeout_closes_the_socket_and_disallows_more_commands(self):
        with tempfile.TemporaryDirectory() as folder:
            control = worker.draft.NativeControl('sample', Path(folder))
            control.native = SimpleNamespace(stdin=io.BytesIO(), kill=Mock())
            control.sock = Mock()
            with patch.object(control, '_native_reply', side_effect=RuntimeError('结果待核对')):
                with self.assertRaisesRegex(RuntimeError, '结果待核对'):
                    control._native_action('tap', x=10, y=10)
            control.sock.shutdown.assert_called_once()
            control.native.kill.assert_called_once()
            with self.assertRaisesRegex(RuntimeError, '已关闭'):
                control._native_action('tap', x=20, y=20)
            self.assertEqual(len(control.native.stdin.getvalue().splitlines()), 1)

    def test_native_paste_keeps_the_original_foreground_checks(self):
        with tempfile.TemporaryDirectory() as folder:
            control = worker.draft.NativeControl('sample', Path(folder))
            control.native_executable = '/sample-workbench'
            events = []
            with patch.object(control,'foreground',side_effect=lambda: events.append('check')), patch.object(
                    control,'_native_action',side_effect=lambda kind,**_: events.append(kind)
            ), patch.object(worker.draft.time,'sleep'), patch.object(control,'record'):
                control.paste('本次题目')
            self.assertEqual(events, ['check', 'clipboard', 'check', 'key'])

    def test_native_screen_returns_the_matching_snapshot_without_legacy_reparse(self):
        reader = worker.draft.UiReader(None)
        reader.native = SimpleNamespace(stdin=io.BytesIO())
        xml = b'<hierarchy />'
        lines = [{'text': '本次相册'}]
        current = dict(id='abc-0001', xml=base64.b64encode(xml).decode('ascii'), nodes=lines)
        with patch.object(reader, '_native_line', side_effect=[current, current]), patch.object(reader, 'dump') as legacy:
            self.assertEqual(reader.dump_with_nodes('abc-0001', timeout=1), (xml, lines))
            packet = json.loads(reader.native.stdin.getvalue())
            self.assertEqual((packet['id'],packet['kind']),('abc-0001','dump'))
            self.assertIsInstance(packet['expires_at_ns'],int)
            with self.assertRaisesRegex(RuntimeError, '编号不符'):
                reader.dump_with_nodes('abc-0002', timeout=1)
            legacy.assert_not_called()

    def test_started_task_in_own_album_recovers_without_creating_again(self):
        state={'status':'ui_started','serial':'test','account':'老师','album':'ND_abc12345','images':[{}],'cover_text':'测试','music':'测试'}
        with tempfile.TemporaryDirectory() as folder:
            p=Path(folder)/'state.json';p.write_text(json.dumps(state))
            with patch.object(worker.draft,'ensure_device'),patch.object(worker.draft,'Phone') as factory,patch.object(worker.draft,'select_images'),patch.object(worker.draft,'music',return_value={}),patch.object(worker.draft,'fill'),patch.object(worker.draft,'save_draft'),patch.object(worker.draft,'verify_draft'):
                phone=factory.return_value.__enter__.return_value
                phone.control.native_executable = None
                phone.screen.return_value=[{'text':'ND_abc12…','y':225},{'text':'下一步','y':2500}]
                worker.draft.compose(argparse.Namespace(state=str(p),interval=.3))
                phone.control.require_activity.assert_not_called()
                self.assertNotIn((595,2540),[call.args for call in phone.tap.call_args_list])

    def test_adb_space_separated_device_row_is_recognized(self):
        lines = [{'text':'测试老师','y':224,'bounds':[52,187,637,261],'clickable':False,'resource_id':''}]
        with tempfile.TemporaryDirectory() as folder, patch.object(worker.draft,'command',return_value='List of devices attached\nb5458d6c    device usb:123 model:test\n'), patch.object(worker.draft,'ensure_device'), patch.object(worker.draft,'Phone') as factory:
            phone=factory.return_value.__enter__.return_value
            phone.control.activity.return_value=None;phone.screen.return_value=lines;phone.has.return_value=True
            self.assertEqual(worker.inspect_profile(Path(folder)),('b5458d6c','测试老师'))

    def invoke(self, root, action, **extra):
        payload = {'run_id': 'abc12345', 'source': str(root / 'images'), 'title': '测试',
                   'tags': ['一', '二', '三', '四', '五'], 'cover_text': '测试', 'music': {'name': '测试'}}
        payload.update(extra)
        with patch.object(sys, 'argv', ['worker', '--data-root', str(root), action]), patch.object(sys, 'stdin', io.StringIO(json.dumps(payload))):
            return worker.main()

    def test_resume_without_state_or_launch_never_starts_again(self):
        with tempfile.TemporaryDirectory() as folder:
            with patch.object(worker, 'inspect_profile') as inspect, patch.object(worker.draft, 'run_config') as run:
                with self.assertRaisesRegex(worker.draft.Halt, '原任务状态缺失'):
                    self.invoke(Path(folder), 'resume')
                inspect.assert_not_called();run.assert_not_called()

    def test_missing_receipt_after_runner_entry_stops(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder);(root / 'states').mkdir()
            (root / 'states/abc12345.launch.json').write_text(json.dumps({'phase': 'runner_entered'}))
            with patch.object(worker, 'inspect_profile') as inspect, patch.object(worker.draft, 'run_config') as run:
                with self.assertRaisesRegex(worker.draft.Halt, '原任务状态缺失'):
                    self.invoke(root, 'resume')
                inspect.assert_not_called();run.assert_not_called()

    def test_proven_preflight_failure_can_continue_same_task(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            with patch.object(worker, 'inspect_profile', side_effect=worker.draft.Halt('手机未就绪')):
                with self.assertRaisesRegex(worker.draft.Halt, '未就绪'):
                    self.invoke(root, 'run')
            self.assertEqual(json.loads((root / 'states/abc12345.launch.json').read_text())['phase'], 'preflight')
            def fake_run(args):
                worker.draft.save({'status': 'content_verified'}, root / 'states/abc12345.json')
            with patch.object(worker, 'inspect_profile', return_value=('test', '老师')), patch.object(worker.draft, 'run_config', side_effect=fake_run) as run:
                self.assertEqual(self.invoke(root, 'resume')['status'], 'content_verified')
                run.assert_called_once()

    def test_runner_preflight_failure_remains_resumable_until_transfer(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            states = root / 'states'
            with patch.object(worker, 'inspect_profile', return_value=('test', '老师')), patch.object(
                worker.draft, 'run_config', side_effect=worker.draft.Halt('预检断开')
            ):
                with self.assertRaisesRegex(worker.draft.Halt, '预检断开'):
                    self.invoke(root, 'run')
            launch = states / 'abc12345.launch.json'
            self.assertEqual(json.loads(launch.read_text())['phase'], 'preflight')
            def fake_run(args):
                worker.draft.save({'status': 'content_verified'}, states / 'abc12345.json')
                args.before_transfer()
            with patch.object(worker, 'inspect_profile', return_value=('test', '老师')), patch.object(
                worker.draft, 'run_config', side_effect=fake_run
            ):
                self.assertEqual(self.invoke(root, 'resume')['status'], 'content_verified')
            self.assertEqual(json.loads(launch.read_text())['phase'], 'runner_entered')

    def test_approve_never_launches_from_preflight(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            (root / 'states').mkdir()
            (root / 'states/abc12345.launch.json').write_text(json.dumps({'phase': 'preflight'}))
            with patch.object(worker.draft, 'run_config') as run:
                with self.assertRaisesRegex(worker.draft.Halt, '原验收记录缺失'):
                    self.invoke(root, 'approve')
                run.assert_not_called()

    def test_native_handoff_uses_only_the_pinned_usb_device(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            states = root / 'states'
            states.mkdir()
            launch = states / 'abc12345.launch.json'
            launch.write_text(json.dumps({'phase': 'preflight', 'device_serial': 'original-device'}))
            def fake_run(args):
                self.assertTrue(args.prepare_only)
                worker.draft.save({'status': 'validated'}, states / 'abc12345.json')
                args.before_transfer()
            with patch.object(worker, 'inspect_profile', return_value=('original-device', '老师')) as inspect, patch.object(
                worker.draft, 'run_config', side_effect=fake_run
            ) as run:
                with self.assertRaisesRegex(worker.draft.Halt, '预检设备已变化'):
                    self.invoke(root, 'prepare-native', device_serial='other-device', device_receipt_sha256=None)
                inspect.assert_not_called()
                self.assertEqual(self.invoke(root, 'prepare-native', device_serial='original-device', device_receipt_sha256=None)['status'], 'validated')
                inspect.assert_called_once_with(root.resolve(), 'original-device')
                run.assert_called_once()
            self.assertEqual(json.loads(launch.read_text()), {'phase': 'runner_entered', 'device_serial': 'original-device'})

    def test_native_resume_waits_for_rust_album_transfer(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            states = root / 'states'
            states.mkdir()
            state = states / 'abc12345.json'
            state.write_text(json.dumps({'run_id': 'abc12345', 'serial': 'original-device', 'status': 'validated'}))
            with patch.object(worker.draft, 'resume') as resume, patch.object(worker.draft, 'ensure_device') as ensure:
                with self.assertRaisesRegex(worker.draft.Halt, '先完成工作台传图'):
                    self.invoke(root, 'resume', device_serial='original-device', device_receipt_sha256=worker.draft.sha256(state))
                resume.assert_not_called()
                ensure.assert_not_called()

    def test_changed_receipt_stops_before_any_legacy_resume(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            states = root / 'states'
            states.mkdir()
            state = states / 'abc12345.json'
            state.write_text(json.dumps({'run_id': 'abc12345', 'serial': 'original-device', 'status': 'ui_started'}))
            old_digest = worker.draft.sha256(state)
            state.write_text(json.dumps({'run_id': 'abc12345', 'serial': 'original-device', 'status': 'saved_unverified'}))
            current = state.read_bytes()
            with patch.object(worker.draft, 'resume') as resume:
                with self.assertRaisesRegex(worker.draft.Halt, '回执已变化'):
                    self.invoke(root, 'resume', device_serial='original-device', device_receipt_sha256=old_digest)
                resume.assert_not_called()
            self.assertEqual(state.read_bytes(), current)

    def test_physical_size_is_not_enough_if_the_override_changed_after_preflight(self):
        rows = 'List of devices attached\noriginal-device device usb:1-2 model:xiaomi\n'
        with tempfile.TemporaryDirectory() as folder, patch.object(worker.draft, 'command', return_value=rows), patch.object(
            worker.draft, 'adb', return_value='Physical size: 1200x2670\nOverride size: 1080x2400'
        ), patch.object(worker.draft, 'Phone') as phone:
            with self.assertRaisesRegex(worker.draft.Halt, '有效尺寸'):
                worker.inspect_profile(Path(folder), 'original-device')
            phone.assert_not_called()


if __name__ == '__main__':
    unittest.main()
