import unittest
from types import SimpleNamespace
from unittest.mock import patch
from collect_profile import current_app
from collect_profile import fresh_douyin_share, read_copied_share, refresh_initial_entries
from collect_profile import system_access_state
from collect_profile import visible_rows, access_state, card_rows, comments_button, comment_summary, profile_intent, reply_expander, detail_activity, xhs_content_missing, xhs_video_matches


class NativeReadTests(unittest.TestCase):
    def test_initial_pinned_refresh_updates_remaining_first_page_entries(self):
        entries = [(0, 0, {'description': 'old1'}), (0, 1, {'description': 'old2'}), (1, 0, {'description': 'next'})]
        iterator = iter(entries)
        next(iterator)
        refresh_initial_entries(entries, [{'description': 'pinned1'}, {'description': 'pinned2'}], 2)
        self.assertEqual(next(iterator), (0, 1, {'description': 'pinned2'}))
        self.assertEqual(next(iterator), (1, 0, {'description': 'next'}))

    def test_copied_link_requires_fresh_official_share(self):
        marker = 'research_fixture'
        self.assertIsNone(fresh_douyin_share(None, marker))
        self.assertIsNone(fresh_douyin_share(marker, marker))
        self.assertIsNone(fresh_douyin_share('https://v.douyin.com.example.org/wrong', marker))
        value = '作品 https://v.douyin.com/fixture/'
        self.assertEqual(fresh_douyin_share(value, marker), value)

    def test_paste_fallback_returns_to_detail_and_does_not_submit_search(self):
        class Field:
            def click(self, **kwargs): pass
            def wait(self, **kwargs): return True
            def clear_text(self): pass
            def get_text(self): return '作品 https://v.douyin.com/fixture/'
        class Device:
            clipboard = None
            def __call__(self, **kwargs): return Field()
            def shell(self, args):
                self.command = args
                return SimpleNamespace(exit_code=0)
            def press(self, key): self.key = key
        device = Device()
        detail = {'package': 'app', 'activity': 'DetailActivity'}
        with patch('collect_profile.current_app', return_value=detail), patch('collect_profile.time.sleep'):
            self.assertIn('v.douyin.com', read_copied_share(device, 'marker', 'app'))
        self.assertEqual(device.command, ['input', 'keyevent', '279'])
        self.assertEqual(device.key, 'back')
        with patch('collect_profile.current_app', side_effect=[detail] + [{'package': 'other', 'activity': 'Other'}] * 3), patch('collect_profile.time.sleep'):
            with self.assertRaisesRegex(RuntimeError, '未返回'):
                read_copied_share(device, 'marker', 'app')

    def test_android_15_foreground_overrides_stale_adbutils_result(self):
        class Device:
            def shell(self, args):
                return SimpleNamespace(exit_code=0, output="  topResumedActivity=ActivityRecord{abc u0 com.ss.android.ugc.aweme.mobile/com.ss.android.ugc.aweme.splash.SplashActivity t37}\n")
            def app_current(self):
                raise AssertionError("Must not read historical Chrome task")
        self.assertEqual(current_app(Device()), {
            "package": "com.ss.android.ugc.aweme.mobile",
            "activity": "com.ss.android.ugc.aweme.splash.SplashActivity"})

    def test_foreground_falls_back_only_when_new_marker_is_absent(self):
        class Device:
            def shell(self, args):
                return SimpleNamespace(exit_code=0, output="mResumedActivity: legacy")
            def app_current(self):
                return {"package": "legacy", "activity": "legacy.Main"}
        self.assertEqual(current_app(Device())["package"], "legacy")

    def test_foreground_shell_failure_is_not_hidden_by_fallback(self):
        class Device:
            def shell(self, args):
                return SimpleNamespace(exit_code=1, output="Permission denied")
        with self.assertRaisesRegex(RuntimeError, "前台应用"):
            current_app(Device())

    def test_system_anr_is_distinct_from_loading_or_login(self):
        self.assertEqual(system_access_state('<hierarchy><node package="android" resource-id="android:id/aerr_close" text="Close app" /></hierarchy>'), "app_not_responding")
        self.assertIsNone(system_access_state('<hierarchy><node package="com.xingin.xhs" text="Close app" /></hierarchy>'))

    def test_xhs_loading_shell_is_not_readable_content(self):
        rows = [{"text": text, "description": ""} for text in ["Follow", "Log in to discover more", "Log in"]]
        self.assertTrue(xhs_content_missing(rows, "detail"))
        self.assertTrue(xhs_content_missing(rows, "profile"))
        self.assertTrue(xhs_content_missing(rows + [{"text": "加载失败", "description": ""}], "detail"))
        loaded = rows + [{"text": "测试作者", "description": "", "resourceId": "com.xingin.xhs:id/nickNameTV"},
                         {"text": "", "description": "评论 5"}]
        self.assertFalse(xhs_content_missing(loaded, "detail"))

    def test_xhs_video_uses_its_real_activity_and_card_type(self):
        self.assertTrue(detail_activity("com.xingin.matrix.detail.activity.DetailFeedActivity", "xhs"))
        self.assertFalse(detail_activity("com.xingin.login.HalfWelcomeActivity", "xhs"))
        self.assertTrue(detail_activity("com.xingin.matrix.notedetail.NoteDetailActivity", "xhs"))
        row = {"text": "", "description": "视频,测试标题,来自测试作者", "bounds": [0, 0, 100, 100]}
        self.assertEqual(card_rows([row], "xhs"), [row])
        card = {"description": "视频,测试标题,来自测试作者,12赞，"}
        rows = [{"text": "测试标题", "description": ""}, {"text": "", "description": "Author测试作者"}]
        self.assertTrue(xhs_video_matches(card, rows))
        self.assertFalse(xhs_video_matches(card, [{"text": "下一条视频", "description": "Author测试作者"}]))
        self.assertEqual(access_state([{"text": "Loading failed, Please try again"}], "DetailFeedActivity"), "content_unavailable")

    def test_guest_footer_is_not_a_login_gate(self):
        self.assertEqual(access_state([{"text": "Log in to discover more"}], "NoteDetailActivity"), "visible")
        self.assertEqual(access_state([{"text": "登录看更多精彩评论"}], "DetailActivity"), "login_required")
        self.assertEqual(access_state([{"text": "安全验证"}], "WebActivity"), "verification_required")

    def test_system_text_and_invalid_geometry_are_excluded(self):
        xml = '''<hierarchy>
        <node package="app" text="正文" bounds="[0,10][100,100]"/>
        <node package="com.android.systemui" text="系统通知" bounds="[0,0][100,10]"/>
        <node package="app" text="隐藏文本" visible-to-user="false" bounds="[0,0][100,100]"/>
        <node package="app" text="无效" bounds="[0,0][0,0]"/>
        </hierarchy>'''
        self.assertEqual([r["text"] for r in visible_rows(xml, "app")], ["正文"])

    def test_card_and_comment_controls_do_not_match_write_actions(self):
        def row(desc):
            return {"text": "", "description": desc, "bounds": [0, 1, 100, 100]}
        rows = [row("点赞数9"), row("未点赞，喜欢9，按钮"), row("关注"), row("评论1，按钮"), row("回复")]
        self.assertEqual([r["description"] for r in card_rows(rows, "douyin")], ["点赞数9"])
        self.assertEqual(comments_button(rows, "douyin")["description"], "评论1，按钮")
        self.assertIsNone(comments_button([row("Comment Box"), row("回复")], "xhs"))
        self.assertEqual(comments_button([row("Comment Box"), row("Comment 5")], "xhs")["description"], "Comment 5")
        self.assertTrue(comment_summary([{"rows": [{"text": "5 Comments", "description": ""}]}])["viewConfirmed"])
        self.assertIsNone(reply_expander([{"text": "回复"}, {"text": "正文... 展开"}]))
        self.assertEqual(reply_expander([{"text": "展开2条回复"}])["text"], "展开2条回复")

    def test_bottom_does_not_imply_uncollapsed_or_complete_replies(self):
        result = comment_summary([{"rows": [{"text": "1条评论", "description": ""},
            {"text": "正文... 展开", "description": ""}, {"text": "暂时没有更多了", "description": ""}]}])
        self.assertTrue(result["viewConfirmed"])
        self.assertTrue(result["bottomObserved"])
        self.assertTrue(result["collapsedContentObserved"])
        self.assertFalse(result["repliesComplete"])

    def test_profile_inputs_are_restricted(self):
        account = 'MS4wLjABfixture_123'
        self.assertEqual(profile_intent('douyin', f'https://www.douyin.com/user/{account}'),
                         f'https://www.iesdouyin.com/share/user/{account}?sec_uid={account}')
        with self.assertRaisesRegex(ValueError, '不一致'):
            profile_intent('douyin', f'https://www.iesdouyin.com/share/user/{account}?sec_uid=MS4wLjABother')
        self.assertEqual(profile_intent("xhs", "https://www.xiaohongshu.com/user/profile/" + "a"*24), "xhsdiscover://user/"+"a"*24)
        credential_url = "https://" + "synthetic-user" + ":" + "synthetic-password" + "@" + "v.douyin.com/x"
        for target in ["http://www.douyin.com/user/foo", "https://evil.example/profile", credential_url]:
            with self.assertRaises(ValueError):
                profile_intent("douyin", target)


if __name__ == "__main__":
    unittest.main()
