"""独立安卓设备的最小管理入口；工作台后续可调用同一命令，无 SDK 全局配置。"""
import argparse
import ctypes
import hashlib
import json
import os
from pathlib import Path
import signal
import socket
import subprocess
import sys
import re
import shutil
import uuid
import time
import xml.etree.ElementTree as ET
from contextlib import contextmanager

# 来自已核验官方 APK 的签名证书，轮换时随工作台版本审查更新。
APP_SIGNATURES = {
    "xhs": {"packages": {"com.xingin.xhs"}, "sha256": "f375f0f6af7c94c364b35cd6f6a66d64aefae66e32f935b48773c0faad04c121"},
    "douyin": {"packages": {"com.ss.android.ugc.aweme", "com.ss.android.ugc.aweme.mobile"}, "sha256": "5182ae3b1b85337bb182cf24882449f84447ded18e296a747a9f6a0a2622512e"},
}

RESEARCH_POLICY = ('(version 1)\n(allow default)\n(deny network-outbound)\n'
                   '(allow network-outbound (remote ip "localhost:17897"))\n'
                   '(deny mach-lookup (global-name "com.apple.mDNSResponder"))\n'
                   '(deny mach-lookup (global-name "com.apple.pasteboard.1"))\n')


def resolve_runtime(root, platform=None):
    base = Path(root).expanduser().resolve()
    mapping = base / "platform-runtimes.json"
    if not platform or not mapping.exists():
        return base
    config = json.loads(mapping.read_text())
    if config.get("version") != 1 or not isinstance(config.get("platforms"), dict):
        raise RuntimeError("平台运行配置格式无效")
    selected = config["platforms"].get(platform)
    if selected is None:
        return base
    if not isinstance(selected, str) or Path(selected).is_absolute():
        raise RuntimeError("平台运行目录必须为本运行目录内的相对路径")
    target = (base / selected).resolve()
    if not target.is_relative_to(base):
        raise RuntimeError("平台运行目录超出已配置范围")
    if not target.is_dir():
        raise RuntimeError("平台运行目录不存在")
    return target


def check_port_available(family, address, port):
    with socket.socket(family) as sock:
        # Match the emulator listener: a closed connection in TIME_WAIT is not an active owner.
        if os.name != "nt":
            sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        sock.bind((address, port))


