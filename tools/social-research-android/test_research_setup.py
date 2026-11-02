"""研究准备的隔离、幂等与失败证据；不连接设备。"""
import hashlib
import json
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import MagicMock, patch
import urllib.request

import research_setup as setup

INSTALLED_APK = "/data/app/~~sample/com.github.metacubex.clash.meta-sample/base.apk"
VPN_DUMP = ("VPNs:\n  0: " + setup.PACKAGE + "\n    Active package name: " + setup.PACKAGE +
            "\n    Active vpn type: 1\n    NetworkCapabilities: [VpnTransportInfo{type=1, bypassable=false} Uids: <{0-99999}>]\n"
            "    mEventChanges (most recent first):\n      Mode changed: lockdown=true alwaysOn=true calling from1000\n")


class FakeRuntime:
    def __init__(self, root):
        self.root = Path(root)
        self.env = {"TEST_ENV": "isolated"}
        self.device = {"serial": "emulator-5560", "adbPort": 5038}
        self.calls = []
        self.protected = True
        self.current_user = "0"
        self.installed_hash = setup.APK_SHA256
        self.apk_paths = "package:" + INSTALLED_APK
        self.vpn_dump = VPN_DUMP
        self.boot = 0
        self.settings = {"http_proxy": ":0", "captive_portal_mode": "0", "android_id": "0123456789abcdef",
                         "always_on_vpn_app": setup.PACKAGE, "always_on_vpn_lockdown": "1",
                         "always_on_vpn_lockdown_whitelist": "null"}
        self.fail = None
    def owned_process(self):
        return 123
    def research_network(self):
        return self.protected
    def isolation_active(self, pid):
        return self.protected
    def status(self):
        return {"state": "ready"}
    def adb_run(self, *args, timeout=15):
        self.calls.append(args)
        output = ""
        code = 0
        if args == self.fail:
            code = 1
        elif args[:3] == ("shell", "dumpsys", "package"):
            output = "versionCode=211036 minSdk=21\nversionName=2.11.36.Meta\n"
        elif args[:2] == ("shell", "sha256sum"):
            output = (setup.TEMPLATE_SHA256 if args[-1] == setup.GUEST_TEMPLATE else self.installed_hash) + "  " + args[-1]
        elif args == ("shell", "am", "get-current-user"):
            output = self.current_user
        elif args == ("shell", "pm", "path", setup.PACKAGE):
            output = self.apk_paths
        elif args == ("shell", "cat", "/proc/sys/kernel/random/boot_id"):
            output = "boot-" + str(self.boot)
        elif args == ("reboot",):
            self.boot += 1
        elif args[:5] == ("shell", "settings", "--user", "0", "get"):
            output = self.settings[args[-1]]
        elif args[:5] == ("shell", "settings", "--user", "0", "put"):
            self.settings[args[-2]] = args[-1]
        elif args[:5] == ("shell", "settings", "--user", "0", "delete"):
            self.settings[args[-1]] = "null"
        elif args[:3] == ("shell", "settings", "get"):
            output = self.settings[args[-1]]
        elif args[:3] == ("shell", "settings", "put"):
            self.settings[args[-2]] = args[-1]
        elif args == ("shell", "cmd", "wifi", "status"):
            output = "WifiInfo SSID: AndroidWifi, BSSID: 00:13:10:85:fe:01"
        elif args == ("shell", "dumpsys", "vpn_management"):
            output = self.vpn_dump
        return subprocess.CompletedProcess(args, code, stdout=output.encode(), stderr=b"")


UI = {"running": True, "profile": "研究入口", "u2Version": setup.U2_VERSION}


