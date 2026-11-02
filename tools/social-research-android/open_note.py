"""有界游客作品查看；只打开一屏，最多关闭一次明确的普通登录弹窗。"""
import argparse
from datetime import datetime, timezone
import json
import os
from pathlib import Path
import re
import time
import xml.etree.ElementTree as ET
from runtime import Runtime, resolve_runtime
from collect_profile import visible_rows, detail_activity, xhs_content_missing, current_app

CONTENT_WAIT_SECONDS = 30


def note_uri(post_id):
    if not isinstance(post_id, str) or not re.fullmatch(r"[a-f0-9]{24}", post_id):
        raise ValueError("作品编号必须为 24 位小写十六进制")
    return "https://www.xiaohongshu.com/explore/" + post_id


def ui_state(xml, current, package):
    root = ET.fromstring(xml)
    nodes = [n for n in root.iter("node") if n.get("visible-to-user") != "false"]
    texts = [n.get(key, "").strip() for n in nodes for key in ("text", "content-desc")]
    rows = visible_rows(xml, package)
    visible = list(dict.fromkeys(v for row in rows for v in (row["text"], row["description"]) if v))
    result = {"status": "blocked", "visibleTexts": visible, "reason": "作品界面未确认", "close": None}
    if any(re.search(r"验证码|安全验证|滑块验证|拖动.*(?:拼图|滑块)|captcha|security verification", t, re.I) for t in texts):
        result["reason"] = "出现验证码或安全验证，已停止"
        return result
    if any(n.get("package", "") in {"com.android.permissioncontroller", "com.google.android.permissioncontroller", "com.android.packageinstaller"} or
           n.get("resource-id", "").startswith("android:id/permission") for n in nodes):
        result["reason"] = "出现系统权限请求，等待人工处理"
        return result
    system_nodes = [n for n in nodes if n.get("package") == "android"]
    if (any(n.get("resource-id") == "android:id/alertTitle" and n.get("text", "").strip() == "小红书没有响应" for n in system_nodes)
            and {"android:id/aerr_close", "android:id/aerr_wait"}.issubset({n.get("resource-id") for n in system_nodes})):
        result["reason"] = "小红书没有响应，已停止，等待人工处理"
        return result
    if current.get("package") != package:
        result["reason"] = "当前前台不是已配置的小红书 App"
        return result
    activity = current.get("activity", "")
    login_marker = lambda n: bool(re.search(r"^(?:登录看更多.*|登录后.*|请输入手机号|手机号登录|验证并登录|登录小红书|Log in to discover more|Login to explore more|Sign in to.*)$", n.get("text", "").strip(), re.I))
    markers = [n for n in nodes if n.get("package") == package and login_marker(n)]
    login_activity = "login" in activity.lower() or "welcome" in activity.lower()
    if login_activity or markers:
        result["reason"] = "普通登录界面，未找到可确认的关闭控件"
        parents = {child: parent for parent in root.iter() for child in parent}
        scopes = []
        if login_activity and markers:
            scopes = [root]
        else:
            for marker in markers:
                parent = parents.get(marker)
                while parent is not None:
                    identity = parent.get("class", "") + " " + parent.get("resource-id", "")
                    if re.search(r"dialog|popup|login", identity, re.I):
                        scopes.append(parent)
                        break
                    parent = parents.get(parent)
        candidates = []
        for scope in scopes:
            for node in scope.iter("node"):
                if node.get("package") != package or node.get("visible-to-user") == "false" or node.get("enabled") == "false" or node.get("clickable") != "true":
                    continue
                text, desc = node.get("text", "").strip(), node.get("content-desc", "").strip()
                if re.search(r"登录|同意|允许|login|log in|agree|allow", text + " " + desc, re.I):
                    continue
                if not (text.lower() in {"关闭", "close"} or desc.lower() in {"关闭", "close"} or "close" in node.get("resource-id", "").lower()):
                    continue
                bounds = re.fullmatch(r"\[(\d+),(\d+)\]\[(\d+),(\d+)\]", node.get("bounds", ""))
                if bounds:
                    x1, y1, x2, y2 = map(int, bounds.groups())
                    if x2 > x1 and y2 > y1:
                        point = ((x1 + x2) // 2, (y1 + y2) // 2)
                        if point not in candidates:
                            candidates.append(point)
        if len(candidates) == 1:
            result["close"] = candidates[0]
        return result
    if any(re.search(r"加载失败|网络错误|内容不存在|暂时无法|无法查看|Loading failed|content cannot be displayed", t, re.I) for t in texts):
        result["reason"] = "作品加载失败或当前不可查看"
        return result
    if detail_activity(activity, "xhs") and not xhs_content_missing(rows, "detail"):
        result.update(status="visible", reason=None)
    return result


def open_locked(args, runtime, directory, report, connect=None, delay=time.sleep, now=time.monotonic):
    if runtime.status()["state"] != "ready":
        report["reason"] = "原生设备未就绪，请先通过环境管理启动"
        return
    package = runtime.package_for("xhs")
    if package != "com.xingin.xhs":
        raise RuntimeError("小红书包名不匹配")
    os.environ.update(runtime.env)
    if connect is None:
        import uiautomator2 as u2
        connect = u2.connect
    device = connect(runtime.device["serial"])
    result = device.shell(["am", "start", "-W", "-a", "android.intent.action.VIEW", "-d", note_uri(args.post_id), "-p", package], timeout=40)
    if result.exit_code != 0 or "Error:" in result.output:
        report["reason"] = "原生作品打开失败"
        return
    # One shared budget covers cold startup, routing and empty detail loading,
    # including loading after the single permitted login close. Never resend VIEW.
    deadline = now() + CONTENT_WAIT_SECONDS

    def wait_for_content():
        while True:
            current = current_app(device)
            hierarchy = device.dump_hierarchy()
            state = ui_state(hierarchy, current, package)
            terminal = state["status"] == "visible" or state["reason"] in {
                "普通登录界面，未找到可确认的关闭控件", "出现验证码或安全验证，已停止",
                "出现系统权限请求，等待人工处理", "作品加载失败或当前不可查看",
                "小红书没有响应，已停止，等待人工处理"}
            if terminal or now() >= deadline:
                return current, hierarchy
            delay(min(.5, max(0, deadline - now())))

    current, hierarchy = wait_for_content()

    def capture(stem, observed_current=None, observed_xml=None):
        current = observed_current if observed_current is not None else current_app(device)
        xml = observed_xml if observed_xml is not None else device.dump_hierarchy()
        (directory / (stem + ".xml")).write_text(xml, encoding="utf-8")
        device.screenshot(str(directory / (stem + ".png")))
        report["screens"].append({"xmlFile": stem + ".xml", "pngFile": stem + ".png"})
        report["activity"] = str(current.get("activity", ""))
        return ui_state(xml, current, package)

    state = capture("opened", current, hierarchy)
    if state["close"] is not None:
        # This is the only permitted input after VIEW: one explicit close in an identified login UI.
        device.click(*state["close"])
        delay(min(1, max(0, deadline - now())))
        current, hierarchy = wait_for_content()
        state = capture("opened-after-close", current, hierarchy)
    if now() >= deadline and state["reason"] in {"作品界面未确认", "当前前台不是已配置的小红书 App"}:
        state["reason"] = "等待作品内容就绪超时，作品界面未确认"
    report.update(status=state["status"], visibleTexts=state["visibleTexts"])
    if state["reason"]:
        report["reason"] = state["reason"]


def open_note(args):
    note_uri(args.post_id)
    directory = Path(args.output).expanduser().resolve()
    directory.mkdir(parents=True, exist_ok=True, mode=0o700)
    if any((directory / name).exists() for name in ("opened.xml", "opened.png", "opened-after-close.xml", "opened-after-close.png", "report.json")):
        raise RuntimeError("证据目录已有同名记录，请使用新的输出目录")
    report = {"source": "native-xhs", "requestedPostId": args.post_id, "status": "failed", "observedAt": "",
              "activity": "", "visibleTexts": [], "screens": []}
    failure_reason = "小红书运行环境无法读取，未连接设备"
    try:
        runtime = Runtime(resolve_runtime(args.runtime, "xhs"))
        failure_reason = "设备操作锁无法取得，未执行作品查看"
        with runtime.device_lease():
            failure_reason = "原生作品打开、界面读取或证据保存失败，请检查已有界面证据"
            open_locked(args, runtime, directory, report)
    except Exception:
        report.update(status="failed", reason=failure_reason)
    report["observedAt"] = datetime.now(timezone.utc).isoformat()
    (directory / "report.json").write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
    return report


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--runtime", required=True)
    parser.add_argument("--post-id", required=True)
    parser.add_argument("--output", required=True)
    args = parser.parse_args()
    report = open_note(args)
    print(json.dumps(report, ensure_ascii=False))
    return 0 if report["status"] == "visible" else 2


if __name__ == "__main__":
    raise SystemExit(main())
