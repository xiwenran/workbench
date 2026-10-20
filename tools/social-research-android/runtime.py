"""独立安卓设备的最小管理入口；工作台后续可调用同一命令，无 SDK 全局配置。"""
import argparse
import json
import os
from pathlib import Path
import signal
import socket
import subprocess
import time
from contextlib import contextmanager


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
        self.env = os.environ.copy()
        self.env.update(json.loads((self.root / "runtime-env.json").read_text()))
        self.adb = [str(self.root / "sdk/platform-tools/adb"), "-P", str(self.device["adbPort"]),
                    "-s", self.device["serial"]]

    @contextmanager
    def device_lease(self):
        import fcntl
        descriptor = os.open(self.root / "device-operation.lock",
                             os.O_RDWR | os.O_CREAT | getattr(os, "O_NOFOLLOW", 0), 0o600)
        try:
            try:
                fcntl.flock(descriptor, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError as error:
                raise RuntimeError("设备正被另一个任务使用，请稍后再试") from error
            yield
        finally:
            os.close(descriptor)

    def owned_process(self):
        file = self.root / "emulator-process.json"
        if not file.exists():
            return None
        pid = int(json.loads(file.read_text())["pid"])
        proc = subprocess.run(["ps", "-p", str(pid), "-o", "comm="], capture_output=True, text=True)
        command = proc.stdout.strip()
        if command and Path(command).resolve().is_relative_to((self.root / "sdk/emulator").resolve()):
            args = subprocess.run(["ps", "-p", str(pid), "-o", "command="], capture_output=True, text=True).stdout
            if (f" -avd {self.device['name']} " not in args or
                    f" -port {self.device['emulatorPort']} " not in args):
                raise RuntimeError("模拟器进程属于其他虚拟设备，未操作")
            return pid
        if command:
            raise RuntimeError("记录中的进程已属于其他程序，未操作")
        return None

    def adb_run(self, *args):
        return subprocess.run(self.adb + list(args), env=self.env, capture_output=True, timeout=15)

    def status(self):
        try:
            with socket.create_connection(("127.0.0.1", self.device["adbPort"]), timeout=1):
                pass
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
        return {"state": "ready" if ready else ("starting" if self.owned_process() else "stopped"), "serial": self.device["serial"],
                "deviceName": self.device["name"]}

    def start(self):
        with self.device_lease():
            return self._start()

    def _start(self):
        if self.owned_process():
            subprocess.run(self.adb[:3] + ["start-server"], check=True, env=self.env, capture_output=True)
            return self.status()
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
            child = subprocess.Popen([str(self.root / "sdk/emulator/emulator"), "-avd", self.device["name"],
                "-port", str(self.device["emulatorPort"]), "-no-window", "-no-snapshot", "-no-boot-anim"],
                env=self.env, stdout=log, stderr=subprocess.STDOUT, start_new_session=True)
        (self.root / "emulator-process.json").write_text(json.dumps({
            "pid": child.pid, "serial": self.device["serial"], "startedAt": time.time()
        }, indent=2))
        return {"state": "starting", "pid": child.pid, "serial": self.device["serial"]}

    def stop(self):
        with self.device_lease():
            return self._stop()

    def _stop(self):
        pid = self.owned_process()
        if pid is None:
            return {"state": "stopped"}
        os.kill(pid, signal.SIGTERM)
        for _ in range(20):
            if self.owned_process() is None:
                return {"state": "stopped"}
            time.sleep(0.5)
        return {"state": "stopping", "pid": pid}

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
    parser.add_argument("action", choices=["status", "start", "stop", "capture"])
    parser.add_argument("--runtime", default=str(Path.home() / "Library/Application Support/social-research-android"))
    parser.add_argument("--platform", choices=["xhs", "douyin"])
    args = parser.parse_args()
    try:
        print(json.dumps(getattr(Runtime(resolve_runtime(args.runtime, args.platform)), args.action)(), ensure_ascii=False))
    except Exception as error:
        print(json.dumps({"state": "failed", "error": str(error)}, ensure_ascii=False))
        raise SystemExit(1)
