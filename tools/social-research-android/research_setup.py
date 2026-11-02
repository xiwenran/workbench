"""研究设备的幂等准备；调用方须持有 device_lease，网络验收由调用方另行执行。"""
import argparse
import hashlib
import http.client
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import time
import urllib.request
from urllib.parse import urlencode, urlsplit
import uuid

PACKAGE = "com.github.metacubex.clash.meta"
VERSION = "2.11.36.Meta"
VERSION_CODE = "211036"
U2_VERSION = "3.7.0"
APK_URL = "https://github.com/MetaCubeX/ClashMetaForAndroid/releases/download/v2.11.36/cmfa-2.11.36-meta-arm64-v8a-release.apk"
APK_BYTES = 47623688
APK_SHA256 = "7da3083c16af676f9a3e478e3f42098b91803cbd7cb637bff4117d4d50360f95"
TEMPLATE = '''mixed-port: 0
allow-lan: false
mode: rule
log-level: warning
ipv6: false
proxies:
  - name: research-host
    type: socks5
    server: 10.0.2.2
    port: 17897
    udp: true
dns:
  enable: true
  enhanced-mode: fake-ip
  ipv6: false
  respect-rules: true
  proxy-server-nameserver:
    - "https://1.1.1.1/dns-query#research-host"
  nameserver:
    - "https://1.1.1.1/dns-query#research-host"
rules:
  - MATCH,research-host
'''
TEMPLATE_SHA256 = hashlib.sha256(TEMPLATE.encode()).hexdigest()
GUEST_TEMPLATE = "/sdcard/Download/research-host.yaml"


def checked(runtime, *args, timeout=None):
    result = runtime.adb_run(*args) if timeout is None else runtime.adb_run(*args, timeout=timeout)
    if result.returncode:
        raise RuntimeError("研究设备命令失败：" + " ".join(args[:3]))
    return result.stdout.decode("utf-8", errors="replace").strip()


def require_protected(runtime):
    pid = runtime.owned_process()
    if not runtime.research_network() or not pid or not runtime.isolation_active(pid):
        raise RuntimeError("研究准备要求实际受保护的设备进程")
    if runtime.status().get("state") != "ready":
        raise RuntimeError("研究设备尚未完成开机")


def verify_apk(path):
    path = Path(path)
    if path.suffix.lower() != ".apk" or path.is_symlink() or not path.is_file():
        raise RuntimeError("研究 VPN 需要普通 APK 文件")
    return verify_apk_content(path)


def verify_apk_content(path):
    path = Path(path)
    if path.is_symlink() or not path.is_file():
        raise RuntimeError("研究 VPN 需要普通安装包文件")
    if path.stat().st_size != APK_BYTES:
        raise RuntimeError("研究 VPN 安装包大小或 SHA-256 不符")
    with path.open("rb") as source:
        digest = hashlib.file_digest(source, "sha256").hexdigest()
    if digest != APK_SHA256:
        raise RuntimeError("研究 VPN 安装包大小或 SHA-256 不符")
    return path


class ResearchHTTPS(urllib.request.HTTPSHandler):
    """每个 HTTPS 请求（含重定向）均通过固定 CONNECT，忽略环境代理及 bypass。"""
    def https_open(self, request):
        def connection(host, **kwargs):
            conn = http.client.HTTPSConnection("127.0.0.1", 17897, **kwargs)
            conn.set_tunnel(host)
            return conn
        return self.do_open(connection, request, context=self._context)


class HTTPSOnlyRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        try:
            target = urlsplit(newurl)
            allowed = (target.scheme == "https" and target.hostname in {
                "github.com", "release-assets.githubusercontent.com", "objects.githubusercontent.com"}
                and target.port in {None, 443} and target.username is None and target.password is None)
        except ValueError:
            allowed = False
        if not allowed:
            raise RuntimeError("研究安装包重定向要求 GitHub 官方资产 HTTPS 地址、443 端口且无用户信息")
        return super().redirect_request(req, fp, code, msg, headers, newurl)