class PrepareTests(unittest.TestCase):
    def test_installed_apk_hash_has_dedicated_timeout_and_still_checks_identity(self):
        with tempfile.TemporaryDirectory() as root:
            runtime = FakeRuntime(root)
            original = runtime.adb_run
            def slow_hash(*args, timeout=15):
                if args[:2] == ('shell', 'sha256sum') and timeout <= 16.66:
                    raise subprocess.TimeoutExpired(args, timeout)
                return original(*args, timeout=timeout)
            runtime.adb_run = slow_hash
            setup.verify_installed_apk(runtime)
            runtime.installed_hash = '0' * 64
            with self.assertRaisesRegex(RuntimeError, 'SHA-256'):
                setup.verify_installed_apk(runtime)

    def test_ui_sets_supported_click_delay_before_navigating(self):
        d = MagicMock()
        d.settings = {}
        d.app_current.return_value = {'package': setup.PACKAGE}
        d.shell.return_value.exit_code = 0
        d.shell.return_value.output = ''
        d.return_value.wait.return_value = False
        def first_tap(*args, **kwargs):
            self.assertEqual(d.settings.get('operation_delay'), (0, 0.4))
            raise RuntimeError('first navigation reached')
        with patch.object(setup, 'tap', side_effect=first_tap), self.assertRaisesRegex(RuntimeError, 'first navigation reached'):
            setup.ui_prepare(d, False)

    def test_tap_requeries_once_only_for_pre_click_stale_element(self):
        first, second = MagicMock(), MagicMock()
        first.click.side_effect = RuntimeError('androidx.test.uiautomator.StaleObjectException')
        with patch.object(setup, 'wait', side_effect=[first, second]) as wait, patch.object(setup.time, 'sleep'):
            setup.tap(MagicMock(), text='下载')
        self.assertEqual(wait.call_count, 2)
        second.click.assert_called_once()
        first.click.side_effect = RuntimeError('fixture transport failure')
        with patch.object(setup, 'wait', return_value=first) as wait:
            with self.assertRaisesRegex(RuntimeError, 'transport failure'):
                setup.tap(MagicMock(), text='下载')
            self.assertEqual(wait.call_count, 1)

    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        self.runtime = FakeRuntime(self.temporary.name)
        sleeping = patch.object(setup.time, 'sleep')
        sleeping.start()
        self.addCleanup(sleeping.stop)

    def test_unprotected_refused_before_adb_or_ui(self):
        self.runtime.protected = False
        with patch.object(setup, "ui_process") as ui, self.assertRaisesRegex(RuntimeError, "受保护"):
            setup.prepare(self.runtime)
        self.assertEqual(self.runtime.calls, [])
        ui.assert_not_called()

    def test_boot_not_ready_refused(self):
        self.runtime.status = lambda: {"state": "starting"}
        with self.assertRaisesRegex(RuntimeError, "开机"):
            setup.prepare(self.runtime)

    def test_initial_scan_waits_for_known_virtual_ap_before_connecting(self):
        original = self.runtime.adb_run
        scans = iter(["", "00:13:10:85:fe:01 2447 -50 AndroidWifi [ESS]"])
        statuses = iter(["Wifi is disconnected", "SSID: AndroidWifi, BSSID: 00:13:10:85:fe:01"])
        def command(*args, **kwargs):
            if args == ("shell", "cmd", "wifi", "list-scan-results"):
                return subprocess.CompletedProcess(args, 0, stdout=next(scans).encode(), stderr=b"")
            if args == ("shell", "cmd", "wifi", "status"):
                return subprocess.CompletedProcess(args, 0, stdout=next(statuses).encode(), stderr=b"")
            return original(*args, **kwargs)
        self.runtime.adb_run = command
        with patch.object(setup, "ui_process", return_value=UI):
            setup.prepare(self.runtime)
        self.assertIn(("shell", "cmd", "wifi", "connect-network", "AndroidWifi", "open"), self.runtime.calls)

    def test_disabled_wifi_is_enabled_before_reading_or_scanning_virtual_ap(self):
        original = self.runtime.adb_run
        enabled = False
        def command(*args, **kwargs):
            nonlocal enabled
            if args == ("shell", "svc", "wifi", "enable"):
                enabled = True
            if args == ("shell", "cmd", "wifi", "status") and not enabled:
                return subprocess.CompletedProcess(args, 0, stdout=b"Wifi is disabled", stderr=b"")
            if args == ("shell", "cmd", "wifi", "list-scan-results") and not enabled:
                return subprocess.CompletedProcess(args, 0, stdout=b"Wifi scanning is only available when wifi is enabled\nNo scan results", stderr=b"")
            return original(*args, **kwargs)
        self.runtime.adb_run = command
        with patch.object(setup, "ui_process", return_value=UI):
            setup.prepare(self.runtime)
        self.assertTrue(enabled)

    def test_first_vpn_install_waits_for_slow_emulator_then_verifies_package(self):
        original = self.runtime.adb_run
        installed = False
        def command(*args, **kwargs):
            nonlocal installed
            if args[:3] == ("shell", "dumpsys", "package") and not installed:
                return subprocess.CompletedProcess(args, 0, stdout=b"", stderr=b"")
            if args[:2] == ("install", "-r"):
                self.assertGreaterEqual(kwargs.get("timeout", 15), 120)
                installed = True
                return subprocess.CompletedProcess(args, 0, stdout=b"Success", stderr=b"")
            return original(*args, **kwargs)
        self.runtime.adb_run = command
        with patch.object(setup, "obtain_apk", return_value=Path("fixture.apk")), patch.object(setup, "ui_process", return_value=UI):
            setup.prepare(self.runtime)
        self.assertTrue(installed)

    def test_unknown_wifi_never_connects_and_preserves_failure_evidence(self):
        original = self.runtime.adb_run
        def command(*args, **kwargs):
            if args == ("shell", "cmd", "wifi", "status"):
                return subprocess.CompletedProcess(args, 0, stdout=b"Wifi is disconnected", stderr=b"")
            if args == ("shell", "cmd", "wifi", "list-scan-results"):
                return subprocess.CompletedProcess(args, 0, stdout=b"11:22:33:44:55:66 AndroidWifi [ESS]", stderr=b"")
            return original(*args, **kwargs)
        self.runtime.adb_run = command
        with patch.object(setup, "ui_process") as ui, self.assertRaisesRegex(RuntimeError, "未识别"):
            setup.prepare(self.runtime)
        ui.assert_not_called()
        self.assertFalse(any("connect-network" in a for a in self.runtime.calls))
        self.assertIn("11:22:33:44:55:66", (self.runtime.root / "research-wifi-error.log").read_text())

    def test_apk_requires_size_and_hash(self):
        apk = self.runtime.root / "sample.apk"
        apk.write_bytes(b"sample")
        with self.assertRaisesRegex(RuntimeError, "SHA-256"):
            setup.verify_apk(apk)
        with patch.object(setup, "APK_BYTES", 6), self.assertRaisesRegex(RuntimeError, "SHA-256"):
            setup.verify_apk(apk)
        with patch.object(setup, "APK_BYTES", 6), patch.object(setup, "APK_SHA256", hashlib.sha256(b"sample").hexdigest()):
            self.assertEqual(setup.verify_apk(apk), apk)

    def test_https_handler_always_connects_fixed_proxy(self):
        handler = setup.ResearchHTTPS()
        request = urllib.request.Request(setup.APK_URL)
        with patch("http.client.HTTPSConnection") as connection:
            handler.do_open = lambda factory, req, **kwargs: factory("github.com", timeout=60, **kwargs)
            handler.https_open(request)
            self.assertEqual(connection.call_args.args, ("127.0.0.1", 17897))
            connection.return_value.set_tunnel.assert_called_once_with("github.com")
        with self.assertRaisesRegex(RuntimeError, "HTTPS"):
            setup.HTTPSOnlyRedirect().redirect_request(request, None, 302, "", {}, "http://example.com/file")

    def test_proxy_failure_never_falls_back(self):
        opener = MagicMock()
        opener.open.side_effect = OSError("proxy unavailable")
        with patch("urllib.request.build_opener", return_value=opener) as builder, self.assertRaises(OSError):
            setup.obtain_apk(self.runtime)
        self.assertEqual(opener.open.call_count, 1)
        self.assertEqual(builder.call_args.args[0].proxies, {})
        self.assertIsInstance(builder.call_args.args[1], setup.ResearchHTTPS)

    def test_download_caps_size_and_preserves_partial(self):
        response = MagicMock()
        response.__enter__.return_value = response
        response.geturl.return_value = setup.APK_URL
        response.read.side_effect = [b"1234", b"5678"]
        opener = MagicMock()
        opener.open.return_value = response
        with patch.object(setup, "APK_BYTES", 6), patch("urllib.request.build_opener", return_value=opener), self.assertRaisesRegex(RuntimeError, "尺寸"):
            setup.obtain_apk(self.runtime)
        partials = list((self.runtime.root / "downloads").glob("*.part"))
        self.assertEqual(len(partials), 1)
        self.assertEqual(partials[0].read_bytes(), b"1234")

    def test_first_download_verifies_actual_partial_bytes_then_promotes_and_reuses_cache(self):
        payload = b"verified official apk fake bytes"
        digest = hashlib.sha256(payload).hexdigest()
        response = MagicMock()
        response.__enter__.return_value = response
        response.geturl.return_value = setup.APK_URL
        response.read.side_effect = [payload[:8], payload[8:], b""]
        opener = MagicMock()
        opener.open.return_value = response
        with patch.object(setup, "APK_BYTES", len(payload)), patch.object(setup, "APK_SHA256", digest), patch("urllib.request.build_opener", return_value=opener):
            apk = setup.obtain_apk(self.runtime)
            self.assertEqual(apk, self.runtime.root / "downloads" / (digest + ".apk"))
            self.assertEqual(apk.read_bytes(), payload)
            self.assertEqual(setup.verify_apk(apk), apk)
            self.assertEqual(setup.obtain_apk(self.runtime), apk)
        self.assertEqual(opener.open.call_count, 1)
        self.assertEqual(list(apk.parent.glob("*.part")), [])

    def test_external_apk_still_rejects_part_and_symlink(self):
        part = self.runtime.root / "external.part"
        part.write_bytes(b"sample")
        link = self.runtime.root / "linked.apk"
        link.symlink_to(part)
        for file in (part, link):
            with self.subTest(file=file), self.assertRaisesRegex(RuntimeError, "普通 APK"):
                setup.verify_apk(file)

    def test_template_contains_only_research_route_and_no_credentials(self):
        self.assertEqual(len(setup.TEMPLATE.encode()), 423)
        for required in ("server: 10.0.2.2", "port: 17897", "MATCH,research-host", "respect-rules: true"):
            self.assertIn(required, setup.TEMPLATE)
        self.assertEqual(setup.TEMPLATE.count("https://1.1.1.1/dns-query#research-host"), 2)
        self.assertEqual(setup.TEMPLATE.count("ipv6: false"), 2)
        for field in ("password:", "token:", "subscription:", "username:", "AGE-SECRET-KEY"):
            self.assertNotIn(field, setup.TEMPLATE)

    def test_prepared_receipt_and_idempotent_reuse(self):
        with patch.object(setup, "ui_process", return_value=UI) as ui, patch.object(setup, "obtain_apk") as download:
            first = setup.prepare(self.runtime)
            second = setup.prepare(self.runtime)
        self.assertEqual(first['templateSha256'], second['templateSha256'])
        self.assertEqual(first['vpn'], second['vpn'])
        self.assertEqual(second['ui'], {'frameworkRunning': True, 'profileReadback': 'not_performed',
                                        'templateSource': 'trusted_setup_receipt'})
        self.assertEqual([call.args[1] for call in ui.call_args_list], [False])
        download.assert_not_called()
        self.assertFalse(any(call[0] == "reboot" for call in self.runtime.calls))
        receipt = json.loads((self.runtime.root / "research-setup.json").read_text())
        self.assertEqual(receipt["networkAcceptance"], "not_performed")
        self.assertNotIn("ip", receipt)

    def test_ui_import_failure_has_no_ready_receipt(self):
        with patch.object(setup, "ui_process", side_effect=RuntimeError("UI import failed")), self.assertRaisesRegex(RuntimeError, "import failed"):
            setup.prepare(self.runtime)
        self.assertFalse((self.runtime.root / "research-setup.json").exists())

    def test_existing_vpn_resumes_through_official_entry_without_reopening_ui(self):
        with patch.object(setup, 'ui_process', return_value=UI):
            setup.prepare(self.runtime)
        self.runtime.vpn_dump = VPN_DUMP.replace('type: 1', 'type: -1')
        original = self.runtime.adb_run
        def adb(*args, **kwargs):
            if args[-1] == setup.PACKAGE + '.action.START_CLASH':
                self.runtime.vpn_dump = VPN_DUMP
            return original(*args, **kwargs)
        self.runtime.adb_run = adb
        with patch.object(setup, 'ui_process') as ui:
            result = setup.prepare(self.runtime)
        ui.assert_not_called()
        self.assertTrue(result['vpn']['lockdown'])
        self.assertEqual(result['ui']['profileReadback'], 'not_performed')

    def test_partial_import_is_retained_for_same_device_but_not_marked_prepared(self):
        self.runtime.vpn_dump = VPN_DUMP.replace('type: 1', 'type: -1')
        with patch.object(setup, 'ui_process', return_value=UI) as ui:
            with self.assertRaisesRegex(RuntimeError, 'VPN 框架'):
                setup.prepare(self.runtime)
            checkpoint = json.loads((self.runtime.root / 'research-import.json').read_text())
            self.assertEqual(checkpoint['status'], 'imported')
            self.assertEqual(checkpoint['networkAcceptance'], 'not_performed')
            self.assertFalse((self.runtime.root / 'research-setup.json').exists())
            self.runtime.vpn_dump = VPN_DUMP
            setup.prepare(self.runtime)
        self.assertEqual([call.args[1] for call in ui.call_args_list], [False])

    def test_vpn_settings_must_read_back_before_reboot(self):
        self.runtime.settings['always_on_vpn_lockdown'] = '0'
        original = self.runtime.adb_run
        def adb(*args, **kwargs):
            result = original(*args, **kwargs)
            if args == ('shell', 'settings', '--user', '0', 'put', 'secure', 'always_on_vpn_lockdown', '1'):
                self.runtime.settings['always_on_vpn_lockdown'] = '0'
            return result
        self.runtime.adb_run = adb
        with patch.object(setup, 'ui_process', return_value=UI), self.assertRaisesRegex(RuntimeError, '回读不符'):
            setup.prepare(self.runtime)
        self.assertNotIn(('reboot',), self.runtime.calls)
        self.assertFalse((self.runtime.root / 'research-setup.json').exists())

    def test_setting_failure_has_no_ready_receipt(self):
        self.runtime.fail = ("shell", "settings", "put", "global", "http_proxy", ":0")
        with self.assertRaisesRegex(RuntimeError, "命令失败"):
            setup.prepare(self.runtime)
        self.assertFalse((self.runtime.root / "research-setup.json").exists())

    def test_framework_failure_has_no_ready_receipt(self):
        original = self.runtime.adb_run
        def bad_framework(*args, **kwargs):
            if args == ("shell", "dumpsys", "vpn_management"):
                return subprocess.CompletedProcess(args, 0, stdout=b"lockdown=false alwaysOn=true type=1 package=other")
            return original(*args, **kwargs)
        self.runtime.adb_run = bad_framework
        with patch.object(setup, "ui_process", return_value=UI), self.assertRaisesRegex(RuntimeError, "VPN 框架"):
            setup.prepare(self.runtime)
        self.assertFalse((self.runtime.root / "research-setup.json").exists())

    def test_ui_process_isolated_environment_and_result(self):
        with patch("subprocess.run", return_value=subprocess.CompletedProcess([], 0, stdout=json.dumps(UI), stderr="")) as run:
            setup.ui_process(self.runtime, True)
        env = run.call_args.kwargs["env"]
        self.assertEqual(env["ADB_SERVER_SOCKET"], "tcp:127.0.0.1:5038")
        self.assertEqual(env["ANDROID_SERIAL"], "emulator-5560")
        self.assertEqual(self.runtime.env, {"TEST_ENV": "isolated"})
        with patch("subprocess.run", return_value=subprocess.CompletedProcess([], 0, stdout="{}", stderr="")), self.assertRaisesRegex(RuntimeError, "未确认"):
            setup.ui_process(self.runtime, True)

    def test_unknown_ui_does_not_report_ready(self):
        device = MagicMock()
        device.shell.return_value = type("Shell", (), {"exit_code": 0, "output": ""})()
        device.return_value.wait.return_value = False
        with self.assertRaisesRegex(RuntimeError, "预期控件"):
            setup.ui_prepare(device, False)

    def test_existing_profile_reused_without_import(self):
        device = MagicMock()
        device.shell.return_value = type("Shell", (), {"exit_code": 0, "output": ""})()
        device.return_value.wait.return_value = True
        device.return_value.exists = True
        device.return_value.count = 1
        self.assertEqual(setup.ui_prepare(device, True), UI)
        self.assertNotIn({"text": "从文件导入"}, [call.kwargs for call in device.call_args_list])

    def test_existing_profile_without_trusted_receipt_is_blocked(self):
        device = MagicMock()
        device.shell.return_value = type("Shell", (), {"exit_code": 0, "output": ""})()
        device.return_value.wait.return_value = True
        device.return_value.exists = True
        device.return_value.count = 1
        with self.assertRaisesRegex(RuntimeError, "缺少可信准备回执"):
            setup.ui_prepare(device, False)

    def test_nonzero_current_user_rejected_before_mutation(self):
        self.runtime.current_user = "10"
        for operation in (setup.prepare, setup.vpn_state):
            with self.subTest(operation=operation.__name__), self.assertRaisesRegex(RuntimeError, "只支持.*用户 0"):
                operation(self.runtime)
        self.assertEqual(self.runtime.calls, [("shell", "am", "get-current-user")] * 2)

    def test_installed_apk_hash_checked_each_preparation(self):
        with patch.object(setup, "ui_process", return_value=UI):
            setup.prepare(self.runtime)
            self.runtime.installed_hash = "0" * 64
            with self.assertRaisesRegex(RuntimeError, "已安装 APK SHA-256"):
                setup.prepare(self.runtime)
        self.assertEqual(self.runtime.calls.count(("shell", "sha256sum", INSTALLED_APK)), 2)

    def test_installed_apk_only_accepts_unique_data_app_code_path(self):
        for paths in ("package:" + INSTALLED_APK + "\npackage:/data/app/split.apk",
                      "package:/data/app/../userdata/base.apk", "package:/sdcard/base.apk",
                      "package:/data/app/./sample/base.apk"):
            with self.subTest(paths=paths), self.assertRaisesRegex(RuntimeError, "APK 路径"):
                self.runtime.apk_paths = paths
                setup.verify_installed_apk(self.runtime)
        self.assertFalse(any(call[:2] == ("shell", "sha256sum") for call in self.runtime.calls))

    def test_vpn_state_reads_only_user_zero_block(self):
        valid_other_user = VPN_DUMP.replace("  0:", "  10:")
        bad_zero = VPN_DUMP.replace(setup.PACKAGE, "other.package").replace("type: 1", "type: 0")
        self.runtime.vpn_dump = bad_zero + valid_other_user.removeprefix("VPNs:\n")
        with self.assertRaisesRegex(RuntimeError, "VPN 框架"):
            setup.vpn_state(self.runtime)
        # 其他用户排在前面时仍只依据用户 0，不借用其它用户的最新事件。
        self.runtime.vpn_dump = valid_other_user.replace("lockdown=true", "lockdown=false") + VPN_DUMP.removeprefix("VPNs:\n")
        self.assertTrue(setup.vpn_state(self.runtime)["lockdown"])

    def test_vpn_state_requires_full_uid_coverage_and_nonbypassable(self):
        for dump in (VPN_DUMP.replace("bypassable=false", "bypassable=true"),
                     VPN_DUMP.replace("0-99999", "1-99999"),
                     VPN_DUMP.replace("0-99999", "0-40000,40002-99999"),
                     VPN_DUMP.replace("Uids: <{0-99999}>", "")):
            with self.subTest(dump=dump), self.assertRaisesRegex(RuntimeError, "VPN 框架"):
                self.runtime.vpn_dump = dump
                setup.vpn_state(self.runtime)
        self.runtime.vpn_dump = VPN_DUMP.replace("0-99999", "0-40000,40001-99999")
        self.assertTrue(setup.vpn_state(self.runtime)["lockdown"])

    def test_vpn_state_uses_most_recent_event_within_user_zero(self):
        self.runtime.vpn_dump = VPN_DUMP.replace("      Mode changed:", "      Mode changed: lockdown=false alwaysOn=false\n      Mode changed:")
        with self.assertRaisesRegex(RuntimeError, "VPN 框架"):
            setup.vpn_state(self.runtime)
        self.runtime.vpn_dump = VPN_DUMP + "      Mode changed: lockdown=false alwaysOn=false\n"
        self.assertTrue(setup.vpn_state(self.runtime)["lockdown"])

    def test_nonempty_lockdown_whitelist_is_not_verified(self):
        self.runtime.settings["always_on_vpn_lockdown_whitelist"] = "other.package"
        with self.assertRaisesRegex(RuntimeError, "VPN 框架"):
            setup.vpn_state(self.runtime)

    def test_prepare_removes_whitelist_for_user_zero_and_reboots_once(self):
        self.runtime.settings["always_on_vpn_lockdown_whitelist"] = "other.package"
        with patch.object(setup, "ui_process", return_value=UI) as ui:
            setup.prepare(self.runtime)
            setup.prepare(self.runtime)
        self.assertEqual(self.runtime.settings["always_on_vpn_lockdown_whitelist"], "null")
        self.assertIn(("shell", "settings", "--user", "0", "delete", "secure", "always_on_vpn_lockdown_whitelist"), self.runtime.calls)
        self.assertEqual(self.runtime.calls.count(("reboot",)), 1)
        self.assertEqual([call.args[1] for call in ui.call_args_list], [False])
        secure_commands = [call for call in self.runtime.calls if call[:2] == ("shell", "settings") and "secure" in call]
        self.assertTrue(secure_commands)
        self.assertTrue(all(call[2:4] == ("--user", "0") for call in secure_commands))

    def test_whitelist_delete_failure_cannot_write_prepared_receipt(self):
        self.runtime.settings["always_on_vpn_lockdown_whitelist"] = "other.package"
        self.runtime.fail = ("shell", "settings", "--user", "0", "delete", "secure", "always_on_vpn_lockdown_whitelist")
        with patch.object(setup, "ui_process", return_value=UI), self.assertRaisesRegex(RuntimeError, "命令失败"):
            setup.prepare(self.runtime)
        self.assertFalse((self.runtime.root / "research-setup.json").exists())

    def test_duplicate_profile_refused(self):
        device = MagicMock()
        device.shell.return_value = type("Shell", (), {"exit_code": 0, "output": ""})()
        device.return_value.wait.return_value = True
        device.return_value.count = 2
        with self.assertRaisesRegex(RuntimeError, "多个同名"):
            setup.ui_prepare(device, True)

    def test_import_file_name_and_dynamic_size(self):
        device = MagicMock()
        device.dump_hierarchy.return_value = '<hierarchy><node resource-id="' + setup.PACKAGE + ':id/add_view"/></hierarchy>'
        device.shell.return_value = type("Shell", (), {"exit_code": 0, "output": ""})()
        item = device.return_value
        item.wait.return_value = True
        item.count = 1
        # 首次查询尚无 profile，保存后 wait 返回唯一新配置。
        item.exists = False
        with patch.object(setup, "TEMPLATE", "changed-template"), patch.object(setup, 'confirm_vpn_request'):
            self.assertEqual(setup.ui_prepare(device, False), UI)
        selectors = [call.kwargs for call in device.call_args_list]
        self.assertIn({"text": "配置文件.yaml"}, selectors)
        self.assertIn({"textMatches": r"16\s*Bytes"}, selectors)
        self.assertNotIn({"text": "空配置文件.yaml"}, selectors)

    def test_save_failure_reports_actual_snackbar(self):
        device = MagicMock()
        device.dump_hierarchy.return_value = '<hierarchy><node resource-id="app:id/snackbar_text" text="Unsupported url fixture"/></hierarchy>'
        with self.assertRaisesRegex(RuntimeError, 'Unsupported url fixture'):
            setup.wait_saved_profile_list(device)

    def test_saved_profile_returning_to_main_reopens_list_once(self):
        device = MagicMock()
        device.dump_hierarchy.side_effect = [
            '<hierarchy><node text="配置"/><node text="已停止"/></hierarchy>',
            '<hierarchy><node resource-id="' + setup.PACKAGE + ':id/add_view"/></hierarchy>',
        ]
        with patch.object(setup, 'tap') as tap, patch.object(setup.time, 'sleep'):
            setup.wait_saved_profile_list(device)
        tap.assert_called_once_with(device, text='配置')

    def test_vpn_confirmation_waits_for_own_system_dialog(self):
        device = MagicMock()
        device.app_current.side_effect = [
            {'package': setup.PACKAGE, 'activity': 'MainActivity'},
            {'package': 'com.android.vpndialogs', 'activity': '.ConfirmDialog'},
        ]
        device.return_value.exists = False
        with patch.object(setup, 'tap') as tap, patch.object(setup, 'wait') as wait:
            setup.confirm_vpn_request(device)
        wait.assert_called_once_with(device, resourceId='com.android.vpndialogs:id/warning', textContains='Clash Meta for Android')
        tap.assert_called_once_with(device, resourceId='android:id/button1', textMatches=r'确定|确认|允许|OK')

    def test_redirect_allowlist(self):
        request = urllib.request.Request(setup.APK_URL)
        handler = setup.HTTPSOnlyRedirect()
        for url in ("https://github.com/asset", "https://release-assets.githubusercontent.com/asset",
                    "https://objects.githubusercontent.com:443/asset"):
            with self.subTest(url=url):
                self.assertEqual(handler.redirect_request(request, None, 302, "", {}, url).full_url, url)
        for url in ("https://example.com/asset", "https://github.com:444/asset",
                    "https://" + "invalid-example-user@" + "github.com/asset",
                    "https://" + "example-user:invalid-example@" + "github.com/asset",
                    "http://github.com/asset", "https://github.com.evil.test/asset",
                    "https://github.com:invalid/asset"):
            with self.subTest(url=url), self.assertRaisesRegex(RuntimeError, "官方资产"):
                handler.redirect_request(request, None, 302, "", {}, url)

    def test_replacement_device_does_not_reuse_previous_receipt(self):
        with patch.object(setup, "ui_process", return_value=UI) as ui:
            setup.prepare(self.runtime)
            self.runtime.settings["android_id"] = "abcdef0123456789"
            setup.prepare(self.runtime)
        self.assertEqual([call.args[1] for call in ui.call_args_list], [False, False])

    def test_real_framework_field_format_and_latest_lockdown(self):
        original = self.runtime.adb_run
        dump = VPN_DUMP
        def framework(*args, **kwargs):
            if args == ("shell", "dumpsys", "vpn_management"):
                return subprocess.CompletedProcess(args, 0, stdout=dump.encode())
            return original(*args, **kwargs)
        self.runtime.adb_run = framework
        self.assertTrue(setup.vpn_state(self.runtime)["lockdown"])
        dump = dump.replace("Mode changed: lockdown=true alwaysOn=true", "Mode changed: lockdown=false alwaysOn=false")
        with self.assertRaisesRegex(RuntimeError, "VPN 框架"):
            setup.vpn_state(self.runtime)

    def test_first_lockdown_reboots_once_then_reuses_healthy_framework_without_ui(self):
        self.runtime.settings["always_on_vpn_lockdown"] = "0"
        original = self.runtime.adb_run
        rebooted = False
        def reboot(*args, **kwargs):
            nonlocal rebooted
            if args == ("reboot",):
                rebooted = True
            if args == ("shell", "cat", "/proc/sys/kernel/random/boot_id"):
                return subprocess.CompletedProcess(args, 0, stdout=b"new-boot" if rebooted else b"old-boot")
            return original(*args, **kwargs)
        self.runtime.adb_run = reboot
        with patch.object(setup, "ui_process", return_value=UI) as ui:
            setup.prepare(self.runtime)
            setup.prepare(self.runtime)
        self.assertEqual(self.runtime.calls.count(("reboot",)), 1)
        self.assertEqual([call.args[1] for call in ui.call_args_list], [False])


if __name__ == "__main__":
    unittest.main()
