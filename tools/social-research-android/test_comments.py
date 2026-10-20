import unittest
from comments import extract_comments, merge_comment_samples


class CommentTests(unittest.TestCase):
    def test_douyin_keeps_nontext_unknown_and_no_platform_id(self):
        package = "com.ss.android.ugc.aweme.mobile"
        xml = f'''<hierarchy><node package="{package}" resource-id="{package}:id/dg5">
        <node package="{package}" resource-id="{package}:id/title" text="合成作者"/>
        <node package="{package}" resource-id="{package}:id/cw8" text="03-18"/>
        <node package="{package}" content-desc="赞2,未选中"/>
        </node></hierarchy>'''
        row = extract_comments(xml, "douyin")[0]
        self.assertIsNone(row["text"])
        self.assertIsNone(row["id"])
        self.assertEqual(row["contentState"], "nontext_or_unavailable")
        self.assertEqual(row["likesRaw"], "2")
        self.assertFalse(row["complete"])
        hidden = xml.replace('<hierarchy>', '<hierarchy visible-to-user="false">')
        self.assertEqual(extract_comments(hidden, "douyin"), [])

    def test_xhs_requires_comment_structure_and_preserves_date_label(self):
        p = "com.xingin.xhs"
        xml = f'''<hierarchy><node package="{p}" class="android.widget.LinearLayout">
        <node package="{p}" class="android.widget.LinearLayout"><node package="{p}" text="合成作者"/></node>
        <node package="{p}" class="android.widget.TextView" text="测试评论"/>
        <node package="{p}"><node package="{p}" text="9/8 Test Reply Translate"/></node>
        </node><node package="{p}" text="菜单 Reply"/></hierarchy>'''
        rows = extract_comments(xml, "xhs")
        self.assertEqual(len(rows), 1)
        self.assertEqual(rows[0]["text"], "测试评论")
        self.assertEqual(rows[0]["publishedLabel"], "9/8 Test")
        samples = merge_comment_samples([
            {"xmlFile": "a.xml", "commentSamples": rows}, {"xmlFile": "b.xml", "commentSamples": rows}])
        self.assertEqual(len(samples), 1)
        self.assertEqual(samples[0]["evidenceFiles"], ["a.xml", "b.xml"])
        self.assertEqual(samples[0]["occurrences"], 2)
        self.assertIsNone(samples[0]["id"])

    def test_unknown_layout_does_not_guess_comments(self):
        self.assertEqual(extract_comments('<hierarchy><node text="评论正文"/></hierarchy>', "xhs"), [])


if __name__ == "__main__":
    unittest.main()