def obtain_apk(runtime, apk_path=None):
    if apk_path is not None:
        return verify_apk(apk_path)
    directory = runtime.root / "downloads"
    directory.mkdir(parents=True, exist_ok=True)
    target = directory / (APK_SHA256 + ".apk")
    if target.exists():
        return verify_apk(target)
    partial = directory / ("cmfa-" + str(uuid.uuid4()) + ".part")
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), ResearchHTTPS(), HTTPSOnlyRedirect())
    with opener.open(APK_URL, timeout=60) as response, partial.open("xb") as output:
        if response.geturl().split(":", 1)[0] != "https":
            raise RuntimeError("研究安装包响应不是 HTTPS")
        total = 0
        while chunk := response.read(1024 * 1024):
            total += len(chunk)
            if total > APK_BYTES:
                raise RuntimeError("研究安装包超过已核验尺寸，保留部分下载")
            output.write(chunk)
    verify_apk_content(partial)
    os.replace(partial, target)
    return target


def ui_process(runtime, reuse):
    # 独立进程避免 u2/adbutils 缓存或环境变量污染其他设备控制任务。
    env = runtime.env.copy()
    for key in ("http_proxy", "https_proxy", "all_proxy", "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY"):
        env.pop(key, None)
    env.update(NO_PROXY="127.0.0.1,localhost,::1", no_proxy="127.0.0.1,localhost,::1")
    env.update({"ANDROID_SERIAL": runtime.device["serial"],
                "ANDROID_ADB_SERVER_PORT": str(runtime.device["adbPort"]),
                "ADB_SERVER_SOCKET": "tcp:127.0.0.1:" + str(runtime.device["adbPort"])})
    result = subprocess.run([sys.executable, str(Path(__file__).resolve()), "--ui", str(runtime.root),
                             "--reuse" if reuse else "--import-profile"], env=env,
                            capture_output=True, text=True, timeout=240)
    if result.returncode:
        (runtime.root / "research-ui-error.log").write_text(result.stderr[-24000:])
        detail = result.stderr.strip().splitlines()
        raise RuntimeError("研究 VPN 界面准备失败：" + (detail[-1][:300] if detail else "界面进程未返回原因"))
    try:
        state = json.loads(result.stdout.strip().splitlines()[-1])
    except (ValueError, IndexError) as error:
        raise RuntimeError("研究 VPN 界面返回无效结果") from error
    if state != {"running": True, "profile": "研究入口", "u2Version": U2_VERSION}:
        raise RuntimeError("研究 VPN 界面未确认运行与配置激活")
    return state


def require_user_zero(runtime):
    if checked(runtime, "shell", "am", "get-current-user") != "0":
        raise RuntimeError("研究准备当前只支持独立研究用户 0")


def secure_get(runtime, key):
    return checked(runtime, "shell", "settings", "--user", "0", "get", "secure", key)


def verify_installed_apk(runtime):
    paths = checked(runtime, "shell", "pm", "path", PACKAGE).splitlines()
    if len(paths) != 1 or not paths[0].startswith("package:"):
        raise RuntimeError("研究 VPN 已安装 APK 路径不唯一")
    apk = paths[0].removeprefix("package:")
    if (not re.fullmatch(r"/data/app/(?:[A-Za-z0-9_+=.~\-]+/)+[A-Za-z0-9_+=.~\-]+\.apk", apk)
            or any(part in {".", ".."} for part in apk.split("/"))):
        raise RuntimeError("研究 VPN 已安装 APK 路径不受支持")
    # Installed APK hashing can exceed the short control-command timeout on cold boot.
    digest = checked(runtime, "shell", "sha256sum", apk, timeout=90).split()
    if not digest or digest[0] != APK_SHA256:
        raise RuntimeError("研究 VPN 已安装 APK SHA-256 不符")


def vpn_user_zero_block(dump):
    section = re.search(r"(?m)^VPNs:\s*\n", dump)
    if not section:
        return ""
    rows = dump[section.end():].splitlines()
    selected, block = False, []
    for row in rows:
        if row and not row[0].isspace():
            break
        user = re.match(r"^  (\d+):", row)
        if user:
            if selected:
                break
            selected = user[1] == "0"
        if selected:
            block.append(row)
    return "\n".join(block)


