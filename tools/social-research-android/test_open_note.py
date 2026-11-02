import json
from pathlib import Path
from tempfile import TemporaryDirectory
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch
from contextlib import contextmanager
import open_note as module

PACKAGE = "com.xingin.xhs"
POST_ID = "a" * 24
DETAIL = {"package": PACKAGE, "activity": "com.xingin.matrix.notedetail.NoteDetailActivity"}


def node(text="", **attrs):
    values = {"package": PACKAGE, "text": text, "bounds": "[0,0][100,100]", **attrs}
    from xml.sax.saxutils import quoteattr
    return "<node " + " ".join(key + "=" + quoteattr(value) for key, value in values.items()) + "/>"


def xml(*nodes):
    return "<hierarchy>" + "".join(nodes) + "</hierarchy>"


VISIBLE = xml(node("测试作者", **{"resource-id": PACKAGE + ":id/nickNameTV"}), node("正文"), node(**{"content-desc": "评论 3"}))
LOGIN = xml('<node package="' + PACKAGE + '" resource-id="login_dialog">' + node("请输入手机号") +
            node(**{"content-desc": "关闭", "clickable": "true"}) + "</node>")
ANR = xml(node("小红书没有响应", package="android", **{"resource-id": "android:id/alertTitle"}),
          node("关闭应用", package="android", **{"resource-id": "android:id/aerr_close", "clickable": "true"}),
          node("等待", package="android", **{"resource-id": "android:id/aerr_wait", "clickable": "true"}))


