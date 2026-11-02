"""有界原生主页读取：只读可见卡片、详情及评论屏，不依赖分享，不登录。"""
import argparse
from datetime import datetime, timezone
import hashlib
import json
import os
from pathlib import Path
import re
import time
from urllib.parse import parse_qs, urlsplit, urlunsplit
import uuid
import xml.etree.ElementTree as ET
from runtime import Runtime, resolve_runtime
from comments import extract_comments, merge_comment_samples


def current_app(d):
    # Android 15 uses topResumedActivity; older adbutils may pick a background task.
    result = d.shell(["dumpsys", "activity", "activities"])
    if result.exit_code:
        raise RuntimeError("无法读取安卓前台应用")
    match = re.search(r"topResumedActivity=ActivityRecord\{[^\n]*?\bu\d+\s+([^/\s]+)/([^\s}]+)", result.output)
    if not match:
        return d.app_current()
    package, activity = match.groups()
    if activity.startswith("."):
        activity = package + activity
    return {"package": package, "activity": activity}


def fresh_douyin_share(value, marker):
    if not value or marker in value:
        return None
    links = re.findall(r"https://[^\s]+", value)
    if any(urlsplit(link).hostname == "v.douyin.com" for link in links):
        return value
    return None


def refresh_initial_entries(entries, candidates, limit):
    """Before any detail is opened, freeze the now-loaded first viewport."""
    entries[:] = [(0, index, card) for index, card in enumerate(candidates[:limit])] + [
        entry for entry in entries if entry[0] != 0]


def read_copied_share(d, marker, package):
    value = fresh_douyin_share(d.clipboard, marker)
    if value:
        return value
    # Android 15 blocks background clipboard reads; paste inside the source App.
    before = current_app(d)
    if before["package"] != package or "DetailActivity" not in before["activity"]:
        raise RuntimeError("复制链接后不在原视频详情")
    d(description="搜索").click(timeout=5)
    field = d(resourceId=package + ":id/et_search_kw")
    if not field.wait(timeout=10):
        raise RuntimeError("未找到应用内链接读取输入框")
    field.click()
    field.clear_text()
    result = d.shell(["input", "keyevent", "279"])
    if result.exit_code:
        raise RuntimeError("应用内粘贴链接失败")
    time.sleep(0.5)
    value = fresh_douyin_share(field.get_text(), marker)
    field.clear_text()
    for _ in range(3):
        d.press("back")
        time.sleep(0.5)
        if current_app(d) == before:
            return value
    raise RuntimeError("读取链接后未返回原视频详情")


def visible_rows(xml, package):
    rows = []
    for node in ET.fromstring(xml).iter("node"):
        if node.get("package") != package or node.get("visible-to-user") == "false":
            continue
        match = re.fullmatch(r"\[(\d+),(\d+)\]\[(\d+),(\d+)\]", node.get("bounds", ""))
        if not match:
            continue
        x1, y1, x2, y2 = map(int, match.groups())
        if x2 <= x1 or y2 <= y1:
            continue
        text, desc = node.get("text", "").strip(), node.get("content-desc", "").strip()
        if text or desc:
            rows.append({"text": text, "description": desc, "bounds": [x1, y1, x2, y2],
                         "resourceId": node.get("resource-id", "")})
    return rows


def access_state(rows, activity):
    texts = {r["text"] for r in rows}
    if "login" in activity.lower() or any(t in texts for t in [
        "Login to explore more", "登录看更多精彩评论", "请输入手机号", "验证并登录"
    ]):
        return "login_required"
    if any("拖动箭头完成拼图" in t or t == "安全验证" for t in texts):
        return "verification_required"
    if any(t == "网络错误" or t.startswith("当前无网络") for t in texts):
        return "network_error"
    if any(t == "Loading failed, Please try again" or
           t.startswith("The current content cannot be displayed") for t in texts):
        return "content_unavailable"
    return "visible"