def covers_user_zero_uids(block):
    match = re.search(r"\bUids:\s*<\{([0-9,\s-]+)\}>", block)
    if not match:
        return False
    ranges = []
    for value in match[1].split(","):
        pair = re.fullmatch(r"\s*(\d+)(?:-(\d+))?\s*", value)
        if not pair:
            return False
        start, end = int(pair[1]), int(pair[2] or pair[1])
        if end < start:
            return False
        ranges.append((start, end))
    covered = 0
    for start, end in sorted(ranges):
        if start > covered:
            break
        covered = max(covered, end + 1)
    return covered >= 100000


def vpn_state(runtime):
    require_user_zero(runtime)
    app = secure_get(runtime, "always_on_vpn_app")
    lockdown = secure_get(runtime, "always_on_vpn_lockdown")
    whitelist = secure_get(runtime, "always_on_vpn_lockdown_whitelist")
    dump = checked(runtime, "shell", "dumpsys", "vpn_management")
    block = vpn_user_zero_block(dump)
    active = re.search(r"(?m)^    Active package name:\s*" + re.escape(PACKAGE) + r"\s*$", block)
    # 框架事件明确以最近在前排列，读取本用户块的第一个 Mode changed。
    mode = re.search(r"Mode changed:\s*lockdown=(true|false)\s+alwaysOn=(true|false)\b", block)
    direct_lockdown = re.search(r"(?m)^    mLockdown\s*[:=]\s*(true|false)\s*$", block)
    direct_always_on = re.search(r"(?m)^    mAlwaysOn\s*[:=]\s*(true|false)\s*$", block)
    lock_value = direct_lockdown[1] if direct_lockdown else mode[1] if mode else None
    always_value = direct_always_on[1] if direct_always_on else mode[2] if mode else None
    valid = (app == PACKAGE and lockdown == "1" and bool(active) and
             whitelist in {"", "null"} and lock_value == "true" and always_value == "true" and
             bool(re.search(r"(?m)^    Active vpn type:\s*1\s*$", block)) and
             bool(re.search(r"\bbypassable=false\b", block)) and covers_user_zero_uids(block))
    if not valid:
        raise RuntimeError("VPN 框架未确认研究应用、type 1、始终开启与断线阻断")
    return {"alwaysOn": True, "lockdown": True, "type": 1, "package": PACKAGE}


def start_vpn_service(runtime):
    checked(runtime, "shell", "am", "start", "-W", "-n",
            PACKAGE + "/com.github.kr328.clash.ExternalControlActivity", "-a", PACKAGE + ".action.START_CLASH")
    for _ in range(20):
        try:
            return vpn_state(runtime)
        except RuntimeError:
            time.sleep(1)
    raise RuntimeError("官方启动入口未恢复受保护的研究 VPN")