class Runtime:
    def __init__(self, root):
        self.root = Path(root).expanduser().resolve()
        self.device = json.loads((self.root / "device.json").read_text())
        self.sdk = Path(self.device.get("sdkRoot", self.root / "sdk"))
        self.windows = os.name == "nt"
        self.env = os.environ.copy()
        self.env.update(json.loads((self.root / "runtime-env.json").read_text()))
        self.adb = [str(self.sdk / "platform-tools" / ("adb.exe" if self.windows else "adb")), "-P", str(self.device["adbPort"]),
                    "-s", self.device["serial"]]

    @contextmanager
    def device_lease(self):
        descriptor = os.open(self.root / "device-operation.lock",
                             os.O_RDWR | os.O_CREAT | getattr(os, "O_NOFOLLOW", 0), 0o600)
        try:
            try:
                if self.windows:
                    import msvcrt
                    if os.fstat(descriptor).st_size == 0:
                        os.write(descriptor, b"0")
                    os.lseek(descriptor, 0, os.SEEK_SET)
                    msvcrt.locking(descriptor, msvcrt.LK_NBLCK, 1)
                else:
                    import fcntl
                    fcntl.flock(descriptor, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except (BlockingIOError, PermissionError) as error:
                raise RuntimeError("设备正被另一个任务使用，请稍后再试") from error
            yield
        finally:
            os.close(descriptor)

    def owned_process(self):
        file = self.root / "emulator-process.json"
        if not file.exists():
            return None
        record = json.loads(file.read_text())
        pid = int(record["pid"])
        if self.windows:
            if pid <= 0:
                raise RuntimeError("设备进程编号无效")
            result = subprocess.run(["powershell.exe", "-NoProfile", "-NonInteractive", "-Command",
                f"Get-CimInstance Win32_Process -Filter 'ProcessId = {pid}' | Select-Object ExecutablePath,CommandLine | ConvertTo-Json -Compress"],
                capture_output=True, text=True, timeout=15)
            if result.returncode:
                raise RuntimeError("无法核对设备进程归属，未操作")
            if not result.stdout.strip():
                return self.matching_process()
            process = json.loads(result.stdout)
            executable, command = process.get("ExecutablePath"), process.get("CommandLine", "")
            if not executable or not Path(executable).resolve().is_relative_to((self.sdk / "emulator").resolve()):
                recovered = self.matching_process()
                if recovered or record.get("state") in {"stopping", "stopped"}:
                    return recovered
                raise RuntimeError("记录中的进程属于其他程序或设备，未操作")
            if (f" -avd {self.device['name']} " not in command or f" -port {self.device['emulatorPort']} " not in command):
                raise RuntimeError("记录中的进程属于其他程序或设备，未操作")
            return pid
        proc = subprocess.run(["ps", "-p", str(pid), "-o", "comm="], capture_output=True, text=True)
        command = proc.stdout.strip()
        if command and Path(command).resolve().is_relative_to((self.sdk / "emulator").resolve()):
            args = subprocess.run(["ps", "-p", str(pid), "-o", "command="], capture_output=True, text=True).stdout
            if (f" -avd {self.device['name']} " not in args or
                    f" -port {self.device['emulatorPort']} " not in args):
                raise RuntimeError("模拟器进程属于其他虚拟设备，未操作")
            return pid
        recovered = self.matching_process()
        if recovered:
            return recovered
        if command and command != "<defunct>" and record.get("state") not in {"stopping", "stopped"}:
            raise RuntimeError("记录中的进程已属于其他程序，未操作")
        return None

    def matching_process(self):
        """启动器可能派生 QEMU 后退出；只按同 SDK、AVD 和端口找回控制对象。"""
        if self.windows:
            result = subprocess.run(["powershell.exe", "-NoProfile", "-NonInteractive", "-Command",
                "Get-CimInstance Win32_Process -Filter \"Name LIKE 'qemu-system%' OR Name = 'emulator.exe'\" | Select-Object ProcessId,ExecutablePath,CommandLine | ConvertTo-Json -Compress"],
                capture_output=True, text=True, timeout=15)
            if result.returncode:
                raise RuntimeError("无法核对模拟器进程归属，未操作")
            rows = json.loads(result.stdout) if result.stdout.strip() else []
            rows = rows if isinstance(rows, list) else [rows]
            candidates = [(int(row.get("ProcessId") or 0), row.get("ExecutablePath") or "", row.get("CommandLine") or "") for row in rows]
        else:
            result = subprocess.run(["ps", "-ax", "-o", "pid=,comm="], capture_output=True, text=True, timeout=15)
            if result.returncode:
                raise RuntimeError("无法核对模拟器进程归属，未操作")
            candidates = []
            for line in result.stdout.splitlines():
                match = re.fullmatch(r"\s*(\d+)\s+(.+)", line)
                if not match or not Path(match.group(2)).resolve().is_relative_to((self.sdk / "emulator").resolve()):
                    continue
                pid = int(match.group(1))
                command = subprocess.run(["ps", "-p", str(pid), "-o", "command="], capture_output=True, text=True).stdout
                candidates.append((pid, match.group(2), command))
        matches = [pid for pid, executable, command in candidates if pid > 0 and executable and
                   Path(executable).resolve().is_relative_to((self.sdk / "emulator").resolve()) and
                   f" -avd {self.device['name']} " in command and f" -port {self.device['emulatorPort']} " in command]
        if len(matches) > 1:
            raise RuntimeError("多个进程符合设备归属，未操作")
        return matches[0] if matches else None

    def record_process_state(self, pid, state):
        file = self.root / "emulator-process.json"
        record = json.loads(file.read_text()) if file.exists() else {}
        record.update({"pid": pid, "state": state, "serial": self.device["serial"]})
        temporary = self.root / ("emulator-process-" + str(uuid.uuid4()) + ".json")
        temporary.write_text(json.dumps(record))
        os.replace(temporary, file)

    def adb_run(self, *args, timeout=15):
        return subprocess.run(self.adb + list(args), env=self.env, capture_output=True, timeout=timeout)

    def research_network(self):
        flag = self.device.get("researchNetwork", sys.platform == "darwin" and self.device.get("personalAccounts") is False)
        if not isinstance(flag, bool):
            raise RuntimeError("研究网络配置必须为布尔值")
        file = self.root / "emulator-process.json"
        record = json.loads(file.read_text()) if file.exists() else {}
        return flag or record.get("isolationMode") == "research-proxy-only"

    def modem_port(self):
        port = self.device["emulatorPort"]
        if isinstance(port, bool) or not isinstance(port, int) or not 1024 <= port <= 45535:
            raise RuntimeError("研究设备端口不能生成有效的内部 modem 端口")
        return port + 20000

    def network_policy(self):
        # modem 是 QEMU 同进程的回环服务，仅开放本设备固定 guest 端口。
        # 动态 host 控制／短信端口继续阻断，不能改成放行整个 localhost。
        return RESEARCH_POLICY + f'(allow network-outbound (remote ip "localhost:{self.modem_port()}"))\n'

    def network_preflight(self):
        from research_network import preflight
        return preflight()

    def wait_launcher(self, child):
        # sandbox-exec briefly owns the new PID before exec replaces it with QEMU.
        deadline = time.monotonic() + 5
        while child.poll() is None:
            result = subprocess.run(["ps", "-p", str(child.pid), "-o", "comm="],
                                    capture_output=True, text=True, timeout=2)
            if result.returncode or result.stdout.strip() != "/usr/bin/sandbox-exec":
                # The ordinary ownership check handles a detached launcher or any other program.
                return
            if time.monotonic() >= deadline:
                raise RuntimeError("研究设备隔离启动器未完成交接")
            time.sleep(.05)

    def prepare_region(self):
        if self.device.get("personalAccounts") is not False or self.device.get("iccProfile") or self.device.get("ramdisk"):
            return
        avd = Path(self.device["avdPath"]) if self.device.get("avdPath") else Path(self.env["ANDROID_AVD_HOME"]) / (self.device["name"] + ".avd")
        config = {key.strip(): value.strip() for line in (avd / "config.ini").read_text().splitlines() if "=" in line and not line.startswith("#") for key, value in [line.split("=", 1)]}
        image = Path(config["image.sysdir.1"].strip())
        image = (image if image.is_absolute() else self.sdk / image).resolve()
        if not image.is_relative_to((self.sdk / "system-images").resolve()) or not (image / "ramdisk.img").is_file():
            raise RuntimeError("研究设备系统镜像来源不在已配置 SDK 内")
        target = self.root / "research-radio"
        if target.exists():
            raise RuntimeError("研究地区准备目录已存在但未登记，保留现场")
        stage = self.root / ("research-radio-" + uuid.uuid4().hex)
        stage.mkdir()
        shutil.copyfile(image / "ramdisk.img", stage / "ramdisk.img")
        source = image / "data/misc/modem_simulator"
        destination = stage / "data/misc/modem_simulator"
        destination.mkdir(parents=True)
        for name in ("iccprofile_for_sim0.xml", "iccprofile_for_sim_tel_alaska.xml", "iccprofile_for_carrierapitests.xml"):
            shutil.copyfile(source / name, destination / name)
        profile = ET.parse(source / "iccprofile_for_sim0.xml")
        identities = profile.findall(".//EF[@name='EF_IMSI']/CIMI")
        lengths = profile.findall(".//EF[@name='EF_AD']/SIMIO[@cmd='B0']")
        if len(identities) != 1 or len(lengths) != 1 or not re.fullmatch(r"144,0,[0-9A-Fa-f]{8}", lengths[0].text or ""):
            raise RuntimeError("官方模拟 SIM 结构不符合中国地区准备要求")
        identities[0].text = "46000" + f"{uuid.uuid4().int % 10**10:010d}"
        lengths[0].text = (lengths[0].text or "")[:-1] + "2"
        profile.write(stage / "sim-cn.xml", encoding="utf-8", xml_declaration=True)
        relative = Path("etc/modem_simulator/files/numeric_operator.xml")
        operators = ET.parse(source / relative)
        table = operators.find("string-array[@name='numeric_to_operator']")
        if operators.getroot().tag != "resources" or table is None:
            raise RuntimeError("官方模拟运营商表格式不符合要求")
        if table.find("item[@numeric='46000']") is None:
            ET.SubElement(table, "item", numeric="46000").text = "China Mobile=CMCC"
        (destination / relative).parent.mkdir(parents=True)
        operators.write(destination / relative, encoding="utf-8", xml_declaration=True)
        os.replace(stage, target)
        self.device.update(iccProfile="research-radio/sim-cn.xml", ramdisk="research-radio/ramdisk.img", researchNetwork=True)
        pending = self.root / ("device-" + uuid.uuid4().hex + ".json")
        pending.write_text(json.dumps(self.device, ensure_ascii=False, indent=2))
        os.replace(pending, self.root / "device.json")

    def isolation_active(self, pid):
        if sys.platform != "darwin":
            return False
        file = self.root / "emulator-process.json"
        record = json.loads(file.read_text()) if file.exists() else {}
        if (record.get("pid") != pid or record.get("isolationMode") != "research-proxy-only" or
                record.get("sandboxPolicySha256") != hashlib.sha256(self.network_policy().encode()).hexdigest()):
            return False
        check = ctypes.CDLL("/usr/lib/libsandbox.1.dylib").sandbox_check
        check.restype = ctypes.c_int
        check.argtypes = [ctypes.c_int, ctypes.c_char_p, ctypes.c_int]
        # 这些回读是有限运行证据；完整策略来自本入口的受控启动链，记录 hash 本身不是证明。
        return (check(pid, b"network-outbound", 0) == 1 and all(
            check(pid, b"mach-lookup", 2, ctypes.c_char_p(service)) == 1
            for service in (b"com.apple.mDNSResponder", b"com.apple.pasteboard.1")))

    def register_emulator(self):
        # QEMU 本身不获准访问宿主 ADB；由宿主控制端登记该设备自己的 ADB 端口。
        message = f"host:emulator:{self.device['emulatorPort'] + 1}".encode()
        with socket.create_connection(("127.0.0.1", self.device["adbPort"]), timeout=2) as connection:
            connection.sendall(f"{len(message):04x}".encode() + message)

    def stop_created_process(self, child):
        """仅清理本次 Popen 新建的组；启动记录写入失败也不遗留 QEMU。"""
        if self.windows:
            child.terminate()
            child.wait(timeout=20)
            return
        def members(check_ownership=True):
            rows = subprocess.run(["ps", "-ax", "-o", "pid=,pgid=,state=,comm="],
                                  capture_output=True, text=True, check=True, timeout=15)
            found = []
            for line in rows.stdout.splitlines():
                parts = line.strip().split(None, 3)
                if len(parts) != 4 or int(parts[1]) != child.pid or parts[2].startswith("Z"):
                    continue
                executable = Path(parts[3]).resolve()
                if check_ownership and not (executable.is_relative_to((self.sdk / "emulator").resolve()) or
                        executable == (self.sdk / "platform-tools/adb").resolve() or
                        (int(parts[0]) == child.pid and executable == Path("/usr/bin/sandbox-exec"))):
                    raise RuntimeError("本轮进程组存在未知程序：" + parts[3])
                found.append(int(parts[0]))
            return found
        try:
            current = members()
        except RuntimeError:
            # 模拟器可能用系统 shell 执行内部管理命令；不向未知成员发组信号。
            # 仅在 Popen 主进程仍存活且真实可执行文件归属 SDK 时停止该主进程。
            command = subprocess.run(["ps", "-p", str(child.pid), "-o", "comm="],
                                     capture_output=True, text=True, check=True, timeout=5)
            executable = Path(command.stdout.strip()).resolve()
            if child.poll() is not None or not executable.is_relative_to((self.sdk / "emulator").resolve()):
                raise RuntimeError("本轮进程组存在未知程序，未发送停止信号")
            os.kill(child.pid, signal.SIGTERM)
        else:
            if current:
                os.killpg(child.pid, signal.SIGTERM)
        for _ in range(40):
            child.poll()
            # 已发送一次停止信号后只等组退出；退出过渡中的 comm 不再触发新信号。
            if not members(check_ownership=False):
                return
            time.sleep(0.5)
        raise RuntimeError("本轮启动失败且进程尚未停止，请保留现场检查")

    def status(self):
        protected = self.research_network()
        if protected:
            pid = self.owned_process()
            if pid and not self.isolation_active(pid):
                return {"state": "isolation_unavailable", "serial": self.device["serial"],
                        "error": "当前设备进程的研究隔离未通过核验，请先正常停止设备"}
        try:
            with socket.create_connection(("127.0.0.1", self.device["adbPort"]), timeout=1):
                pass
            if protected and pid:
                self.register_emulator()
        except OSError:
            return {"state": "adb_unavailable" if self.owned_process() else "stopped",
                    "serial": self.device["serial"]}
        result = self.adb_run("shell", "getprop", "sys.boot_completed")
        ready = result.returncode == 0 and result.stdout.strip() == b"1"
        if ready:
            # 只读启动属性不依赖调用者 HOME 下的模拟器控制台认证文件。
            identity = self.adb_run("shell", "getprop", "ro.boot.qemu.avd_name")
            lines = identity.stdout.decode("utf-8", errors="replace").splitlines()
            if identity.returncode or not lines or lines[0].strip() != self.device["name"]:
                raise RuntimeError("ADB 序列号对应其他虚拟设备，未操作")
            pid = self.owned_process()
            if pid is None:
                raise RuntimeError("设备没有匹配的本环境进程，未操作")
            process_file = self.root / "emulator-process.json"
            record = json.loads(process_file.read_text()) if process_file.exists() else {}
            if record.get("pid") == pid and record.get("requestedRegionalDefaults"):
                # boot_completed may precede the extra framework restart requested by -change-*.
                try:
                    active = self.adb_run("shell", "am", "get-config")
                    zone = self.adb_run("shell", "getprop", "persist.sys.timezone")
                    config = active.stdout.decode("utf-8", errors="replace").splitlines()
                    config = next((line.removeprefix("config: ").strip() for line in config if line.startswith("config: ")), "")
                    locales = re.findall(r"(?:^|[-,])((?:b\+[a-z]{2,3}(?:\+[A-Za-z0-9]{2,8})+)|(?:[a-z]{2,3}(?:-r[A-Z]{2})?))(?=[-,]|$)", config)
                    ready = (active.returncode == 0 and zone.returncode == 0 and bool(locales) and
                             locales[0] in {"zh-rCN", "b+zh+Hans+CN", "b+zh+CN"} and zone.stdout.strip() == b"Asia/Shanghai")
                except subprocess.TimeoutExpired:
                    ready = False
        network = {}
        if protected:
            verification = self.root / "research-network-verification.json"
            receipt = json.loads(verification.read_text()) if verification.exists() else {}
            verified = ready and receipt.get("schema") == 1 and receipt.get("pid") == pid and receipt.get("passed") is True and receipt.get("policySha256") == hashlib.sha256(self.network_policy().encode()).hexdigest()
            network = {"networkIsolation": "research-proxy-only", "networkState": "verified" if verified else "unverified"}
        return {"state": "ready" if ready else ("starting" if self.owned_process() else "stopped"), "serial": self.device["serial"],
                "deviceName": self.device["name"], **network}

    def start(self):
        with self.device_lease():
            return self._start()

    def launch(self):
        """完整启动始终持有同一设备锁；失败只停止本次新建的进程。"""
        from research_setup import prepare
        from research_network import verify_device
        with self.device_lease():
            if not self.research_network():
                return self._start()
            self._created_child = None
            previous = signal.getsignal(signal.SIGTERM)
            def interrupted(_signum, _frame):
                raise InterruptedError("设备启动已取消")
            signal.signal(signal.SIGTERM, interrupted)
            try:
                # 同一 PID 的旧回执只是上次启动验证，不可跨初始化复用。
                (self.root / "research-network-verification.json").write_text(
                    json.dumps({"schema": 1, "passed": False, "checkedAt": time.time()}))
                self._start()
                deadline = time.monotonic() + 180
                configured = False
                restarted_from = None
                while True:
                    state = self.status()["state"]
                    if state not in {"ready", "starting"}:
                        raise RuntimeError("研究设备保护或连接状态异常：" + state)
                    boot = self.adb_run("shell", "getprop", "sys.boot_completed")
                    if not configured and boot.returncode == 0 and boot.stdout.strip() == b"1":
                        restarted_from = self.configure_research_region(restart_device=state != "ready")
                        configured = True
                        deadline = time.monotonic() + 180
                        continue
                    if state == "ready" and configured:
                        boot_id = self.adb_run("shell", "cat", "/proc/sys/kernel/random/boot_id")
                        if restarted_from is None or (boot_id.returncode == 0 and boot_id.stdout.strip() and
                                                       boot_id.stdout.strip() != restarted_from):
                            break
                    if time.monotonic() >= deadline:
                        raise RuntimeError("研究设备未在限定时间内完成开机：" + state)
                    time.sleep(2)
                self.finish_research_region()
                prepare(self)
                result = verify_device(self)
                return {**result, "networkIsolation": "research-proxy-only"}
            except BaseException as error:
                if self._created_child is not None:
                    try:
                        self.stop_created_process(self._created_child)
                        self._created_child = None
                    except Exception as cleanup:
                        raise RuntimeError(f"{error}；本次设备停止未确认：{cleanup}") from error
                raise
            finally:
                signal.signal(signal.SIGTERM, previous)

    def configure_research_region(self, restart_device=False):
        # 由宿主管理端设置；隔离中的 QEMU 不需要获准访问宿主 ADB。
        commands = [
            ("shell", "su", "0", "setprop", "persist.sys.locale", "zh-CN"),
            ("shell", "settings", "--user", "0", "put", "system", "system_locales", "zh-CN"),
            ("shell", "su", "0", "setprop", "persist.sys.timezone", "Asia/Shanghai"),
        ]
        for command in commands:
            result = self.adb_run(*command)
            if result.returncode:
                raise RuntimeError("研究手机地区设置未成功：" + " ".join(command[1:]))
        if restart_device:
            boot_id = self.adb_run("shell", "cat", "/proc/sys/kernel/random/boot_id")
            if boot_id.returncode or not boot_id.stdout.strip():
                raise RuntimeError("研究手机重启前启动标识未就绪")
            result = self.adb_run("reboot")
            if result.returncode:
                raise RuntimeError("研究手机语言切换后未接受正常重启")
            return boot_id.stdout.strip()

    def finish_research_region(self):
        for command in [
            ("shell", "settings", "put", "global", "auto_time_zone", "0"),
            ("shell", "cmd", "location", "set-location-enabled", "false", "--user", "0"),
        ]:
            result = self.adb_run(*command)
            if result.returncode:
                raise RuntimeError("研究手机定位与时区设置失败：" + " ".join(command[1:]))
        self.verify_research_region()

    def verify_research_region(self):
        for command, expected in [
            (("shell", "settings", "get", "global", "auto_time_zone"), b"0"),
            (("shell", "cmd", "location", "is-location-enabled", "--user", "0"), b"false"),
        ]:
            result = self.adb_run(*command)
            if result.returncode or result.stdout.strip() != expected:
                raise RuntimeError("研究手机设置回读失败：" + " ".join(command[2:]) +
                                   f"，退出码 {result.returncode}，当前值 {result.stdout.decode(errors='replace').strip()[:120]!r}")

    def _start(self):
        protected = self.research_network()
        if protected and sys.platform != "darwin":
            raise RuntimeError("严格研究网络目前仅完成 macOS 实测，未启动设备")
        existing = self.owned_process()
        process_file = self.root / "emulator-process.json"
        record = json.loads(process_file.read_text()) if process_file.exists() else {}
        if existing and record.get("pid") == existing and record.get("state") == "stopping":
            # A normal Android power-off can outlast stop()'s response window.
            # Wait for this owned process to exit instead of reusing a dying device.
            for _ in range(60):
                time.sleep(0.5)
                existing = self.owned_process()
                if existing is None:
                    break
            else:
                raise RuntimeError("研究手机仍在正常关机，请稍后启动")
        if existing and protected and not self.isolation_active(existing):
            raise RuntimeError("已有进程的研究隔离未通过核验，请先正常停止设备")
        if protected:
            self.network_preflight()
        if existing:
            subprocess.run(self.adb[:3] + ["start-server"], check=True, env=self.env, capture_output=True)
            return self.status()
        storage_file = self.root / "native-storage.json"
        if storage_file.exists():
            storage = json.loads(storage_file.read_text())
            image = Path(storage["diskImage"])
            mount = Path(storage["mountPoint"])
            avd = Path(self.device["avdPath"]) if self.device.get("avdPath") else Path(self.env["ANDROID_AVD_HOME"]) / (self.device["name"] + ".avd")
            uses_image = avd.resolve().is_relative_to(mount.resolve())
            if uses_image and not image.exists():
                raise RuntimeError("设备映像不可用，请连接外置盘")
            if uses_image and not os.path.ismount(mount):
                mount.mkdir(exist_ok=True)
                if any(mount.iterdir()):
                    raise RuntimeError("挂载点包含其他文件，未挂载")
                subprocess.run(["hdiutil", "attach", "-nobrowse", "-mountpoint", str(mount), str(image)],
                               check=True, capture_output=True)
        if protected:
            self.prepare_region()
        image_options = []
        for key, flag in (("iccProfile", "-icc-profile"), ("ramdisk", "-ramdisk")):
            value = self.device.get(key)
            if value is None:
                continue
            if not isinstance(value, str) or not value or Path(value).is_absolute():
                raise RuntimeError("设备配置必须为当前运行目录内的相对文件")
            file = (self.root / value).resolve()
            if not file.is_relative_to(self.root) or not file.is_file():
                raise RuntimeError("设备配置不存在或超出当前运行目录")
            image_options.extend([flag, str(file)])
        for port in (self.device["emulatorPort"], self.device["emulatorPort"] + 1):
            check_port_available(socket.AF_INET, "127.0.0.1", port)
        if protected:
            for family, address in ((socket.AF_INET, "127.0.0.1"), (socket.AF_INET6, "::1")):
                check_port_available(family, address, self.modem_port())
        subprocess.run(self.adb[:3] + ["start-server"], check=True, env=self.env, capture_output=True)
        child = None
        try:
            with (self.root / "emulator.log").open("a") as log:
                command = [str(self.sdk / "emulator" / ("emulator.exe" if self.windows else "emulator")), "-avd", self.device["name"],
                           "-port", str(self.device["emulatorPort"]), "-no-snapshot", "-no-boot-anim", "-no-audio",
                           "-change-language", "zh", "-change-country", "CN", "-timezone", "Asia/Shanghai"]
                command.extend(image_options)
                if not self.device.get("showWindow", False):
                    command.append("-no-window")
                child_env = self.env.copy()
                if protected:
                    command.extend(["-feature", "-WiFiPacketStream", "-no-metrics",
                                    "-crash-report-mode", "never", "-camera-back", "none",
                                    "-camera-front", "none", "-no-passive-gps",
                                    "-wifi-user-mode-options", "ipv6=off",
                                    "-network-user-mode-options", "ipv6=off"])
                    command.extend(["-modem-simulator-port", str(self.modem_port())])
                    command = ["/usr/bin/sandbox-exec", "-p", self.network_policy()] + command
                    for key in ("http_proxy", "https_proxy", "all_proxy", "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY"):
                        child_env.pop(key, None)
                child = subprocess.Popen(command,
                    env=child_env, stdout=log, stderr=subprocess.STDOUT, start_new_session=True)
                self._created_child = child
                if protected:
                    self.wait_launcher(child)
            (self.root / "emulator-process.json").write_text(json.dumps({
                "pid": child.pid, "serial": self.device["serial"], "startedAt": time.time(),
                **({"isolationMode": "research-proxy-only", "modemPort": self.modem_port(), "sandboxPolicySha256": hashlib.sha256(self.network_policy().encode()).hexdigest()} if protected else {}),
                "requestedRegionalDefaults": {"language": "zh", "country": "CN", "timezone": "Asia/Shanghai"}
            }, indent=2))
        except BaseException:
            if child is not None:
                self.stop_created_process(child)
                self._created_child = None
            raise
        return {"state": "starting", "pid": child.pid, "serial": self.device["serial"],
                **({"networkIsolation": "research-proxy-only"} if protected else {})}

    def prepare_network(self, apk=None):
        from research_setup import prepare
        with self.device_lease():
            return prepare(self, apk)

    def verify_network(self):
        from research_network import verify_device
        with self.device_lease():
            return verify_device(self)

    def stop(self):
        with self.device_lease():
            return self._stop()

    def _stop(self):
        pid = self.owned_process()
        if pid is None:
            return {"state": "stopped"}
        # 已核对 AVD 后使用设备自己的停止入口，避免桌面宿主的进程信号权限差异。
        ready = self.status()
        if ready["state"] == "ready":
            result = self.adb_run("shell", "reboot", "-p")
            if result.returncode:
                raise RuntimeError("设备未接受停止请求，请稍后重试")
        else:
            try:
                os.kill(pid, signal.SIGTERM)
            except ProcessLookupError:
                return {"state": "stopped"}
        self.record_process_state(pid, "stopping")
        for _ in range(20):
            if self.owned_process() is None:
                self.record_process_state(pid, "stopped")
                return {"state": "stopped"}
            time.sleep(0.5)
        return {"state": "stopping", "pid": pid}

    def package_for(self, platform):
        package = self.device.get("appPackage", "com.xingin.xhs" if platform == "xhs" else "com.ss.android.ugc.aweme.mobile")
        if package not in APP_SIGNATURES[platform]["packages"]:
            raise RuntimeError("设备 App 包名与所选平台不一致")
        return package

    def verify_apk(self, file, platform):
        tools = self.sdk / "build-tools/35.0.0"
        signer = tools / "lib/apksigner.jar"
        java = Path(self.env.get("JAVA_HOME", self.root / "java-home")) / "bin" / ("java.exe" if self.windows else "java")
        if not signer.is_file() or not java.is_file():
            raise RuntimeError("环境缺少 APK 校验工具，请在新的空目录安装完整采集环境；现有 App 采集可继续使用")
        result = subprocess.run([str(java), "-Xmx512m", "-jar", str(signer), "verify", "--print-certs", str(file)],
                                env=self.env, capture_output=True, text=True, timeout=60)
        signers = re.findall(r"certificate SHA-256 digest:\s*([a-fA-F0-9]{64})", result.stdout)
        if result.returncode or not signers or any(s.lower() != APP_SIGNATURES[platform]["sha256"] for s in signers):
            raise RuntimeError("APK 签名与已核验的官方版本不一致，未安装；请核对来源或更新工作台签名清单")
        manifest = subprocess.run([str(tools / ("aapt.exe" if self.windows else "aapt")), "dump", "badging", str(file)],
                                  env=self.env, capture_output=True, text=True, timeout=30)
        match = re.search(r"^package: name='([^']+)' versionCode='(\d+)'", manifest.stdout)
        if manifest.returncode or not match or match.group(1) not in APP_SIGNATURES[platform]["packages"]:
            raise RuntimeError("APK 包名与所选平台不一致，未安装")
        return match.group(1), match.group(2)

    def installed_version(self, package):
        result = self.adb_run("shell", "dumpsys", "package", package)
        match = re.search(r"\bversionCode=(\d+)\b", result.stdout.decode(errors="replace"))
        return match.group(1) if result.returncode == 0 and match else None

    def record_app(self, package):
        self.device["appPackage"] = package
        temporary = self.root / ("device-" + str(uuid.uuid4()) + ".json")
        temporary.write_text(json.dumps(self.device, ensure_ascii=False, indent=2))
        os.replace(temporary, self.root / "device.json")

    def install_app(self, apk, platform):
        with self.device_lease():
            if self.status()["state"] != "ready":
                raise RuntimeError("设备尚未就绪")
            file = Path(apk).resolve()
            if not file.is_file() or file.suffix.lower() != ".apk":
                raise RuntimeError("请选择官方 APK 文件")
            package, version = self.verify_apk(file, platform)
            if self.installed_version(package) == version:
                self.record_app(package)
                return {"state": "installed", "platform": platform, "alreadyInstalled": True}
            try:
                result = subprocess.run(self.adb + ["install", "--no-streaming", "-r", str(file)], env=self.env,
                                        capture_output=True, timeout=240)
            except subprocess.TimeoutExpired as error:
                if self.installed_version(package) == version:
                    self.record_app(package)
                    return {"state": "installed", "platform": platform, "confirmedAfterTimeout": True}
                raise RuntimeError("App 安装结果尚未确认，请稍后检查设备；未自动重试安装") from error
            if result.returncode or b"Success" not in result.stdout:
                raise RuntimeError("App 安装未完成：" + (result.stdout + result.stderr).decode(errors="replace")[-300:])
            verify = self.adb_run("shell", "pm", "path", package)
            if verify.returncode or b"package:" not in verify.stdout:
                raise RuntimeError("安装后未检测到所选平台的官方包名，请核对 APK")
            if self.installed_version(package) != version:
                raise RuntimeError("App 安装版本未确认，请检查设备后重试")
            self.record_app(package)
            return {"state": "installed", "platform": platform}

    def capture(self):
        if self.status()["state"] != "ready":
            raise RuntimeError("独立安卓设备尚未就绪")
        response = self.adb_run("exec-out", "screencap", "-p")
        if response.returncode or not response.stdout.startswith(b"\x89PNG\r\n\x1a\n"):
            raise RuntimeError("设备截图未成功")
        directory = self.root / "evidence"
        directory.mkdir(exist_ok=True)
        file = directory / ("screen-" + str(time.time_ns()) + ".png")
        with file.open("xb") as output:
            output.write(response.stdout)
        return {"state": "captured", "path": str(file)}


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("action", choices=["status", "start", "launch", "stop", "capture", "install-app", "prepare-network", "verify-network"])
    parser.add_argument("--runtime", default=str(Path.home() / "Library/Application Support/social-research-android"))
    parser.add_argument("--platform", choices=["xhs", "douyin"])
    parser.add_argument("--apk")
    args = parser.parse_args()
    try:
        runtime = Runtime(resolve_runtime(args.runtime, args.platform))
        if args.action == "install-app":
            if not args.apk or not args.platform:
                raise ValueError("安装 App 需要选择平台及 APK")
            result = runtime.install_app(args.apk, args.platform)
        elif args.action == "prepare-network":
            result = runtime.prepare_network(args.apk)
        elif args.action == "verify-network":
            result = runtime.verify_network()
        else:
            result = getattr(runtime, args.action)()
        print(json.dumps(result, ensure_ascii=False))
    except Exception as error:
        print(json.dumps({"state": "failed", "error": str(error)}, ensure_ascii=False))
        raise SystemExit(1)
