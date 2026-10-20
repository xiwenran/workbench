import unittest
from collect_profile import visible_rows, access_state, card_rows, comments_button, comment_summary, profile_intent, reply_expander


class NativeReadTests(unittest.TestCase):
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
        self.assertEqual(profile_intent("xhs", "https://www.xiaohongshu.com/user/profile/" + "a"*24), "xhsdiscover://user/"+"a"*24)
        credential_url = "https://" + "synthetic-user" + ":" + "synthetic-password" + "@" + "v.douyin.com/x"
        for target in ["http://www.douyin.com/user/foo", "https://evil.example/profile", credential_url]:
            with self.assertRaises(ValueError):
                profile_intent("douyin", target)


if __name__ == "__main__":
    unittest.main()