def prepare(runtime, apk_path=None):
    require_protected(runtime)
    require_user_zero(runtime)
    receipt_file = runtime.root / "research-setup.json"
    receipt = json.loads(receipt_file.read_text()) if receipt_file.exists() else {}
    imported_file = runtime.root / "research-import.json"
    imported = json.loads(imported_file.read_text()) if imported_file.exists() else {}
    android_id = secure_get(runtime, "android_id")
    if not re.fullmatch(r"[0-9a-fA-F]{16}", android_id):
        raise RuntimeError("研究设备标识未就绪")
    identity = hashlib.sha256(android_id.encode()).hexdigest()
    package = checked(runtime, "shell", "dumpsys", "package", PACKAGE)
    if not re.search(r"versionCode=" + VERSION_CODE + r"\b", package):
        apk = obtain_apk(runtime, apk_path)
        installed = checked(runtime, "install", "-r", str(apk), timeout=120)
        if "Success" not in installed:
            raise RuntimeError("研究 VPN 安装未确认成功")
        package = checked(runtime, "shell", "dumpsys", "package", PACKAGE)
    elif apk_path is not None:
        verify_apk(apk_path)
    if not re.search(r"versionCode=" + VERSION_CODE + r"\b", package) or not re.search(r"versionName=" + re.escape(VERSION) + r"(?:\s|$)", package):
        raise RuntimeError("研究 VPN 安装版本不符")
    verify_installed_apk(runtime)
    template = runtime.root / "research-host.yaml"
    template.write_text(TEMPLATE)
    checked(runtime, "push", str(template), GUEST_TEMPLATE)
    remote_hash = checked(runtime, "shell", "sha256sum", GUEST_TEMPLATE).split()
    if not remote_hash or remote_hash[0] != TEMPLATE_SHA256:
        raise RuntimeError("研究模板传入手机后 SHA-256 不符")
    checked(runtime, "shell", "settings", "put", "global", "http_proxy", ":0")
    checked(runtime, "shell", "settings", "put", "global", "captive_portal_mode", "0")
    for key, expected in (("http_proxy", ":0"), ("captive_portal_mode", "0")):
        if checked(runtime, "shell", "settings", "get", "global", key) != expected:
            raise RuntimeError("研究设备网络设置回读不符：" + key)
    checked(runtime, "shell", "svc", "wifi", "enable")
    wifi = checked(runtime, "shell", "cmd", "wifi", "status")
    if not (re.search(r'SSID:\s*"?AndroidWifi"?(?:[,\s]|$)', wifi) and "00:13:10:85:fe:01" in wifi.lower()):
        # Android 开机标记可能先于虚拟 AP 扫描就绪，有限等待同一个内置网络。
        for _ in range(20):
            scans = checked(runtime, "shell", "cmd", "wifi", "list-scan-results")
            if re.search(r"00:13:10:85:fe:01[^\n]*\bAndroidWifi\b", scans, re.I):
                break
            time.sleep(1)
        else:
            (runtime.root / "research-wifi-error.log").write_text(wifi + "\n" + scans)
            raise RuntimeError("未识别模拟器内置 AndroidWifi，未连接其他网络")
        checked(runtime, "shell", "cmd", "wifi", "connect-network", "AndroidWifi", "open")
        for _ in range(12):
            wifi = checked(runtime, "shell", "cmd", "wifi", "status")
            if re.search(r'SSID:\s*"?AndroidWifi"?(?:[,\s]|$)', wifi) and "00:13:10:85:fe:01" in wifi.lower():
                break
            time.sleep(1)
        else:
            raise RuntimeError("模拟器内置 Wi-Fi 未连接")
    def belongs(record, status):
        return (record.get("schema") == 1 and record.get("status") == status and
                record.get("templateSha256") == TEMPLATE_SHA256 and record.get("apkSha256") == APK_SHA256 and
                record.get("serial") == runtime.device["serial"] and record.get("deviceIdentitySha256") == identity)
    prepared = belongs(receipt, "prepared")
    reuse = prepared or belongs(imported, "imported")
    ui = None
    if reuse:
        try:
            vpn_state(runtime)
            ui = {"frameworkRunning": True, "profileReadback": "not_performed",
                  "templateSource": "trusted_setup_receipt" if prepared else "trusted_import_receipt"}
        except RuntimeError:
            try:
                start_vpn_service(runtime)
                ui = {"frameworkRunning": True, "profileReadback": "not_performed",
                      "templateSource": "trusted_setup_receipt" if prepared else "trusted_import_receipt"}
            except RuntimeError:
                pass
    if ui is None:
        ui = ui_process(runtime, reuse)
        checkpoint = {"schema": 1, "status": "imported", "serial": runtime.device["serial"],
                      "deviceIdentitySha256": identity, "apkSha256": APK_SHA256,
                      "templateSha256": TEMPLATE_SHA256, "ui": ui, "networkAcceptance": "not_performed"}
        pending = runtime.root / ("research-import-" + uuid.uuid4().hex + ".json")
        pending.write_text(json.dumps(checkpoint, ensure_ascii=False, indent=2) + "\n")
        os.replace(pending, imported_file)
    old_app = secure_get(runtime, "always_on_vpn_app")
    old_lock = secure_get(runtime, "always_on_vpn_lockdown")
    old_whitelist = secure_get(runtime, "always_on_vpn_lockdown_whitelist")
    if old_app != PACKAGE or old_lock != "1" or old_whitelist not in {"", "null"}:
        previous_boot = checked(runtime, "shell", "cat", "/proc/sys/kernel/random/boot_id")
        if not previous_boot:
            raise RuntimeError("无法核对重启前设备启动标识")
        checked(runtime, "shell", "settings", "--user", "0", "put", "secure", "always_on_vpn_app", PACKAGE)
        checked(runtime, "shell", "settings", "--user", "0", "put", "secure", "always_on_vpn_lockdown", "1")
        if old_whitelist not in {"", "null"}:
            checked(runtime, "shell", "settings", "--user", "0", "delete", "secure", "always_on_vpn_lockdown_whitelist")
        # SettingsProvider 异步保存设置（最大调度延迟 2 秒），给写盘留时间并回读后再正常重启。
        time.sleep(2.2)
        if (secure_get(runtime, "always_on_vpn_app") != PACKAGE or
                secure_get(runtime, "always_on_vpn_lockdown") != "1" or
                secure_get(runtime, "always_on_vpn_lockdown_whitelist") not in {"", "null"}):
            raise RuntimeError("始终 VPN 与断线阻断设置写入后回读不符，未重启")
        checked(runtime, "shell", "sync")
        checked(runtime, "reboot")
        deadline = time.monotonic() + 150
        while time.monotonic() < deadline:
            # adb 在重启期间会短暂不可用；只忽略命令传输超时，配置/归属异常继续抛出。
            try:
                boot = runtime.adb_run("shell", "cat", "/proc/sys/kernel/random/boot_id")
                changed = boot.returncode == 0 and boot.stdout.decode().strip() not in {"", previous_boot}
                if changed and runtime.status().get("state") == "ready":
                    break
            except subprocess.TimeoutExpired:
                pass
            time.sleep(2)
        else:
            raise RuntimeError("VPN 框架重启后设备未就绪")
        require_protected(runtime)
        # 始终 VPN 通常已由系统自动恢复，先核对框架；不必再次打开配置界面。
        try:
            vpn_state(runtime)
        except RuntimeError:
            try:
                start_vpn_service(runtime)
            except RuntimeError:
                ui = ui_process(runtime, True)
    framework = vpn_state(runtime)
    result = {"schema": 1, "serial": runtime.device["serial"], "status": "prepared",
              "deviceIdentitySha256": identity,
              "apkVersion": VERSION, "apkSha256": APK_SHA256, "templateSha256": TEMPLATE_SHA256,
              "ui": ui, "vpn": framework, "networkAcceptance": "not_performed"}
    temporary = runtime.root / ("research-setup-" + str(uuid.uuid4()) + ".json")
    temporary.write_text(json.dumps(result, ensure_ascii=False, indent=2) + "\n")
    os.replace(temporary, receipt_file)
    return result


