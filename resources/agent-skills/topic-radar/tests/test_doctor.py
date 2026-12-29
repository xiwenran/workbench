"""topic-radar doctor 断网与子进程异常结构化捕获单测（离线无外网请求）。"""
import contextlib
import io
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from types import SimpleNamespace
from unittest.mock import patch

sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
import yizhuan_radar_sync as radar


class TopicRadarDoctorTests(unittest.TestCase):
    def test_doctor_handles_subprocess_timeout_without_traceback(self):
        with tempfile.TemporaryDirectory() as tmp:
            buf = io.StringIO()
            with patch.object(radar.shutil, "which", return_value="/usr/local/bin/yizhuan"), \
                 patch.object(radar.subprocess, "run", side_effect=subprocess.TimeoutExpired(["yizhuan", "doctor"], 30)), \
                 patch.object(sys, "argv", ["yizhuan_radar_sync.py", "doctor", "--data-dir", tmp]), \
                 contextlib.redirect_stdout(buf):
                code = radar.main()
            data = json.loads(buf.getvalue())
            self.assertEqual(code, 0)
            self.assertTrue(data["ok"])
            self.assertFalse(data["collectorAvailable"])
            self.assertEqual(data["collectorError"], "TimeoutExpired")

    def test_doctor_handles_oserror_and_require_collector_returns_nonzero_json(self):
        with tempfile.TemporaryDirectory() as tmp:
            buf = io.StringIO()
            with patch.object(radar.shutil, "which", return_value="/usr/local/bin/yizhuan"), \
                 patch.object(radar.subprocess, "run", side_effect=OSError("exec format error")), \
                 patch.object(sys, "argv", ["yizhuan_radar_sync.py", "doctor", "--data-dir", tmp, "--require-collector"]), \
                 contextlib.redirect_stdout(buf):
                code = radar.main()
            data = json.loads(buf.getvalue())
            self.assertEqual(code, 1)
            self.assertFalse(data["ok"])
            self.assertFalse(data["collectorAvailable"])
            self.assertEqual(data["collectorError"], "OSError")

    def test_doctor_handles_membership_probe_timeout(self):
        with tempfile.TemporaryDirectory() as tmp:
            buf = io.StringIO()
            ok_doc = SimpleNamespace(returncode=0, stdout="[OK] api_auth", stderr="")
            with patch.object(radar.shutil, "which", return_value="/usr/local/bin/yizhuan"), \
                 patch.object(radar.subprocess, "run", side_effect=[ok_doc, subprocess.TimeoutExpired(["yizhuan"], 90)]), \
                 patch.object(sys, "argv", ["yizhuan_radar_sync.py", "doctor", "--data-dir", tmp]), \
                 contextlib.redirect_stdout(buf):
                code = radar.main()
            data = json.loads(buf.getvalue())
            self.assertEqual(code, 0)
            self.assertTrue(data["ok"])
            self.assertFalse(data["collectorAvailable"])
            self.assertEqual(data["collectorError"], "TimeoutExpired")


if __name__ == "__main__":
    unittest.main()
