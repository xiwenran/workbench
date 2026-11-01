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
import uuid
import time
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
        if command and record.get("state") not in {"stopping", "stopped"}:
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

    def adb_run(self, *args):
        return subprocess.run(self.adb + list(args), env=self.env, capture_output=True, timeout=15)

    def research_network(self):
        flag = self.device.get("researchNetwork", False)
        if not isinstance(flag, bool):
            raise RuntimeError("研究网络配置必须为布尔值")
        file = self.root / "emulator-process.json"
        record = json.loads(file.read_text()) if file.exists() else {}
        return flag or record.get("isolationMode") == "research-proxy-only"

    def isolation_active(self, pid):
        if sys.platform != "darwin":
            return False
        file = self.root / "emulator-process.json"
        record = json.loads(file.read_text()) if file.exists() else {}
        if (record.get("pid") != pid or record.get("isolationMode") != "research-proxy-only" or
                record.get("sandboxPolicySha256") != hashlib.sha256(RESEARCH_POLICY.encode()).hexdigest()):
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
        def members():
            rows = subprocess.run(["ps", "-ax", "-o", "pid=,pgid=,state=,comm="],
                                  capture_output=True, text=True, check=True, timeout=15)
            found = []
            for line in rows.stdout.splitlines():
                parts = line.strip().split(None, 3)
                if len(parts) != 4 or int(parts[1]) != child.pid or parts[2].startswith("Z"):
                    continue
                executable = Path(parts[3]).resolve()
                if not (executable.is_relative_to((self.sdk / "emulator").resolve()) or
                        executable == (self.sdk / "platform-tools/adb").resolve() or
                        (int(parts[0]) == child.pid and executable == Path("/usr/bin/sandbox-exec"))):
                    raise RuntimeError("本轮进程组存在未知程序，未发送停止信号")
                found.append(int(parts[0]))
            return found
        if members():
            os.killpg(child.pid, signal.SIGTERM)
        for _ in range(40):
            child.poll()
            if not members():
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
            identity = self.adb_run("emu", "avd", "name")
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
        return {"state": "ready" if ready else ("starting" if self.owned_process() else "stopped"), "serial": self.device["serial"],
                "deviceName": self.device["name"]}

    def start(self):
        with self.device_lease():
            return self._start()

    def _start(self):
        protected = self.research_network()
        if protected and sys.platform != "darwin":
            raise RuntimeError("严格研究网络目前仅完成 macOS 实测，未启动设备")
        existing = self.owned_process()
        if existing:
            if protected and not self.isolation_active(existing):
                raise RuntimeError("已有进程的研究隔离未通过核验，请先正常停止设备")
            subprocess.run(self.adb[:3] + ["start-server"], check=True, env=self.env, capture_output=True)
            return self.status()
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
        storage_file = self.root / "native-storage.json"
        if storage_file.exists():
            storage = json.loads(storage_file.read_text())
            image = Path(storage["diskImage"])
            mount = Path(storage["mountPoint"])
            if not image.exists():
                raise RuntimeError("设备映像不可用，请连接外置盘")
            if not os.path.ismount(mount):
                mount.mkdir(exist_ok=True)
                if any(mount.iterdir()):
                    raise RuntimeError("挂载点包含其他文件，未挂载")
                subprocess.run(["hdiutil", "attach", "-nobrowse", "-mountpoint", str(mount), str(image)],
                               check=True, capture_output=True)
        for port in (self.device["emulatorPort"], self.device["emulatorPort"] + 1):
            with socket.socket() as sock:
                sock.bind(("127.0.0.1", port))
        subprocess.run(self.adb[:3] + ["start-server"], check=True, env=self.env, capture_output=True)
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
                                "-camera-front", "none", "-no-passive-gps"])
                command = ["/usr/bin/sandbox-exec", "-p", RESEARCH_POLICY] + command
                for key in ("http_proxy", "https_proxy", "all_proxy", "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY"):
                    child_env.pop(key, None)
            child = subprocess.Popen(command,
                env=child_env, stdout=log, stderr=subprocess.STDOUT, start_new_session=True)
        try:
            (self.root / "emulator-process.json").write_text(json.dumps({
                "pid": child.pid, "serial": self.device["serial"], "startedAt": time.time(),
                **({"isolationMode": "research-proxy-only", "sandboxPolicySha256": hashlib.sha256(RESEARCH_POLICY.encode()).hexdigest()} if protected else {}),
                "requestedRegionalDefaults": {"language": "zh", "country": "CN", "timezone": "Asia/Shanghai"}
            }, indent=2))
        except BaseException:
            self.stop_created_process(child)
            raise
        return {"state": "starting", "pid": child.pid, "serial": self.device["serial"]}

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
            result = self.adb_run("emu", "kill")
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
    parser.add_argument("action", choices=["status", "start", "stop", "capture", "install-app"])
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
        else:
            result = getattr(runtime, args.action)()
        print(json.dumps(result, ensure_ascii=False))
    except Exception as error:
        print(json.dumps({"state": "failed", "error": str(error)}, ensure_ascii=False))
        raise SystemExit(1)