class OpenNoteTests(unittest.TestCase):
    def test_canonical_uri_rejects_urls_queries_and_other_ids(self):
        self.assertEqual(module.note_uri(POST_ID), "https://www.xiaohongshu.com/explore/" + POST_ID)
        for invalid in [POST_ID.upper(), POST_ID + "?xsec_token=x", "../" + POST_ID, "https://example.com", "a" * 23, "g" * 24, None]:
            # Numeric-only IDs are valid, but this fixture deliberately contains alphabetic hex.
            if invalid == POST_ID:
                continue
            with self.assertRaises(ValueError):
                module.note_uri(invalid)

    def test_visible_is_ui_only_and_loading_or_foreign_app_blocked(self):
        state = module.ui_state(VISIBLE, DETAIL, PACKAGE)
        self.assertEqual(state["status"], "visible")
        self.assertEqual(state["visibleTexts"], ["测试作者", "正文", "评论 3"])
        self.assertEqual(module.ui_state(xml(node("加载失败")), DETAIL, PACKAGE)["status"], "blocked")
        self.assertEqual(module.ui_state(VISIBLE, {**DETAIL, "package": "other"}, PACKAGE)["status"], "blocked")
        self.assertEqual(module.ui_state(xml(node("Follow")), DETAIL, PACKAGE)["status"], "blocked")

    def test_system_anr_blocks_even_when_detail_is_visible_and_never_clicks(self):
        state = module.ui_state(ANR.replace("</hierarchy>", VISIBLE.removeprefix("<hierarchy>")), DETAIL, PACKAGE)
        self.assertEqual(state["status"], "blocked")
        self.assertEqual(state["reason"], "小红书没有响应，已停止，等待人工处理")
        self.assertIsNone(state["close"])
        # A quoted title in App content is not a system ANR dialog.
        self.assertEqual(module.ui_state(ANR.replace('package="android"', 'package="' + PACKAGE + '"'), DETAIL, PACKAGE)["reason"], "作品界面未确认")
        router = {"package": PACKAGE, "activity": ".routers.RouterPageActivity"}
        report, device, _, _ = self.run_fake([xml(), ANR], activities=[router, {"package": "android", "activity": ".AppErrorDialog"}])
        self.assertEqual(report["reason"], state["reason"])
        self.assertEqual(report["status"], "blocked")
        self.assertEqual(device.elapsed, .5)
        device.shell.assert_called_once()
        device.click.assert_not_called()
        device.app_stop.assert_not_called()
        device.press.assert_not_called()

    def test_only_identified_login_dialog_exact_close_can_be_clicked(self):
        self.assertEqual(module.ui_state(LOGIN, DETAIL, PACKAGE)["close"], (50, 50))
        for label in ["登录", "同意", "允许", "登录并关闭"]:
            ambiguous = xml('<node package="' + PACKAGE + '" resource-id="login_dialog">' + node("请输入手机号") +
                            node(label, **{"resource-id": "login_close", "clickable": "true"}) + "</node>")
            self.assertIsNone(module.ui_state(ambiguous, DETAIL, PACKAGE)["close"])
        unknown = xml(node("请输入手机号"), node("关闭", clickable="true"))
        self.assertIsNone(module.ui_state(unknown, DETAIL, PACKAGE)["close"])
        security = LOGIN.replace("请输入手机号", "安全验证")
        self.assertIsNone(module.ui_state(security, DETAIL, PACKAGE)["close"])
        permission = xml(node("允许", package="com.android.permissioncontroller"))
        state = module.ui_state(permission, DETAIL, PACKAGE)
        self.assertEqual(state["status"], "blocked")
        self.assertIsNone(state["close"])

    def run_fake(self, screens, state="ready", package=PACKAGE, activities=None):
        temporary = TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        directory = Path(temporary.name)
        runtime = SimpleNamespace(status=lambda: {"state": state}, package_for=lambda _: package, env={}, device={"serial": "fake-only"})
        device = Mock()
        device.shell.return_value = SimpleNamespace(exit_code=0, output="Success")
        if activities is None:
            device.app_current.return_value = DETAIL
        else:
            device.app_current.side_effect = activities
        device.dump_hierarchy.side_effect = screens
        device.screenshot.side_effect = lambda path: Path(path).write_bytes(b"fake-image")
        report = {"status": "failed", "screens": [], "activity": "", "visibleTexts": []}
        connect = Mock(return_value=device)
        elapsed = [0]

        def delay(seconds):
            elapsed[0] += seconds

        with patch.object(module, "current_app", side_effect=lambda d: d.app_current()):
            module.open_locked(SimpleNamespace(post_id=POST_ID), runtime, directory, report, connect=connect, delay=delay, now=lambda: elapsed[0])
        device.elapsed = elapsed[0]
        return report, device, connect, directory

    def test_real_foreground_reader_ignores_stale_background_task(self):
        runtime = SimpleNamespace(status=lambda: {"state": "ready"}, package_for=lambda _: PACKAGE,
                                  env={}, device={"serial": "fake-only"})
        device = Mock()
        device.shell.return_value = SimpleNamespace(exit_code=0, output=(
            "topResumedActivity=ActivityRecord{abc u0 " + PACKAGE + "/" + DETAIL["activity"] + " t85}"))
        device.app_current.return_value = {"package": "com.ss.android.ugc.aweme", "activity": "SearchResultActivity"}
        device.dump_hierarchy.return_value = VISIBLE
        report = {"status": "failed", "screens": []}
        with TemporaryDirectory() as temporary:
            module.open_locked(SimpleNamespace(post_id=POST_ID), runtime, Path(temporary), report,
                               connect=lambda _: device)
        self.assertEqual(report["status"], "visible")
        self.assertEqual(report["activity"], DETAIL["activity"])
        device.app_current.assert_not_called()

    def test_view_intent_only_no_login_interaction_swipe_download_or_back(self):
        report, device, _, directory = self.run_fake([VISIBLE])
        self.assertEqual(report["status"], "visible")
        device.shell.assert_called_once_with(["am", "start", "-W", "-a", "android.intent.action.VIEW", "-d", module.note_uri(POST_ID), "-p", PACKAGE], timeout=40)
        device.click.assert_not_called()
        device.swipe.assert_not_called()
        device.press.assert_not_called()
        self.assertEqual(report["screens"], [{"xmlFile": "opened.xml", "pngFile": "opened.png"}])
        self.assertTrue((directory / "opened.xml").exists())

    def test_at_most_one_explicit_close_then_stop_even_when_login_remains(self):
        for screens, expected in [([LOGIN, VISIBLE], "visible"), ([LOGIN, LOGIN], "blocked")]:
            report, device, _, _ = self.run_fake(screens)
            self.assertEqual(report["status"], expected)
            device.click.assert_called_once_with(50, 50)
            device.press.assert_not_called()
            self.assertEqual(len(report["screens"]), 2)

    def test_unready_never_connects_or_starts_device(self):
        report, device, connect, _ = self.run_fake([], state="stopped")
        connect.assert_not_called()
        device.shell.assert_not_called()
        self.assertEqual(report["status"], "failed")
        self.assertIn("未就绪", report["reason"])

    def test_router_and_launcher_wait_without_repeating_view_intent(self):
        router = {"package": PACKAGE, "activity": ".routers.RouterPageActivity"}
        launcher = {"package": "com.android.launcher3", "activity": ".Launcher"}
        report, device, _, _ = self.run_fake([xml(), xml(), VISIBLE], activities=[router, launcher, DETAIL])
        self.assertEqual(report["status"], "visible")
        self.assertEqual(report["activity"], DETAIL["activity"])
        self.assertEqual(device.elapsed, 1)
        device.shell.assert_called_once()
        self.assertEqual(device.screenshot.call_count, 1)
        device.click.assert_not_called()

    def test_slow_cold_start_and_empty_detail_wait_until_content_ready(self):
        index = {"package": PACKAGE, "activity": "com.xingin.xhs.index.v2.IndexActivityV2"}
        router = {"package": PACKAGE, "activity": ".routers.RouterPageActivity"}
        report, device, _, _ = self.run_fake([xml()] * 22 + [VISIBLE], activities=[index] * 10 + [router] * 10 + [DETAIL] * 3)
        self.assertEqual(report["status"], "visible")
        self.assertEqual(device.elapsed, 11)
        device.shell.assert_called_once()
        device.click.assert_not_called()

    def test_router_timeout_is_blocked_even_with_detail_like_texts(self):
        router = {"package": PACKAGE, "activity": ".routers.RouterPageActivity"}
        report, device, _, _ = self.run_fake([VISIBLE] * 61, activities=[router] * 61)
        self.assertEqual(report["status"], "blocked")
        self.assertEqual(report["activity"], router["activity"])
        self.assertEqual(device.elapsed, 30)
        self.assertIn("超时", report["reason"])
        device.shell.assert_called_once()
        device.click.assert_not_called()
        device.press.assert_not_called()
        self.assertEqual(device.screenshot.call_count, 1)

    def test_empty_detail_is_bounded_and_not_reported_visible(self):
        report, device, _, _ = self.run_fake([xml()] * 61)
        self.assertEqual(report["status"], "blocked")
        self.assertEqual(device.elapsed, 30)
        self.assertIn("超时", report["reason"])
        device.shell.assert_called_once()

    def test_challenge_permission_and_network_failures_stop_during_routing(self):
        router = {"package": PACKAGE, "activity": ".routers.RouterPageActivity"}
        for screen, reason in [(xml(node("安全验证")), "安全验证"),
                               (xml(node("允许", package="com.android.permissioncontroller")), "权限"),
                               (xml(node("网络错误")), "加载失败")]:
            report, device, _, _ = self.run_fake([xml(), screen], activities=[router] * 2)
            self.assertEqual(report["status"], "blocked")
            self.assertIn(reason, report["reason"])
            self.assertEqual(device.elapsed, .5)
            device.shell.assert_called_once()
            device.click.assert_not_called()

    def test_closing_login_waits_for_content_without_second_view(self):
        report, device, _, _ = self.run_fake([LOGIN, xml(), VISIBLE])
        self.assertEqual(report["status"], "visible")
        device.click.assert_called_once_with(50, 50)
        device.shell.assert_called_once()
        self.assertEqual(device.elapsed, 1.5)

    def test_late_login_close_uses_remaining_budget_without_resetting_deadline(self):
        report, device, _, _ = self.run_fake([xml()] * 59 + [LOGIN, xml()])
        self.assertEqual(report["status"], "blocked")
        self.assertEqual(device.elapsed, 30)
        self.assertIn("超时", report["reason"])
        device.click.assert_called_once_with(50, 50)
        device.shell.assert_called_once()

    def test_overseas_login_without_close_stops_without_back_or_login(self):
        login = {"package": PACKAGE, "activity": "com.xingin.login.OverseasLoginActivity"}
        report, device, _, _ = self.run_fake([xml(node("手机号登录"), node("登录", clickable="true"))], activities=[login])
        self.assertEqual(report["status"], "blocked")
        self.assertEqual(device.elapsed, 0)
        device.click.assert_not_called()
        device.press.assert_not_called()

    def test_runtime_resolution_lock_and_whitelist_report(self):
        with TemporaryDirectory() as temporary:
            args = SimpleNamespace(runtime="root", post_id=POST_ID, output=temporary)
            runtime = Mock()
            entered = []

            @contextmanager
            def lease():
                entered.append(True)
                yield

            runtime.device_lease.side_effect = lease

            def run(_args, active, _directory, report):
                self.assertTrue(entered)
                self.assertIs(active, runtime)
                report.update(status="visible", visibleTexts=["正文"])

            with patch.object(module, "resolve_runtime", return_value="selected") as resolve, patch.object(module, "Runtime", return_value=runtime), patch.object(module, "open_locked", side_effect=run):
                report = module.open_note(args)
            resolve.assert_called_once_with("root", "xhs")
            self.assertEqual(set(report), {"source", "requestedPostId", "status", "observedAt", "activity", "visibleTexts", "screens"})
            self.assertEqual(json.loads((Path(temporary) / "report.json").read_text()), report)
            with self.assertRaises(RuntimeError):
                module.open_note(args)

    def test_lock_failure_never_enters_device_reader(self):
        with TemporaryDirectory() as temporary:
            runtime = Mock()
            runtime.device_lease.side_effect = RuntimeError("busy")
            with patch.object(module, "Runtime", return_value=runtime), patch.object(module, "resolve_runtime", return_value="selected"), patch.object(module, "open_locked") as read:
                report = module.open_note(SimpleNamespace(runtime="root", post_id=POST_ID, output=temporary))
            read.assert_not_called()
            self.assertEqual(report["status"], "failed")
            self.assertEqual(report["screens"], [])


if __name__ == "__main__":
    unittest.main()
