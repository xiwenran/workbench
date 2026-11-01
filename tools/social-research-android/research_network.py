"""研究入口固定走专用代理；日常 HTTPS 出口按系统代理或默认路由核验。"""
import fnmatch
import http.client
import ipaddress
import json
import hashlib
import os
from pathlib import Path
import re
import subprocess
import uuid
import sys
import time


def daily_proxy_port():
    result = subprocess.run(["/usr/sbin/scutil", "--proxy"], capture_output=True, text=True, check=True, timeout=5)
    values = dict(re.findall(r"^\s*(HTTPSEnable|HTTPSProxy|HTTPSPort|SOCKSEnable|ProxyAutoConfigEnable|ProxyAutoDiscoveryEnable)\s*:\s*(\S+)", result.stdout, re.M))
    if values.get("ProxyAutoConfigEnable") == "1" or values.get("ProxyAutoDiscoveryEnable") == "1":
        raise RuntimeError("日常网络启用了自动代理，当前无法准确复现出口路径")
    exceptions = re.search(r"ExceptionsList\s*:\s*<array>\s*\{(.*?)\}", result.stdout, re.S)
    if exceptions:
        patterns = re.findall(r"^\s*\d+\s*:\s*(\S+)\s*$", exceptions[1], re.M)
        host = "api.ipify.org"
        for pattern in patterns:
            pattern = pattern.lower().rstrip(".")
            if fnmatch.fnmatchcase(host, pattern) or (pattern.startswith(".") and host.endswith(pattern)):
                return None
    if values.get("HTTPSEnable") != "1":
        if values.get("SOCKSEnable") == "1":
            raise RuntimeError("日常网络仅启用了 SOCKS 代理，当前无法准确复现 HTTPS 出口路径")
        # 默认路由会自然经过已启用的 TUN；不读取 HTTP 代理或猜测代理端口。
        return None
    if values.get("HTTPSProxy", "").lower() not in {"127.0.0.1", "localhost", "::1"}:
        raise RuntimeError("日常 HTTPS 代理不是本机入口，无法核验研究出口")
    try:
        port = int(values.get("HTTPSPort", ""))
    except ValueError as error:
        raise RuntimeError("日常 HTTPS 代理端口无效") from error
    if not 1 <= port <= 65535 or port == 17897:
        raise RuntimeError("日常代理与研究入口配置冲突")
    return port


def public_ip(port):
    if port is None:
        connection = http.client.HTTPSConnection("api.ipify.org", 443, timeout=12)
    else:
        connection = http.client.HTTPSConnection("127.0.0.1", port, timeout=12)
        connection.set_tunnel("api.ipify.org", 443)
    try:
        connection.request("GET", "/?format=json&research=" + uuid.uuid4().hex)
        response = connection.getresponse()
        body = response.read(4097)
        if response.status != 200 or len(body) > 4096:
            raise RuntimeError("出口回显未返回有效响应")
        address = ipaddress.ip_address(json.loads(body)["ip"])
        if not address.is_global:
            raise RuntimeError("出口回显不是公网地址")
        return str(address)
    finally:
        connection.close()


def preflight():
    try:
        research = public_ip(17897)
        daily = public_ip(daily_proxy_port())
    except (OSError, ValueError, KeyError, http.client.HTTPException) as error:
        raise RuntimeError("无法确认研究专用出口，请检查电脑研究代理；未回退直连") from error
    if research == daily:
        raise RuntimeError("研究出口与日常代理相同，请先切换研究专用节点")
    return {"researchReachable": True, "differentFromDaily": True}


def verify_device(runtime):
    from research_setup import require_protected, vpn_state
    require_protected(runtime)
    vpn_state(runtime)
    env = runtime.env.copy()
    for key in ("http_proxy", "https_proxy", "all_proxy", "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY"):
        env.pop(key, None)
    env.update(ANDROID_ADB_SERVER_PORT=str(runtime.device["adbPort"]),
               ADB_SERVER_SOCKET="tcp:127.0.0.1:" + str(runtime.device["adbPort"]),
               NO_PROXY="127.0.0.1,localhost,::1", no_proxy="127.0.0.1,localhost,::1")
    result = subprocess.run([sys.executable, str(Path(__file__).resolve()), "--device-ip", str(runtime.root)],
                            capture_output=True, text=True, timeout=55, env=env)
    if result.returncode:
        raise RuntimeError("研究手机出口验证未通过，请检查手机网络与研究代理")
    guest = str(ipaddress.ip_address(json.loads(result.stdout.strip().splitlines()[-1])["ip"]))
    research, daily = public_ip(17897), public_ip(daily_proxy_port())
    if guest != research or guest == daily:
        raise RuntimeError("手机出口未与研究入口一致，或与日常代理相同")
    report = {"schema": 1, "pid": runtime.owned_process(), "passed": True, "checkedAt": time.time(),
              "policySha256": hashlib.sha256(runtime.network_policy().encode()).hexdigest(),
              "guestMatchesResearch": True, "differentFromDaily": True}
    pending = runtime.root / ("research-network-" + uuid.uuid4().hex + ".json")
    pending.write_text(json.dumps(report, indent=2) + "\n")
    os.replace(pending, runtime.root / "research-network-verification.json")
    return {"state": "ready", "networkState": "verified"}


def device_ip(root):
    import shlex
    import xml.etree.ElementTree as ET
    from runtime import Runtime
    from research_setup import require_protected
    runtime = Runtime(root)
    require_protected(runtime)
    import uiautomator2 as u2
    device = u2.connect(runtime.device["serial"])
    callback = "research_" + uuid.uuid4().hex
    url = "https://api.ipify.org/?format=jsonp&callback=" + callback
    opened = runtime.adb_run("shell", "am", "start", "-W", "-a", "android.intent.action.VIEW",
                             "-d", shlex.quote(url), "-p", "com.android.chrome")
    if opened.returncode:
        raise RuntimeError("无法打开研究手机的出口验证页面")
    time.sleep(3)
    deadline = time.monotonic() + 30
    while time.monotonic() < deadline:
        xml = device.dump_hierarchy()
        texts = "\n".join(node.get("text", "") for node in ET.fromstring(xml).iter("node"))
        address = parse_device_ip(texts, callback)
        if address:
            return {"ip": address}
        # 只处理 Chrome 的普通首次游客引导，保持无账号状态。
        for selector in ({"text": "在不登录的情况下使用"}, {"text": "不登录"},
                         {"text": "接受并继续"}, {"text": "不用了，谢谢"},
                         {"text": "Use without an account"}, {"text": "Accept & continue"}, {"text": "No thanks"}):
            item = device(**selector)
            if item.exists:
                item.click()
                break
        time.sleep(1)
    raise RuntimeError("研究手机未返回可核验的公网出口")


def parse_device_ip(text, callback):
    found = re.search(re.escape(callback) + r'\(\s*\{\s*"ip"\s*:\s*"([^"\s]+)"\s*\}\s*\)', text)
    return str(ipaddress.ip_address(found.group(1))) if found else None


if __name__ == "__main__":
    if len(sys.argv) != 3 or sys.argv[1] != "--device-ip":
        raise SystemExit("仅支持研究手机出口验证")
    print(json.dumps(device_ip(sys.argv[2])))
