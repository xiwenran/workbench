import importlib.util
import json
import os
import socket
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import Mock, patch

spec = importlib.util.spec_from_file_location("android_runtime", Path(__file__).with_name("runtime.py"))
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)


class RuntimeBoundaryTests(unittest.TestCase):
    def test_launcher_waits_for_exec_without_accepting_wrapper_as_device(self):
        child = Mock(pid=123)
        child.poll.return_value = None
        with patch.object(module.subprocess, 'run', side_effect=[
            subprocess.CompletedProcess([], 0, stdout='/usr/bin/sandbox-exec\n'),
            subprocess.CompletedProcess([], 0, stdout=str(self.root / 'sdk/emulator/qemu')),
        ]), patch.object(module.time, 'sleep') as sleep:
            self.runtime.wait_launcher(child)
            sleep.assert_called_once_with(.05)
        with patch.object(module.subprocess, 'run', return_value=subprocess.CompletedProcess(
            [], 0, stdout='/usr/bin/sandbox-exec')), patch.object(module.time, 'monotonic', side_effect=[0, 6]):
            with self.assertRaisesRegex(RuntimeError, '未完成交接'):
                self.runtime.wait_launcher(child)

    @unittest.skipIf(os.name == 'nt', 'Windows retains its existing exclusive bind check')
    def test_port_probe_rejects_active_listener_but_accepts_closed_connection(self):
        with socket.socket() as listener, socket.socket() as client:
            listener.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            listener.bind(('127.0.0.1', 0))
            port = listener.getsockname()[1]
            listener.listen(1)
            with self.assertRaises(OSError):
                module.check_port_available(socket.AF_INET, '127.0.0.1', port)
            client.settimeout(2)
            client.connect(('127.0.0.1', port))
            connection, _ = listener.accept()
            with connection:
                connection.shutdown(socket.SHUT_WR)
                self.assertEqual(client.recv(1), b'')
        module.check_port_available(socket.AF_INET, '127.0.0.1', port)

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

    def test_both_platforms_start_with_chinese_region_and_timezone_without_wipe_or_host_changes(self):
        host_env = dict(os.environ)
        config_before = (self.root / "device.json").read_bytes()
        runtime_env_before = (self.root / "runtime-env.json").read_bytes()
        for platform, port in [("xhs", 5560), ("douyin", 5562)]:
            with self.subTest(platform=platform):
                self.runtime.device.update(name=f"workbench-{platform}-35", emulatorPort=port,
                                           serial=f"emulator-{port}", showWindow=True)
                with patch.object(self.runtime, "owned_process", return_value=None), patch.object(
                    module.socket, "socket"
                ), patch.object(module.subprocess, "run") as run, patch.object(module.subprocess, "Popen") as spawn:
                    spawn.return_value.pid = 123
                    result = self.runtime.start()
                command = spawn.call_args.args[0]
                self.assertEqual(command, [str(self.runtime.sdk / "emulator" / ("emulator.exe" if self.runtime.windows else "emulator")),
                    "-avd", f"workbench-{platform}-35", "-port", str(port), "-no-snapshot", "-no-boot-anim", "-no-audio",
                    "-change-language", "zh", "-change-country", "CN", "-timezone", "Asia/Shanghai"])
                self.assertNotIn("-wipe-data", command)
                self.assertTrue(spawn.call_args.kwargs["start_new_session"])
                self.assertEqual(result["state"], "starting")
                run.assert_called_once_with(self.runtime.adb[:3] + ["start-server"], check=True,
                                            env=self.runtime.env, capture_output=True)
                record = json.loads((self.root / "emulator-process.json").read_text())
                self.assertEqual(record["serial"], f"emulator-{port}")
                self.assertEqual(record["requestedRegionalDefaults"], {"language": "zh", "country": "CN", "timezone": "Asia/Shanghai"})
        self.assertTrue(dict(os.environ) == host_env, "启动研究设备不得改宿主环境")
        self.assertEqual((self.root / "device.json").read_bytes(), config_before)
        self.assertEqual((self.root / "runtime-env.json").read_bytes(), runtime_env_before)

    def test_device_image_options_are_passed_only_from_current_runtime(self):
        profile = self.root / "sim-cn.xml"
        profile.write_text("<IccProfile/>")
        self.runtime.device["iccProfile"] = profile.name
        with patch.object(self.runtime, "owned_process", return_value=None), patch.object(module.socket, "socket"), patch.object(module.subprocess, "run"), patch.object(module.subprocess, "Popen") as spawn:
            spawn.return_value.pid = 123
            self.runtime.start()
        command = spawn.call_args.args[0]
        self.assertEqual(command[command.index("-icc-profile") + 1], str(profile))
        self.runtime.device.pop("iccProfile")
        self.runtime.device["ramdisk"] = profile.name
        with patch.object(self.runtime, "owned_process", return_value=None), patch.object(module.socket, "socket"), patch.object(module.subprocess, "run"), patch.object(module.subprocess, "Popen") as spawn:
            spawn.return_value.pid = 123
            self.runtime.start()
        command = spawn.call_args.args[0]
        self.assertEqual(command[command.index("-ramdisk") + 1], str(profile))
        escape = self.root / "escape.xml"
        escape.symlink_to(self.root.parent / "outside.xml")
        for key in ["iccProfile", "ramdisk"]:
            self.runtime.device.clear()
            self.runtime.device.update(self.device)
            for invalid in ["../outside.xml", str(profile), "missing.xml", "escape.xml", 1, ""]:
                self.runtime.device[key] = invalid
                with self.subTest(key=key, invalid=invalid), patch.object(self.runtime, "owned_process", return_value=None), patch.object(module.subprocess, "Popen") as spawn:
                    with self.assertRaises(RuntimeError):
                        self.runtime.start()
                    spawn.assert_not_called()

    def test_existing_owned_process_start_does_not_restart_or_change_its_locale(self):
        expected = {"state": "ready", "serial": self.device["serial"]}
        with patch.object(self.runtime, "owned_process", return_value=123) as owned, patch.object(
            self.runtime, "status", return_value=expected
        ) as status, patch.object(module.subprocess, "run") as run, patch.object(module.subprocess, "Popen") as spawn:
            self.assertEqual(self.runtime.start(), expected)
        owned.assert_called_once_with()
        status.assert_called_once_with()
        spawn.assert_not_called()
        run.assert_called_once_with(self.runtime.adb[:3] + ["start-server"], check=True,
                                   env=self.runtime.env, capture_output=True)
        self.assertFalse((self.root / "emulator-process.json").exists())

    def test_start_does_not_reuse_a_device_still_powering_off(self):
        (self.root / 'emulator-process.json').write_text(json.dumps({'pid': 123, 'state': 'stopping'}))
        with patch.object(self.runtime, 'owned_process', return_value=123), patch.object(module.time, 'sleep'), patch.object(module.subprocess, 'Popen') as spawn:
            with self.assertRaisesRegex(RuntimeError, '仍在正常关机'):
                self.runtime.start()
            spawn.assert_not_called()
        with patch.object(self.runtime, 'owned_process', side_effect=[123, 123, None]), patch.object(module.time, 'sleep') as sleep, patch.object(module, 'check_port_available', side_effect=RuntimeError('reached fresh start')):
            with self.assertRaisesRegex(RuntimeError, 'reached fresh start'):
                self.runtime.start()
            self.assertEqual(sleep.call_count, 2)

    def test_external_device_image_is_mounted_before_region_reads_avd_config(self):
        self.runtime.device['researchNetwork'] = True
        image = self.root / 'device.sparsebundle'
        image.mkdir()
        mount = self.root / 'device-data'
        self.runtime.device['avdPath'] = str(mount / 'avd/owned-avd.avd')
        (self.root / 'native-storage.json').write_text(json.dumps({'diskImage': str(image), 'mountPoint': str(mount)}))
        mounted = False
        def run(command, **kwargs):
            nonlocal mounted
            if command[:2] == ['hdiutil', 'attach']:
                mounted = True
            return subprocess.CompletedProcess(command, 0)
        def region():
            self.assertTrue(mounted, '地区准备读取 AVD 前必须挂载原设备映像')
            raise RuntimeError('region reached after mount')
        with patch.object(self.runtime, 'owned_process', return_value=None), patch.object(self.runtime, 'network_preflight'), patch.object(
            self.runtime, 'prepare_region', side_effect=region), patch.object(module.os.path, 'ismount', return_value=False), patch.object(
            module.subprocess, 'run', side_effect=run), self.assertRaisesRegex(RuntimeError, 'region reached after mount'):
            self.runtime.start()

    def test_local_device_does_not_require_previous_external_image(self):
        self.runtime.device['researchNetwork'] = True
        self.runtime.device['avdPath'] = str(self.root / 'local-device-data/avd/owned-avd.avd')
        (self.root / 'native-storage.json').write_text(json.dumps({
            'diskImage': str(self.root / 'disconnected.sparsebundle'),
            'mountPoint': str(self.root / 'device-data'),
        }))
        with patch.object(self.runtime, 'owned_process', return_value=None), patch.object(
            self.runtime, 'network_preflight'), patch.object(self.runtime, 'prepare_region',
            side_effect=RuntimeError('local region reached')), patch.object(module.subprocess, 'run') as run:
            with self.assertRaisesRegex(RuntimeError, 'local region reached'):
                self.runtime.start()
            run.assert_not_called()

    def test_research_start_wraps_only_emulator_and_keeps_proxy_credentials_out_of_guest(self):
        self.runtime.device["researchNetwork"] = True
        self.runtime.env["http_proxy"] = "http://fixture.invalid:7897"
        with patch.object(module.sys, "platform", "darwin"), patch.object(self.runtime, "network_preflight", return_value={}), patch.object(self.runtime, "owned_process", return_value=None), patch.object(
            module.socket, "socket"
        ), patch.object(module.subprocess, "run"), patch.object(module.subprocess, "Popen") as spawn:
            spawn.return_value.pid = 123
            self.runtime.start()
        command = spawn.call_args.args[0]
        self.assertEqual(command[:3], ["/usr/bin/sandbox-exec", "-p", self.runtime.network_policy()])
        self.assertIn("localhost:25560", command[2])
        self.assertEqual(command[command.index("-modem-simulator-port")+1], "25560")
        self.assertIn('-WiFiPacketStream', command)
        self.assertNotIn("http_proxy", spawn.call_args.kwargs["env"])
        self.assertEqual(self.runtime.env["http_proxy"], "http://fixture.invalid:7897")
        record = json.loads((self.root / "emulator-process.json").read_text())
        self.assertEqual(record["isolationMode"], "research-proxy-only")

    def test_research_mode_refuses_unsupported_host_before_spawn(self):
        self.runtime.device["researchNetwork"] = True
        with patch.object(module.sys, "platform", "win32"), patch.object(self.runtime, "owned_process", return_value=None), patch.object(module.subprocess, "Popen") as spawn:
            with self.assertRaisesRegex(RuntimeError, "macOS"):
                self.runtime.start()
            spawn.assert_not_called()

    def test_research_preflight_failure_prevents_new_device_launch(self):
        self.runtime.device["researchNetwork"] = True
        with patch.object(module.sys,"platform","darwin"),patch.object(self.runtime,"owned_process",return_value=None),patch.object(self.runtime,"network_preflight",side_effect=RuntimeError("研究出口与日常相同")),patch.object(module.subprocess,"Popen") as spawn:
            with self.assertRaisesRegex(RuntimeError,"出口"):
                self.runtime.start()
            spawn.assert_not_called()

    def test_research_modem_port_is_bounded_and_device_specific(self):
        self.assertEqual(self.runtime.modem_port(),25560)
        for port in (True,1,45536,"5560"):
            self.runtime.device["emulatorPort"]=port
            with self.assertRaisesRegex(RuntimeError,"端口"):
                self.runtime.modem_port()

    def test_new_research_device_gets_cn_sim_without_changing_sdk_or_reusing_identity(self):
        import xml.etree.ElementTree as ET
        image=self.runtime.sdk/'system-images/android-35/google_apis/arm64-v8a'
        source=image/'data/misc/modem_simulator';source.mkdir(parents=True)
        original='<IccProfile><EF name="EF_IMSI"><CIMI>310260000000000</CIMI></EF><EF name="EF_AD"><SIMIO cmd="B0">144,0,00000003</SIMIO></EF></IccProfile>'
        for name in ('iccprofile_for_sim0.xml','iccprofile_for_sim_tel_alaska.xml','iccprofile_for_carrierapitests.xml'):(source/name).write_text(original)
        original_table='<resources><string-array name="numeric_to_operator"><item numeric="310260">T-Mobile=TMOBILE</item></string-array></resources>'
        operators=source/'etc/modem_simulator/files/numeric_operator.xml';operators.parent.mkdir(parents=True);operators.write_text(original_table)
        (image/'ramdisk.img').write_bytes(b'official fixture image')
        avd=self.root/'test.avd';avd.mkdir();(avd/'config.ini').write_text('image.sysdir.1 = '+str(image)+'\n')
        self.runtime.device.update(personalAccounts=False,avdPath=str(avd))
        self.runtime.prepare_region()
        profile=ET.parse(self.root/self.runtime.device['iccProfile'])
        identity=profile.find('.//CIMI').text
        self.assertRegex(identity,r'^46000\d{10}$')
        self.assertEqual(profile.find('.//SIMIO').text,'144,0,00000002')
        self.assertEqual((source/'iccprofile_for_sim0.xml').read_text(),original)
        self.assertEqual(operators.read_text(),original_table)
        table=ET.parse(self.root/'research-radio/data/misc/modem_simulator/etc/modem_simulator/files/numeric_operator.xml')
        self.assertEqual(table.find("string-array[@name='numeric_to_operator']/item[@numeric='46000']").text,'China Mobile=CMCC')
        self.assertIsNone(table.find("item[@numeric='46000']"))
        self.runtime.prepare_region()
        self.assertEqual(ET.parse(self.root/self.runtime.device['iccProfile']).find('.//CIMI').text,identity)

    def test_registered_system_images_symlink_is_supported(self):
        image = self.root / 'public-images/android-35/google_apis/arm64-v8a'
        source = image / 'data/misc/modem_simulator'
        source.mkdir(parents=True)
        original = '<IccProfile><EF name="EF_IMSI"><CIMI>310260000000000</CIMI></EF><EF name="EF_AD"><SIMIO cmd="B0">144,0,00000003</SIMIO></EF></IccProfile>'
        for name in ('iccprofile_for_sim0.xml', 'iccprofile_for_sim_tel_alaska.xml', 'iccprofile_for_carrierapitests.xml'):
            (source / name).write_text(original)
        operators = source / 'etc/modem_simulator/files/numeric_operator.xml'
        operators.parent.mkdir(parents=True)
        operators.write_text('<resources><string-array name="numeric_to_operator"/></resources>')
        (image / 'ramdisk.img').write_bytes(b'public image')
        self.runtime.sdk.mkdir()
        (self.runtime.sdk / 'system-images').symlink_to(self.root / 'public-images', target_is_directory=True)
        avd = self.root / 'test.avd'
        avd.mkdir()
        (avd / 'config.ini').write_text('image.sysdir.1=system-images/android-35/google_apis/arm64-v8a/\n')
        self.runtime.device.update(personalAccounts=False, avdPath=str(avd))
        self.runtime.prepare_region()
        self.assertEqual((self.root / 'research-radio/ramdisk.img').read_bytes(), b'public image')
        self.assertEqual((source / 'iccprofile_for_sim0.xml').read_text(), original)

    def test_launch_holds_lock_through_preparation_and_verification(self):
        import sys
        from unittest.mock import Mock
        other = module.Runtime(self.root)
        def phase(*_args):
            with self.assertRaisesRegex(RuntimeError, '另一个任务'):
                with other.device_lease():
                    pass
        setup = Mock(); setup.prepare.side_effect = phase
        network = Mock(); network.verify_device.side_effect = lambda _: (phase() or {'state': 'ready', 'networkState': 'verified'})
        with patch.dict(sys.modules, {'research_setup': setup, 'research_network': network}), patch.object(
            self.runtime, 'research_network', return_value=True), patch.object(self.runtime, '_start', side_effect=phase), patch.object(
            self.runtime, 'status', return_value={'state': 'ready'}), patch.object(self.runtime, 'configure_research_region', return_value=None), patch.object(self.runtime, 'finish_research_region'), patch.object(
            self.runtime, 'adb_run', return_value=subprocess.CompletedProcess([], 0, stdout=b'1')):
            self.assertEqual(self.runtime.launch()['networkState'], 'verified')
        setup.prepare.assert_called_once_with(self.runtime)

    def test_launch_failure_preserves_existing_device_but_cleans_created_child(self):
        import sys
        from unittest.mock import Mock
        setup = Mock(); setup.prepare.side_effect = RuntimeError('fixture setup failed')
        network = Mock()
        for created in (False, True):
            child = Mock(pid=123)
            def start():
                if created:
                    self.runtime._created_child = child
            (self.root / 'research-network-verification.json').write_text('{"passed":true}')
            with self.subTest(created=created), patch.dict(sys.modules, {'research_setup': setup, 'research_network': network}), patch.object(
                self.runtime, 'research_network', return_value=True), patch.object(self.runtime, '_start', side_effect=start), patch.object(
                self.runtime, 'status', return_value={'state': 'ready'}), patch.object(self.runtime, 'stop_created_process') as cleanup:
                with patch.object(self.runtime, 'configure_research_region', return_value=None), patch.object(self.runtime, 'finish_research_region'), patch.object(self.runtime, 'adb_run', return_value=subprocess.CompletedProcess([], 0, stdout=b'1')):
                    with self.assertRaisesRegex(RuntimeError, 'setup failed'):
                        self.runtime.launch()
                if created:
                    cleanup.assert_called_once_with(child)
                else:
                    cleanup.assert_not_called()
            self.assertFalse(json.loads((self.root / 'research-network-verification.json').read_text())['passed'])

    def test_launch_waits_for_new_boot_identity_before_finishing_region(self):
        import sys
        from unittest.mock import Mock
        setup, network = Mock(), Mock()
        network.verify_device.return_value = {'state': 'ready', 'networkState': 'verified'}
        ids = iter((b'old-boot', b'new-boot'))
        def adb(*args):
            return subprocess.CompletedProcess([], 0, stdout=next(ids) if args[-1] == '/proc/sys/kernel/random/boot_id' else b'1')
        with patch.dict(sys.modules, {'research_setup': setup, 'research_network': network}), patch.object(
            self.runtime, 'research_network', return_value=True), patch.object(self.runtime, '_start'), patch.object(
            self.runtime, 'status', side_effect=[{'state':'starting'},{'state':'ready'},{'state':'ready'}]) as status, patch.object(
            self.runtime, 'configure_research_region', return_value=b'old-boot'), patch.object(self.runtime, 'adb_run', side_effect=adb), patch.object(
            self.runtime, 'finish_research_region') as finish, patch.object(module.time, 'sleep'):
            self.runtime.launch()
        self.assertEqual(status.call_count, 3)
        finish.assert_called_once()

    def test_launch_sigterm_cleans_only_this_launch_and_restores_handler(self):
        import sys
        from unittest.mock import Mock
        setup = Mock()
        child = Mock(pid=123)
        previous = module.signal.getsignal(module.signal.SIGTERM)
        def start():
            self.runtime._created_child = child
            module.signal.getsignal(module.signal.SIGTERM)(module.signal.SIGTERM, None)
        with patch.dict(sys.modules, {'research_setup': setup, 'research_network': Mock()}), patch.object(
            self.runtime, 'research_network', return_value=True), patch.object(self.runtime, '_start', side_effect=start), patch.object(
            self.runtime, 'stop_created_process') as cleanup:
            with self.assertRaisesRegex(InterruptedError, '已取消'):
                self.runtime.launch()
            cleanup.assert_called_once_with(child)
        self.assertEqual(module.signal.getsignal(module.signal.SIGTERM), previous)

    def test_launch_rejects_unsafe_status_before_any_guest_configuration(self):
        import sys
        from unittest.mock import Mock
        for state in ('isolation_unavailable', 'adb_unavailable', 'stopped'):
            child = Mock(pid=123)
            def start():
                self.runtime._created_child = child
            with self.subTest(state=state), patch.dict(sys.modules, {'research_setup': Mock(), 'research_network': Mock()}), patch.object(
                self.runtime, 'research_network', return_value=True), patch.object(self.runtime, '_start', side_effect=start), patch.object(
                self.runtime, 'status', return_value={'state': state}), patch.object(self.runtime, 'adb_run') as adb, patch.object(
                self.runtime, 'configure_research_region') as configure, patch.object(self.runtime, 'stop_created_process') as cleanup:
                with self.assertRaisesRegex(RuntimeError, state):
                    self.runtime.launch()
                adb.assert_not_called()
                configure.assert_not_called()
                cleanup.assert_called_once_with(child)

    def test_start_preflight_failure_does_not_stop_existing_device(self):
        self.runtime.device['researchNetwork'] = True
        with patch.object(module.sys, 'platform', 'darwin'), patch.object(self.runtime, 'owned_process', return_value=123), patch.object(
            self.runtime, 'isolation_active', return_value=True), patch.object(self.runtime, 'network_preflight', side_effect=RuntimeError('fixture failed')), patch.object(
            self.runtime, '_stop') as stop:
            with self.assertRaisesRegex(RuntimeError, 'fixture failed'):
                self.runtime.start()
            stop.assert_not_called()

    def test_research_locale_is_applied_by_host_management_and_verified(self):
        outputs = [subprocess.CompletedProcess([], 0, stdout=b'') for _ in range(5)]
        outputs += [subprocess.CompletedProcess([], 0, stdout=b'0'), subprocess.CompletedProcess([], 0, stdout=b'false')]
        with patch.object(self.runtime, 'adb_run', side_effect=outputs) as adb:
            self.runtime.configure_research_region()
            self.runtime.finish_research_region()
        self.assertIn(unittest.mock.call('shell', 'su', '0', 'setprop', 'persist.sys.locale', 'zh-CN'), adb.call_args_list)
        self.assertIn(unittest.mock.call('shell', 'cmd', 'location', 'set-location-enabled', 'false', '--user', '0'), adb.call_args_list)
        with patch.object(self.runtime, 'adb_run', return_value=subprocess.CompletedProcess([], 1, stdout=b'')):
            with self.assertRaisesRegex(RuntimeError, '地区设置未成功'):
                self.runtime.configure_research_region()

    def test_research_region_readback_waits_for_framework_restart_to_finish(self):
        def response(*args):
            return subprocess.CompletedProcess([], 0, stdout=b'old-boot' if args[-1] == '/proc/sys/kernel/random/boot_id' else b'')
        with patch.object(self.runtime, 'adb_run', side_effect=response) as adb, patch.object(
            self.runtime, 'verify_research_region') as verify:
            self.assertEqual(self.runtime.configure_research_region(restart_device=True), b'old-boot')
        verify.assert_not_called()
        self.assertEqual(adb.call_args_list[-1], unittest.mock.call('reboot'))

    def test_research_record_cannot_be_reused_as_evidence_without_actual_process_check(self):
        (self.root / "emulator-process.json").write_text(json.dumps({"pid":123,"isolationMode":"research-proxy-only"}))
        with patch.object(self.runtime, "owned_process", return_value=123), patch.object(self.runtime, "isolation_active", return_value=False), patch.object(module.subprocess, "Popen") as spawn:
            with self.assertRaisesRegex(RuntimeError, "隔离"):
                self.runtime.start()
            spawn.assert_not_called()

    def test_unsafe_research_status_still_allows_owned_process_to_stop(self):
        self.runtime.device["researchNetwork"] = True
        with patch.object(self.runtime, "owned_process", side_effect=[123,123,None]), patch.object(self.runtime, "isolation_active", return_value=False), patch.object(module.os, "kill") as kill:
            self.assertEqual(self.runtime.stop(), {"state":"stopped"})
            kill.assert_called_once_with(123, module.signal.SIGTERM)

    def test_research_adb_registration_uses_only_owned_console_port(self):
        with patch.object(module.socket, "create_connection") as connection:
            self.runtime.register_emulator()
        connection.assert_called_once_with(("127.0.0.1",5038), timeout=2)
        connection.return_value.__enter__.return_value.sendall.assert_called_once_with(b"0012host:emulator:5561")

    def test_start_record_write_failure_cleans_the_new_process_even_without_record(self):
        with patch.object(self.runtime, "owned_process", return_value=None), patch.object(module.socket, "socket"), patch.object(module.subprocess, "run"), patch.object(module.subprocess, "Popen") as spawn, patch.object(
            Path, "write_text", side_effect=OSError("fixture disk full")
        ), patch.object(self.runtime, "stop_created_process") as cleanup:
            spawn.return_value.pid = 123
            with self.assertRaisesRegex(OSError, "disk full"):
                self.runtime.start()
            cleanup.assert_called_once_with(spawn.return_value)

    def test_created_process_cleanup_checks_group_ownership_and_waits_for_empty_group(self):
        from unittest.mock import Mock
        child = Mock(pid=123)
        group = f"123 123 S {self.runtime.sdk / 'emulator/qemu'}\n"
        with patch.object(module.subprocess, "run", side_effect=[subprocess.CompletedProcess([],0,stdout=group),subprocess.CompletedProcess([],0,stdout="")]), patch.object(module.os, "killpg") as kill:
            self.runtime.stop_created_process(child)
            kill.assert_called_once_with(123,module.signal.SIGTERM)
        with patch.object(module.subprocess, "run", return_value=subprocess.CompletedProcess([],0,stdout="123 123 S /usr/bin/unrelated\n")), patch.object(module.os, "killpg") as kill:
            with self.assertRaisesRegex(RuntimeError,"未知程序"):
                self.runtime.stop_created_process(child)
            kill.assert_not_called()

    def test_cleanup_with_unknown_helper_only_signals_verified_popen_primary(self):
        from unittest.mock import Mock
        child = Mock(pid=123)
        child.poll.return_value = None
        group = f'123 123 S {self.runtime.sdk / "emulator/qemu"}\n124 123 S /bin/sh\n'
        responses = [subprocess.CompletedProcess([], 0, stdout=group),
                     subprocess.CompletedProcess([], 0, stdout=str(self.runtime.sdk / 'emulator/qemu')),
                     subprocess.CompletedProcess([], 0, stdout='')]
        with patch.object(module.subprocess, 'run', side_effect=responses), patch.object(module.os, 'killpg') as killpg, patch.object(module.os, 'kill') as kill:
            self.runtime.stop_created_process(child)
            killpg.assert_not_called()
            kill.assert_called_once_with(123, module.signal.SIGTERM)

    def test_requested_region_waits_for_active_framework_locale_and_timezone(self):
        (self.root / "emulator-process.json").write_text(json.dumps({"pid": 123, "requestedRegionalDefaults": {"language": "zh", "country": "CN", "timezone": "Asia/Shanghai"}}))
        for config, zone, expected in [
            ("en-rUS", "Asia/Shanghai", "starting"),
            ("en-rUS,zh-rCN", "Asia/Shanghai", "starting"),
            ("en,zh-rCN", "Asia/Shanghai", "starting"),
            ("zh-rCN", "Asia/Shanghai", "ready"),
            ("b+zh+Hans+CN,en-rUS", "Asia/Shanghai", "ready"),
            ("b+zh+CN", "Asia/Shanghai", "ready"),
            ("zh-rCN", "America/New_York", "starting"),
            ("zh-rTW", "Asia/Shanghai", "starting"),
        ]:
            with self.subTest(config=config, zone=zone):
                def adb(*args):
                    outputs = {("shell", "getprop", "sys.boot_completed"): b"1", ("shell", "getprop", "ro.boot.qemu.avd_name"): b"owned-avd\n",
                               ("shell", "am", "get-config"): ("config: mcc310-mnc260-" + config + "-ldltr-sw411dp\n").encode(),
                               ("shell", "getprop", "persist.sys.timezone"): zone.encode()}
                    return subprocess.CompletedProcess([], 0, stdout=outputs[args])
                with patch.object(module.socket, "create_connection"), patch.object(self.runtime, "owned_process", return_value=123), patch.object(self.runtime, "adb_run", side_effect=adb):
                    self.assertEqual(self.runtime.status()["state"], expected)

    def test_framework_restart_no_response_remains_starting(self):
        (self.root / "emulator-process.json").write_text('{"pid":123,"requestedRegionalDefaults":{"language":"zh","country":"CN","timezone":"Asia/Shanghai"}}')
        for response in [subprocess.CompletedProcess([], 1, stdout=b"Can't find service: activity"), subprocess.TimeoutExpired("am", 15)]:
            with patch.object(module.socket, "create_connection"), patch.object(self.runtime, "owned_process", return_value=123), patch.object(self.runtime, "adb_run", side_effect=[
                subprocess.CompletedProcess([], 0, stdout=b"1"), subprocess.CompletedProcess([], 0, stdout=b"owned-avd\nOK\n"),
                response, subprocess.CompletedProcess([], 0, stdout=b"Asia/Shanghai")]):
                self.assertEqual(self.runtime.status()["state"], "starting")

    def test_legacy_or_recovered_other_pid_keeps_previous_ready_semantics(self):
        for record in [{"pid":123}, {"pid":122,"requestedRegionalDefaults":{"language":"zh","country":"CN","timezone":"Asia/Shanghai"}}]:
            (self.root / "emulator-process.json").write_text(json.dumps(record))
            with patch.object(module.socket, "create_connection"), patch.object(self.runtime, "owned_process", return_value=123), patch.object(self.runtime, "adb_run", side_effect=[
                subprocess.CompletedProcess([], 0, stdout=b"1"), subprocess.CompletedProcess([], 0, stdout=b"owned-avd\nOK\n")]) as adb:
                self.assertEqual(self.runtime.status()["state"], "ready")
                self.assertEqual(adb.call_count, 2)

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
            adb.assert_called_once_with("shell", "reboot", "-p")
            kill.assert_not_called()

    def test_windows_process_verification_rejects_other_program(self):
        self.runtime.windows = True
        (self.root / "emulator-process.json").write_text('{"pid":123}')
        result = subprocess.CompletedProcess([], 0, stdout=json.dumps({"ExecutablePath": str(self.root / "other.exe"), "CommandLine": "other.exe"}))
        with patch.object(module.subprocess, "run", return_value=result), patch.object(module.os, "kill") as kill:
            with self.assertRaisesRegex(RuntimeError, "其他程序"):
                self.runtime.owned_process()
            kill.assert_not_called()

    def test_exited_zombie_is_not_misreported_as_an_unrelated_program(self):
        (self.root / 'emulator-process.json').write_text('{"pid":123}')
        with patch.object(module.subprocess, 'run', return_value=subprocess.CompletedProcess(
            [], 0, stdout='<defunct>\n')), patch.object(self.runtime, 'matching_process', return_value=None), patch.object(module.os, 'kill') as kill:
            self.assertIsNone(self.runtime.owned_process())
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