def system_access_state(xml):
    for node in ET.fromstring(xml).iter("node"):
        if (node.get("package") == "android" and
                node.get("resource-id") == "android:id/aerr_close"):
            return "app_not_responding"
    return None


def card_rows(rows, platform):
    pattern = r"^(?:笔记|视频),.+,来自.+" if platform == "xhs" else r"^点赞数[\d.万wWkK+]+$"
    result, seen = [], set()
    for row in rows:
        if re.match(pattern, row["description"]):
            key = (row["description"], tuple(row["bounds"]))
            if key not in seen:
                seen.add(key)
                result.append(row)
    return result


def detail_activity(activity, platform):
    names = ("NoteDetailActivity", "DetailFeedActivity") if platform == "xhs" else ("DetailActivity",)
    return any(activity.rsplit(".", 1)[-1] == name for name in names)


def xhs_video_matches(card, rows):
    match = re.fullmatch(r"(?:视频|笔记),(.+),来自(.+),[^,]*", card["description"])
    if not match:
        return False
    title, author = match.group(1), match.group(2)
    texts = [r["text"] or r["description"] for r in rows]
    return any(title in text for text in texts) and any(author in text for text in texts)


def xhs_content_missing(rows, phase):
    if phase.startswith("profile"):
        return not card_rows(rows, "xhs")
    if phase.startswith("detail"):
        author = any((r.get("resourceId", "").endswith(":id/nickNameTV") and r["text"]) or
                     re.match(r"^Author.+", r["description"]) for r in rows)
        return not (author and comments_button(rows, "xhs"))
    return False


def comments_button(rows, platform):
    pattern = r"^(?:评论|Comments?)\s+[\d.,万亿wWkKmM+]+$" if platform == "xhs" else r"^评论[\d.万wWkK+]+，按钮$"
    return next((row for row in rows if re.match(pattern, row["description"], re.IGNORECASE)), None)


def reply_expander(rows):
    pattern = r"^(?:展开\s*\d+\s*条回复|View\s+\d+\s+repl(?:y|ies))$"
    return next((row for row in rows if re.match(pattern, row["text"], re.IGNORECASE)), None)


def comment_summary(screens):
    texts = [row["text"] or row["description"] for screen in screens for row in screen["rows"]]
    return {
        "coverage": "visible_ui_only",
        "bottomObserved": any(t in {"Reached the bottom", "- The end -", "暂时没有更多了", "没有更多了"} for t in texts),
        "collapsedContentObserved": any("展开" in t or "View more" in t for t in texts),
        "repliesComplete": False,
        "viewConfirmed": any(re.search(r"\d+\s*(?:comment(?:\(s\)|s)?|条评论)", t, re.IGNORECASE) for t in texts),
    }


def profile_intent(platform, target):
    u = urlsplit(target)
    if u.scheme != "https" or u.username or u.password or u.port:
        raise ValueError("仅支持 HTTPS 公开主页")
    if platform == "xhs":
        match = re.fullmatch(r"/user/profile/([0-9a-fA-F]{24})/?", u.path)
        if u.hostname not in {"www.xiaohongshu.com", "xiaohongshu.com"} or not match:
            raise ValueError("小红书需要已解析的账号主页地址")
        return "xhsdiscover://user/" + match.group(1)
    if u.hostname not in {"v.douyin.com", "www.douyin.com", "www.iesdouyin.com"}:
        raise ValueError("抖音主页域名不正确")
    if u.hostname != "v.douyin.com" and not re.fullmatch(r"/(?:share/)?user/MS4wLjAB[A-Za-z0-9_-]+/?", u.path):
        raise ValueError("需要抖音账号主页")
    if u.hostname != "v.douyin.com":
        account = u.path.strip('/').split('/')[-1]
        if any(value != account for value in parse_qs(u.query, keep_blank_values=True).get('sec_uid', [])):
            raise ValueError("主页链接中的账号标识不一致")
        return f"https://www.iesdouyin.com/share/user/{account}?sec_uid={account}"
    return target