def wait(d, **selector):
    item = d(**selector)
    if not item.wait(timeout=30):
        raise RuntimeError("研究 VPN 未出现预期控件：" + str(selector) + "，当前页面 " + str(d.app_current()))
    return item


def tap(d, **selector):
    # Android 页面切换可使已找到的控件失效；该异常发生在取坐标阶段，尚未发送点击。
    for attempt in range(2):
        try:
            wait(d, **selector).click()
            return
        except Exception as error:
            if attempt or "StaleObjectException" not in str(error):
                raise
            time.sleep(0.4)


def wait_saved_profile_list(d):
    import xml.etree.ElementTree as ET
    deadline = time.monotonic() + 60
    reopened = False
    while time.monotonic() < deadline:
        nodes = list(ET.fromstring(d.dump_hierarchy()).iter("node"))
        for node in nodes:
            if node.get("resource-id", "").endswith(":id/snackbar_text"):
                raise RuntimeError("研究模板保存失败：" + node.get("text", "")[:240])
            if node.get("resource-id") == "android:id/alertTitle" and "没有响应" in node.get("text", ""):
                raise RuntimeError("研究手机系统界面无响应，请更换干净设备")
        if any(node.get("resource-id") == PACKAGE + ":id/add_view" for node in nodes):
            return
        texts = {node.get("text") for node in nodes}
        if not reopened and "配置" in texts and texts & {"已停止", "运行中"}:
            tap(d, text="配置")
            reopened = True
        time.sleep(0.5)
    raise RuntimeError("研究模板保存未确认，当前页面 " + str(d.app_current()))


def confirm_vpn_request(d):
    deadline = time.monotonic() + 30
    while time.monotonic() < deadline:
        current = d.app_current()
        if current.get("package") == "com.android.vpndialogs" and current.get("activity") in {
                ".ConfirmDialog", "com.android.vpndialogs.ConfirmDialog"}:
            wait(d, resourceId="com.android.vpndialogs:id/warning", textContains="Clash Meta for Android")
            tap(d, resourceId="android:id/button1", textMatches=r"确定|确认|允许|OK")
            return
        if d(text="运行中").exists:
            return
        time.sleep(0.5)
    raise RuntimeError("研究 VPN 连接请求未就绪，未确认其他弹窗")


