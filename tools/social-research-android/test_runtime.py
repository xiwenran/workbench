import importlib.util
import json
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location("android_runtime", Path(__file__).with_name("runtime.py"))
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)


class RuntimeBoundaryTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name).resolve()
        self.device = {"adbPort": 5038, "emulatorPort": 5560, "serial": "emulator-5560", "name": "owned-avd"}
        (self.root / "device.json").write_text(json.dumps(self.device))
        (self.root / "runtime-env.json").write_text("{}")
        self.runtime = module.Runtime(self.root)

    def test_device_operations_share_one_os_lock_and_release_after_failure(self):
        other = module.Runtime(self.root)
        with self.runtime.device_lease(), patch.object(module.os, "kill") as kill:
            with self.assertRaisesRegex(RuntimeError, "另一个任务"):
                other.stop()
            kill.assert_not_called()
        with self.assertRaisesRegex(ValueError, "fixture"):
            with self.runtime.device_lease():
                raise ValueError("fixture")
        with other.device_lease():
            pass

    def test_platform_runtime_mapping_stays_inside_approved_root(self):
        child = self.root / "providers/xhs"
        child.mkdir(parents=True)
        mapping = self.root / "platform-runtimes.json"
        mapping.write_text(json.dumps({"version": 1, "platforms": {"xhs": "providers/xhs"}}))
        self.assertEqual(module.resolve_runtime(self.root, "xhs"), child)
        self.assertEqual(module.resolve_runtime(self.root, "douyin"), self.root)
        (self.root / "escape").symlink_to(self.root.parent, target_is_directory=True)
        for target in ["../outside", str(child), "missing", "escape"]:
            mapping.write_text(json.dumps({"version": 1, "platforms": {"xhs": target}}))
            with self.assertRaises(RuntimeError):
                module.resolve_runtime(self.root, "xhs")

    def test_recycled_pid_from_other_avd_is_not_owned(self):
        (self.root / "emulator-process.json").write_text('{"pid":123}')
        responses = [
            subprocess.CompletedProcess([], 0, stdout=str(self.root / "sdk/emulator/qemu") + "\n"),
            subprocess.CompletedProcess([], 0, stdout="qemu -avd different-avd -port 5560 -no-window"),
        ]
        with patch.object(module.subprocess, "run", side_effect=responses), patch.object(module.os, "kill") as kill:
            with self.assertRaisesRegex(RuntimeError, "其他虚拟设备"):
                self.runtime.stop()
            kill.assert_not_called()

    def test_shared_sdk_symlink_still_requires_matching_device_and_port(self):
        shared = self.root / "shared-sdk"
        (shared / "emulator").mkdir(parents=True)
        (self.root / "sdk").symlink_to(shared, target_is_directory=True)
        (self.root / "emulator-process.json").write_text('{"pid":123}')
        command = str(shared / "emulator/qemu")
        with patch.object(module.subprocess, "run", side_effect=[
            subprocess.CompletedProcess([], 0, stdout=command),
            subprocess.CompletedProcess([], 0, stdout="qemu -avd owned-avd -port 5560 -no-window"),
        ]):
            self.assertEqual(self.runtime.owned_process(), 123)
        with patch.object(module.subprocess, "run", side_effect=[
            subprocess.CompletedProcess([], 0, stdout=command),
            subprocess.CompletedProcess([], 0, stdout="qemu -avd owned-avd -port 5562 -no-window"),
        ]):
            with self.assertRaisesRegex(RuntimeError, "其他虚拟设备"):
                self.runtime.owned_process()

    def test_serial_collision_cannot_be_reported_ready(self):
        with patch.object(module.socket, "create_connection"), patch.object(self.runtime, "adb_run", side_effect=[
            subprocess.CompletedProcess([], 0, stdout=b"1"),
            subprocess.CompletedProcess([], 0, stdout=b"other-avd\nOK\n"),
        ]):
            with self.assertRaisesRegex(RuntimeError, "其他虚拟设备"):
                self.runtime.status()

    def test_ready_device_stops_using_verified_adb_not_host_signal(self):
        with patch.object(self.runtime, "owned_process", side_effect=[123, None]), patch.object(
            self.runtime, "status", return_value={"state": "ready"}
        ), patch.object(self.runtime, "adb_run", return_value=subprocess.CompletedProcess([], 0)) as adb, patch.object(module.os, "kill") as kill:
            self.assertEqual(self.runtime.stop()["state"], "stopped")
            adb.assert_called_once_with("emu", "kill")
            kill.assert_not_called()

    def test_windows_process_verification_rejects_other_program(self):
        self.runtime.windows = True
        (self.root / "emulator-process.json").write_text('{"pid":123}')
        result = subprocess.CompletedProcess([], 0, stdout=json.dumps({"ExecutablePath": str(self.root / "other.exe"), "CommandLine": "other.exe"}))
        with patch.object(module.subprocess, "run", return_value=result), patch.object(module.os, "kill") as kill:
            with self.assertRaisesRegex(RuntimeError, "其他程序"):
                self.runtime.owned_process()
            kill.assert_not_called()

    def test_missing_adb_does_not_mean_running_emulator_stopped(self):
        with patch.object(module.socket, "create_connection", side_effect=ConnectionRefusedError), patch.object(
            self.runtime, "owned_process", return_value=123
        ):
            self.assertEqual(self.runtime.status()["state"], "adb_unavailable")

    def test_failed_screenshot_is_not_saved_as_png(self):
        with patch.object(self.runtime, "status", return_value={"state": "ready"}), patch.object(
            self.runtime, "adb_run", return_value=subprocess.CompletedProcess([], 0, stdout=b"error")
        ):
            with self.assertRaisesRegex(RuntimeError, "截图未成功"):
                self.runtime.capture()
        self.assertFalse((self.root / "evidence").exists())

    def test_wrong_apk_signature_is_rejected_before_install(self):
        tools = self.root / "sdk/build-tools/35.0.0/lib"
        tools.mkdir(parents=True); (tools / "apksigner.jar").write_bytes(b"test")
        java = self.root / "java-home/bin/java"; java.parent.mkdir(parents=True); java.write_bytes(b"test")
        response = subprocess.CompletedProcess([], 0, stdout="Signer #1 certificate SHA-256 digest: " + "0" * 64)
        with patch.object(module.subprocess, "run", return_value=response) as run:
            with self.assertRaisesRegex(RuntimeError, "签名"):
                self.runtime.verify_apk(self.root / "test.apk", "xhs")
            self.assertEqual(run.call_count, 1)

    def test_platform_package_mapping_remains_restricted(self):
        self.assertEqual(self.runtime.package_for("douyin"), "com.ss.android.ugc.aweme.mobile")
        self.runtime.device["appPackage"] = "com.ss.android.ugc.aweme"
        self.assertEqual(self.runtime.package_for("douyin"), "com.ss.android.ugc.aweme")
        with self.assertRaisesRegex(RuntimeError, "包名"):
            self.runtime.package_for("xhs")

    def test_installed_verified_version_is_not_installed_twice(self):
        apk = self.root / "test.apk"; apk.write_bytes(b"synthetic")
        with patch.object(self.runtime, "status", return_value={"state": "ready"}), patch.object(
            self.runtime, "verify_apk", return_value=("com.xingin.xhs", "42")
        ), patch.object(self.runtime, "installed_version", return_value="42"), patch.object(module.subprocess, "run") as run:
            result = self.runtime.install_app(apk, "xhs")
            self.assertTrue(result["alreadyInstalled"])
            run.assert_not_called()

    def test_install_timeout_requires_version_readback_before_success(self):
        apk = self.root / "test.apk"; apk.write_bytes(b"synthetic")
        with patch.object(self.runtime, "status", return_value={"state": "ready"}), patch.object(
            self.runtime, "verify_apk", return_value=("com.xingin.xhs", "42")
        ), patch.object(self.runtime, "installed_version", side_effect=[None, "42"]), patch.object(
            module.subprocess, "run", side_effect=subprocess.TimeoutExpired("synthetic-adb", 240)
        ):
            self.assertTrue(self.runtime.install_app(apk, "xhs")["confirmedAfterTimeout"])
        with patch.object(self.runtime, "status", return_value={"state": "ready"}), patch.object(
            self.runtime, "verify_apk", return_value=("com.xingin.xhs", "42")
        ), patch.object(self.runtime, "installed_version", return_value=None), patch.object(
            module.subprocess, "run", side_effect=subprocess.TimeoutExpired("synthetic-adb", 240)
        ):
            with self.assertRaisesRegex(RuntimeError, "结果尚未确认"):
                self.runtime.install_app(apk, "xhs")

    def test_recycled_launcher_recovers_only_matching_sdk_avd_and_port(self):
        (self.root / "emulator-process.json").write_text('{"pid":123}')
        exe = str(self.root / "sdk/emulator/qemu")
        responses = [
            subprocess.CompletedProcess([], 0, stdout="/other/python\n"),
            subprocess.CompletedProcess([], 0, stdout=f"456 {exe}\n457 {exe}\n901 /other-sdk/emulator/qemu\n"),
            subprocess.CompletedProcess([], 0, stdout=f"{exe} -avd owned-avd -port 5560 -no-window"),
            subprocess.CompletedProcess([], 0, stdout=f"{exe} -avd other-avd -port 5562 -no-window"),
        ]
        with patch.object(module.subprocess, "run", side_effect=responses) as run, patch.object(module.os, "kill") as kill:
            self.assertEqual(self.runtime.owned_process(), 456)
            kill.assert_not_called()
            self.assertFalse(any("901" in args[0] for args, _ in run.call_args_list))

    def test_windows_exited_launcher_recovers_verified_qemu(self):
        self.runtime.windows = True
        (self.root / "emulator-process.json").write_text('{"pid":123}')
        rows = [{"ProcessId":456,"ExecutablePath":str(self.root / "sdk/emulator/qemu.exe"),"CommandLine":"qemu.exe -avd owned-avd -port 5560 -no-window"},
                {"ProcessId":789,"ExecutablePath":str(self.root / "foreign/qemu.exe"),"CommandLine":"qemu.exe -avd owned-avd -port 5560 -no-window"}]
        with patch.object(module.subprocess, "run", side_effect=[subprocess.CompletedProcess([], 0, stdout=""), subprocess.CompletedProcess([], 0, stdout=json.dumps(rows))]):
            self.assertEqual(self.runtime.owned_process(), 456)


if __name__ == "__main__":
    unittest.main()
