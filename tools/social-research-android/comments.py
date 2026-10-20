"""从已保存的 UI 树提取有明确结构的可见评论，不推断隐藏内容或平台 ID。"""
import hashlib
import json
import re
import xml.etree.ElementTree as ET


def extract_comments(xml, platform):
    root = ET.fromstring(xml)
    parents = {child: parent for parent in root.iter() for child in parent}
    package = "com.xingin.xhs" if platform == "xhs" else "com.ss.android.ugc.aweme.mobile"
    result = []

    def text(node):
        return node.get("text", "").strip()

    def visible(node):
        if node.get("package") != package:
            return False
        current = node
        while current is not None:
            if current.get("visible-to-user") == "false":
                return False
            current = parents.get(current)
        return True

    if platform == "douyin":
        # 官方 App 当前版本的评论容器；正文可能是图片，因此允许 text=None。
        containers = [n for n in root.iter("node") if visible(n)
                      and n.get("resource-id", "").endswith(":id/dg5")]
        for container in containers:
            nodes = [n for n in container.iter("node") if visible(n)]
            def field(suffix):
                return next((text(n) for n in nodes if n.get("resource-id", "").endswith(":id/" + suffix) and text(n)), None)
            author = field("title")
            if not author:
                continue
            body = field("content")
            likes = next((re.match(r"赞([^,]+),", n.get("content-desc", "")) for n in nodes
                          if re.match(r"赞([^,]+),", n.get("content-desc", ""))), None)
            result.append({"author": author, "text": body, "publishedLabel": field("cw8"),
                           "locationLabel": field("ctj"), "likesRaw": likes.group(1) if likes else None,
                           "contentState": "visible_text" if body else "nontext_or_unavailable",
                           "relation": "unknown", "bounds": container.get("bounds")})
    else:
        for footer in root.iter("node"):
            if not visible(footer) or not re.search(r"(?:\d+/\d+|\d+-\d+|ago|昨天|今天).*\bReply\b", text(footer)):
                continue
            footer_row = parents.get(footer)
            container = parents.get(footer_row)
            if container is None:
                continue
            children = list(container)
            if len(children) < 3 or children[0].get("class") != "android.widget.LinearLayout":
                continue
            authors = [text(n) for n in children[0].iter("node") if visible(n) and text(n)]
            bodies = [text(n) for n in children[1:] if n is not footer_row
                      and n.get("class") == "android.widget.TextView" and visible(n) and text(n)]
            if not authors or len(bodies) > 1:
                continue
            likes = [text(n) for n in footer_row.iter("node") if n is not footer and text(n).isdigit()]
            result.append({"author": authors[0], "text": bodies[0] if bodies else None,
                           "publishedLabel": text(footer).split(" Reply")[0], "locationLabel": None,
                           "likesRaw": likes[0] if len(likes) == 1 else None,
                           "contentState": "visible_text" if bodies else "nontext_or_unavailable",
                           "relation": "unknown", "bounds": container.get("bounds")})
    for row in result:
        row.update({"id": None, "identityStatus": "unverified_ui_comment", "complete": False})
        row["sampleKey"] = hashlib.sha256(json.dumps(
            [platform, row["author"], row["text"], row["publishedLabel"]],
            ensure_ascii=False).encode()).hexdigest()
    return result


def merge_comment_samples(screens):
    """仅合并同次读取的重叠屏幕样本；不声称是平台去重。"""
    merged = {}
    for screen in screens:
        for row in screen.get("commentSamples", []):
            key = row["sampleKey"]
            if key not in merged:
                merged[key] = {**row, "evidenceFiles": [], "occurrences": 0}
            merged[key]["occurrences"] += 1
            if screen["xmlFile"] not in merged[key]["evidenceFiles"]:
                merged[key]["evidenceFiles"].append(screen["xmlFile"])
    return list(merged.values())
