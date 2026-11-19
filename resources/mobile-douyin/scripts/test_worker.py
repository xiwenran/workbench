import argparse
import io
import json
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import worker


class WorkerRecoveryTests(unittest.TestCase):
    def test_started_task_in_own_album_recovers_without_creating_again(self):
        state={'status':'ui_started','serial':'test','account':'老师','album':'ND_abc12345','images':[{}],'cover_text':'测试','music':'测试'}
        with tempfile.TemporaryDirectory() as folder:
            p=Path(folder)/'state.json';p.write_text(json.dumps(state))
            with patch.object(worker.draft,'ensure_device'),patch.object(worker.draft,'Phone') as factory,patch.object(worker.draft,'select_images'),patch.object(worker.draft,'music',return_value={}),patch.object(worker.draft,'fill'),patch.object(worker.draft,'save_draft'),patch.object(worker.draft,'verify_draft'):
                phone=factory.return_value.__enter__.return_value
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

    def invoke(self, root, action):
        payload = {'run_id': 'abc12345', 'source': str(root / 'images'), 'title': '测试',
                   'tags': ['一', '二', '三', '四', '五'], 'cover_text': '测试', 'music': {'name': '测试'}}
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


if __name__ == '__main__':
    unittest.main()