def collect(args):
    runtime = Runtime(resolve_runtime(args.runtime, args.platform))
    with runtime.device_lease():
        return collect_locked(args, runtime)


def collect_locked(args, runtime):
    if runtime.status()["state"] != "ready":
        raise RuntimeError("原生设备未就绪，请先通过 runtime.py 启动")
    os.environ.update(runtime.env)
    import uiautomator2 as u2
    d = u2.connect(runtime.device["serial"])
    package = runtime.package_for(args.platform)
    uri = profile_intent(args.platform, args.target)
    run_id = str(uuid.uuid4())
    directory = Path(args.output).resolve() / run_id
    directory.mkdir(parents=True, mode=0o700)
    evidence, warnings, items = [], [], []
    target_url = urlsplit(args.target)
    record = {"version": 1, "runId": run_id, "observedAt": "", "status": "partial", "kind": "profile",
              "source": "native-" + args.platform, "target": urlunsplit((target_url.scheme, target_url.netloc, target_url.path, "", "")),
              "data": {"items": items, "coverage": "bounded_visible_cards", "requestedLimitPerPage": args.limit,
                       "requestedPages": args.max_pages, "pages": []},
              "warnings": warnings, "evidence": evidence}

    def capture(phase):
        current = current_app(d)
        xml = d.dump_hierarchy()
        index = len(evidence)
        xml_file, png_file = f"screen-{index}.xml", f"screen-{index}.png"
        (directory / xml_file).write_text(xml)
        d.screenshot(str(directory / png_file))
        rows = visible_rows(xml, package)
        state = access_state(rows, current.get("activity", ""))
        if system_access_state(xml):
            state = system_access_state(xml)
        elif current.get("package") != package:
            state = "unexpected_foreground"
        elif state == "visible" and args.platform == "xhs" and xhs_content_missing(rows, phase):
            state = "content_not_loaded"
        result = {"phase": phase, "rows": rows, "access": state, "activity": current.get("activity", ""),
                  "xmlFile": xml_file, "screenshot": png_file}
        if phase.startswith(("comments", "replies")) and state == "visible":
            result["commentSamples"] = extract_comments(xml, args.platform)
        evidence.append({"file": xml_file, "sha256": hashlib.sha256(xml.encode()).hexdigest(),
                         "screenshot": png_file, "screenshotSha256": hashlib.sha256((directory / png_file).read_bytes()).hexdigest()})
        return result

    def open_profile(page=0):
        result = d.shell(["am", "start", "-W", "-a", "android.intent.action.VIEW", "-d", uri, "-p", package], timeout=40)
        if result.exit_code != 0 or "Error:" in result.output:
            raise RuntimeError("原生主页启动失败")
        for _ in range(12):
            current = current_app(d)
            rows = visible_rows(d.dump_hierarchy(), package)
            expected = "NewOtherUserActivity" if args.platform == "xhs" else "UserProfileActivity"
            if expected in current.get("activity", "") and card_rows(rows, args.platform):
                # 重开同一主页会保留滚动位置；先回到顶部，再重放本次页偏移。
                previous = None
                for _ in range(8):
                    cards = card_rows(visible_rows(d.dump_hierarchy(), package), args.platform)
                    signature = json.dumps(cards, sort_keys=True)
                    if signature == previous:
                        break
                    previous = signature
                    width, height = d.window_size()
                    d.swipe(width // 2, int(height * .35), width // 2, int(height * .78), duration=.4)
                    time.sleep(1)
                else:
                    raise RuntimeError("主页无法确认回到顶部")
                for _ in range(page):
                    width, height = d.window_size()
                    d.swipe(width // 2, int(height * .78), width // 2, int(height * .35), duration=.4)
                    time.sleep(2)
                return
            if access_state(rows, current.get("activity", "")) != "visible":
                return
            time.sleep(1)

    def click(row):
        if args.platform == "xhs" or row["description"].startswith("评论"):
            d(description=row["description"]).click(timeout=5)
        else:
            x1, y1, x2, y2 = row["bounds"]
            d.click((x1+x2)//2, (y1+y2)//2)
        time.sleep(3)

    try:
        open_profile()
        profile = capture("profile")
        record["data"]["profile"] = profile
        if profile["access"] != "visible":
            warnings.append("主页不可读取：" + profile["access"])
        else:
            entries, signatures = [], set()
            for page in range(args.max_pages):
                if page:
                    width, height = d.window_size()
                    d.swipe(width // 2, int(height * .78), width // 2, int(height * .35), duration=.4)
                    time.sleep(2)
                viewport = capture("profile-page")
                cards = card_rows(viewport["rows"], args.platform)
                signature = json.dumps(cards, sort_keys=True)
                if viewport["access"] != "visible" or not cards or signature in signatures:
                    warnings.append("主页翻页未继续推进或访问受限，停止扫描")
                    break
                signatures.add(signature)
                record["data"]["pages"].append({"page": page, "cardCount": len(cards),
                    "xmlFile": viewport["xmlFile"], "progress": "viewport_changed" if page else "initial",
                    "newPublicationsConfirmed": False})
                entries.extend((page, index, card) for index, card in enumerate(cards[:args.limit]))
            for page, index, initial_card in entries:
                open_profile(page)
                current = capture("profile-before-open")
                candidates = card_rows(current["rows"], args.platform)
                expected_activity = "NewOtherUserActivity" if args.platform == "xhs" else "UserProfileActivity"
                if current["access"] != "visible" or expected_activity not in current["activity"]:
                    warnings.append("主页状态发生变化，停止逐条读取")
                    break
                if (not items and page == 0 and index == 0 and candidates and
                        candidates[0]["description"] != initial_card["description"]):
                    # Cold profile loading may add pinned works after the first viewport.
                    # No detail has been opened yet, so freeze this loaded viewport once.
                    refresh_initial_entries(entries, candidates, args.limit)
                    initial_card = candidates[0]
                    record["data"]["pages"][0].update({"cardCount": len(candidates),
                        "xmlFile": current["xmlFile"], "progress": "initial_load_refreshed"})
                if index >= len(candidates) or candidates[index]["description"] != initial_card["description"]:
                    warnings.append("卡片顺序或展示值变化，停止以避免串条目")
                    break
                item = {"page": page, "position": index, "card": initial_card, "identity": "unverified_ui_card", "screens": []}
                items.append(item)
                click(candidates[index])
                detail = capture("detail")
                item["screens"].append(detail)
                item["detailRead"] = detail["access"] == "visible" and detail_activity(detail["activity"], args.platform)
                if args.platform == "xhs" and detail["activity"].endswith(".DetailFeedActivity"):
                    item["videoCardMatch"] = xhs_video_matches(initial_card, detail["rows"])
                    if not item["videoCardMatch"]:
                        item["detailRead"] = False
                        warnings.append("视频标题与作者未能匹配主页卡片，不将自动切换的其他视频计入目标")
                if not item["detailRead"]:
                    warnings.append("未进入可读取的详情，停止：" + detail["access"])
                    break
                if args.platform == "douyin":
                    share = next((r for r in detail["rows"] if re.fullmatch(r"分享[\d.万wWkK+]*，按钮", r["description"])), None)
                    if share:
                        marker = "research_" + uuid.uuid4().hex
                        d.set_clipboard(marker)
                        time.sleep(3)
                        d(descriptionMatches=r"^分享[\d.万wWkK+]*，按钮$").click(timeout=5)
                        time.sleep(2)
                        share_screen = capture("share-menu")
                        item["screens"].append(share_screen)
                        if share_screen["access"] != "visible":
                            warnings.append("复制链接入口受限，停止读取")
                            break
                        if any(r["text"] == "复制链接" for r in share_screen["rows"]):
                            d(text="复制链接").click(timeout=5)
                            time.sleep(2)
                            clipboard = read_copied_share(d, marker, package)
                            if clipboard:
                                item["shareText"] = clipboard
                            else:
                                item["linkStatus"] = "clipboard_unchanged"
                        else:
                            d.press("back")
                        detail = capture("detail-after-copy")
                        item["screens"].append(detail)
                        if detail["access"] != "visible" or "DetailActivity" not in detail["activity"]:
                            warnings.append("复制后未返回详情，停止读取")
                            break
                if args.platform == "xhs" and detail["activity"].endswith(".NoteDetailActivity"):
                    d.swipe(540, 1800, 540, 650, duration=0.4)
                    time.sleep(2)
                    detail = capture("detail-scrolled")
                    item["screens"].append(detail)
                button = comments_button(detail["rows"], args.platform)
                if button and detail["access"] == "visible":
                    click(button)
                    comments = capture("comments")
                    item["screens"].append(comments)
                    comment_screens = [comments]
                    reply_status = "no_visible_entry"
                    if comments["access"] == "visible" and comment_summary([comments])["viewConfirmed"]:
                        expander = reply_expander(comments["rows"])
                        if expander:
                            d(text=expander["text"]).click(timeout=5)
                            time.sleep(2)
                            replies = capture("replies-after-expand")
                            item["screens"].append(replies)
                            comment_screens.append(replies)
                            reply_status = replies["access"] + "_after_expand"
                            if replies["access"] != "visible":
                                item["comments"] = comment_summary(comment_screens)
                                item["comments"].update({"access": comments["access"], "replyExpansionStatus": reply_status})
                                warnings.append("回复展开受限，停止继续操作")
                                break
                        d.swipe(540, 1800, 540, 1000, duration=0.4)
                        time.sleep(2)
                        more = capture("comments-scrolled")
                        item["screens"].append(more)
                        comment_screens.append(more)
                    item["comments"] = comment_summary(comment_screens)
                    item["comments"]["access"] = comments["access"] if item["comments"]["viewConfirmed"] else "unconfirmed"
                    item["comments"]["replyExpansionStatus"] = reply_status
                else:
                    item["comments"] = {"access": "entry_unavailable"}
            if not items:
                warnings.append("没有取得可打开的卡片，不等于账号没有作品")
    except Exception as error:
        warnings.append("采集未完成：" + type(error).__name__)
        try:
            record["data"]["failureScreen"] = capture("failure")
        except Exception:
            warnings.append("失败现场无法读取")
    record["observedAt"] = datetime.now(timezone.utc).isoformat()
    for item in items:
        item["commentSamples"] = merge_comment_samples(item["screens"])
        item["commentSampleCoverage"] = "visible_structured_subset"
    warnings.append("只读取有限主页视口和评论屏；视口变化不代表已确认新作品，无平台 ID 的卡片不能跨次去重，图片文字与折叠内容未处理。")
    read_count = sum(bool(item.get("detailRead")) for item in items)
    if not read_count:
        record["status"] = "blocked"
    elif warnings[:-1]:
        record["status"] = "partial"
    (directory / "observation.json").write_text(json.dumps(record, ensure_ascii=False, indent=2))
    return {"status": record["status"], "directory": str(directory), "runId": run_id,
            "itemsRead": read_count, "itemsAttempted": len(items), "warnings": warnings}


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("platform", choices=["xhs", "douyin"])
    parser.add_argument("target")
    parser.add_argument("--output", required=True)
    parser.add_argument("--limit", type=int, choices=[1, 2, 3], default=2)
    parser.add_argument("--max-pages", type=int, choices=[1, 2, 3], default=1)
    parser.add_argument("--runtime", default=str(Path.home() / "Library/Application Support/social-research-android"))
    arguments = parser.parse_args()
    try:
        result = collect(arguments)
        print(json.dumps(result, ensure_ascii=False))
        if result["status"] == "blocked":
            raise SystemExit(2)
    except Exception as error:
        print(json.dumps({"status": "failed", "error": str(error)}, ensure_ascii=False))
        raise SystemExit(1)