def ui_prepare(d, reuse):
    d.settings["operation_delay"] = (0, 0.4)
    if d.app_current().get("package") == "com.android.vpndialogs":
        confirm_vpn_request(d)
    opened = d.shell(["am", "start", "-W", "-n", PACKAGE + "/com.github.kr328.clash.MainActivityAlias"], timeout=40)
    if opened.exit_code != 0 or "Error:" in opened.output:
        raise RuntimeError("研究 VPN 主界面启动失败")
    for suffix in ("permission_deny_button", "permission_deny_and_dont_ask_again_button"):
        permission = d(resourceId="com.android.permissioncontroller:id/" + suffix)
        if permission.wait(timeout=1):
            permission.click()
    tap(d, text="配置")
    wait(d, resourceId=PACKAGE + ":id/add_view")
    profile = d(text="研究入口")
    if profile.count > 1:
        raise RuntimeError("存在多个同名研究入口，保留现场")
    if profile.exists:
        if not reuse:
            raise RuntimeError("研究入口缺少可信准备回执，无法确认模板一致，保留现场")
        tap(d, text="研究入口")
    elif reuse:
        raise RuntimeError("已有准备回执但研究入口缺失，保留现场")
    else:
        # 固定版本官方 ExternalControlActivity 支持 type=file 与 name；创建后仍走正常文件导入和保存。
        uri = "clashmeta://install-config?" + urlencode({"url": "", "type": "file", "name": "研究入口"})
        created = d.shell(["am", "start", "-W", "-a", "android.intent.action.VIEW", "-d", uri,
                           "-n", PACKAGE + "/com.github.kr328.clash.ExternalControlActivity"], timeout=40)
        if created.exit_code != 0 or "Error:" in created.output:
            raise RuntimeError("研究入口未通过官方导入入口创建")
        tap(d, text="浏览文件")
        wait(d, text="配置文件.yaml")
        tap(d, resourceId=PACKAGE + ":id/menu_view")
        tap(d, text="导入")
        # 系统选择器通常已在下载目录；按实际页面导航，避免覆盖同一屏上的文件。
        if not d(text="research-host.yaml").wait(timeout=5):
            tap(d, description="显示根目录")
            tap(d, text="下载")
        tap(d, text="research-host.yaml")
        # 多文件选择器先选中文件，再由「选择」提交；本轮只选择这一份固定模板。
        if d(resourceId="com.google.android.documentsui:id/action_menu_select").wait(timeout=3):
            tap(d, resourceId="com.google.android.documentsui:id/action_menu_select", text="选择")
        wait(d, textMatches=rf"{len(TEMPLATE.encode())}\s*Bytes")
        tap(d, resourceId=PACKAGE + ":id/activity_bar_close_view")
        wait(d, text="研究入口")
        tap(d, description="保存")
        # 属性页也有同名字段，必须先确认回到配置列表再选中。
        wait_saved_profile_list(d)
        saved = wait(d, text="研究入口")
        if saved.count != 1:
            raise RuntimeError("保存后研究入口不唯一，保留现场")
        tap(d, text="研究入口")
    tap(d, resourceId=PACKAGE + ":id/activity_bar_close_view")
    stopped = d(text="已停止")
    if stopped.wait(timeout=2):
        stopped.click()
        confirm_vpn_request(d)
    wait(d, text="运行中")
    wait(d, textMatches=r"研究入口\s*已激活")
    return {"running": True, "profile": "研究入口", "u2Version": U2_VERSION}


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--ui", required=True)
    parser.add_argument("--reuse", action="store_true")
    parser.add_argument("--import-profile", action="store_true")
    args = parser.parse_args()
    from importlib.metadata import version
    if version("uiautomator2") != U2_VERSION:
        raise RuntimeError("研究 UI 需要 uiautomator2 " + U2_VERSION)
    from runtime import Runtime
    runtime = Runtime(args.ui)
    require_protected(runtime)
    require_user_zero(runtime)
    import uiautomator2 as u2
    print(json.dumps(ui_prepare(u2.connect(runtime.device["serial"]), args.reuse), ensure_ascii=False))


if __name__ == "__main__":
    main()
