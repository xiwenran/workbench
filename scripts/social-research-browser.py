"""独立匿名浏览器采集；只支持用户提供的抖音公开主页，最多两页。"""
import argparse
import asyncio
import json
import re
import sys
from datetime import datetime, timezone
from urllib.parse import urlsplit, parse_qs, parse_qsl, urlencode, urlunsplit


async def collect(target, executable, max_pages):
    from playwright.async_api import async_playwright, TimeoutError as BrowserTimeout
    parsed = urlsplit(target)
    if (parsed.scheme != "https" or parsed.username or parsed.password or parsed.port
            or parsed.hostname not in {"v.douyin.com", "www.douyin.com", "www.iesdouyin.com"}):
        raise ValueError("仅支持 HTTPS 抖音主页或公开分享短链")
    if parsed.hostname != "v.douyin.com" and not re.fullmatch(r"/(?:share/)?user/MS4wLjAB[A-Za-z0-9_-]+/?", parsed.path):
        raise ValueError("请提供抖音账号主页，当前不支持作品详情链接")
    async with async_playwright() as p:
        options = {"headless": True, "chromium_sandbox": True}
        if executable:
            options["executable_path"] = executable
        browser = await p.chromium.launch(**options)
        try:
            context = await browser.new_context(**p.devices["iPhone 13"])
            page = await context.new_page()
            def is_posts(response):
                u = urlsplit(response.url)
                return u.hostname == "www.iesdouyin.com" and u.path == "/web/api/v2/aweme/post/"
            async with page.expect_response(is_posts, timeout=25000) as pending:
                await page.goto(target, wait_until="domcontentloaded", timeout=20000)
            final = urlsplit(page.url)
            match = re.fullmatch(r"/(?:share/)?user/(MS4wLjAB[A-Za-z0-9_-]+)/?", final.path)
            if final.hostname not in {"www.iesdouyin.com", "www.douyin.com"} or not match:
                raise ValueError("页面未进入可核验的抖音账号主页")
            user_id = match.group(1)
            async def read_response(response):
                if response.status != 200:
                    raise ValueError("作品接口未成功返回")
                query = parse_qs(urlsplit(response.url).query)
                if query.get("sec_uid", [None])[0] != user_id:
                    raise ValueError("作品响应与目标账号不一致")
                try:
                    data = await response.json()
                except Exception:
                    raise ValueError("作品接口返回非 JSON，可能受到访问限制；不继续重试")
                if data.get("status_code") != 0 or not isinstance(data.get("aweme_list"), list):
                    raise ValueError("作品接口未返回成功列表")
                return {"userId": user_id, "requestCursor": query.get("max_cursor", ["0"])[0], "data": data}
            first_response = await pending.value
            pages = [await read_response(first_response)]
            pagination = "not_attempted"
            if max_pages == 2 and pages[0]["data"].get("has_more") is True:
                try:
                    async with page.expect_response(is_posts, timeout=12000) as pending_next:
                        await page.mouse.wheel(0, 2500)
                        await page.wait_for_timeout(1500)
                        await page.evaluate("""() => {
                            for (const e of document.querySelectorAll('*')) {
                                if (e.scrollHeight > e.clientHeight + 100 &&
                                    ['auto','scroll'].includes(getComputedStyle(e).overflowY))
                                    e.scrollTop = e.scrollHeight;
                            }
                            window.scrollTo(0,document.body.scrollHeight);
                        }""")
                    next_page = await read_response(await pending_next.value)
                    if str(next_page["requestCursor"]) != str(pages[0]["data"].get("max_cursor")):
                        raise ValueError("分页未返回下一游标")
                    pages.append(next_page)
                    pagination = "second_page_received"
                except BrowserTimeout:
                    # 页面源码明确支持 max_cursor；滚动未触发时只请求服务端返回的下一游标。
                    # 沿用新建匿名上下文，不读取任何个人登录态或构造平台签名。
                    try:
                        cursor = pages[0]["data"].get("max_cursor")
                        if not isinstance(cursor, int):
                            raise ValueError("来源没有有效下一页游标")
                        parts = urlsplit(first_response.url)
                        query = [(k, v) for k, v in parse_qsl(parts.query) if k != "max_cursor"]
                        query.append(("max_cursor", str(cursor)))
                        endpoint = urlunsplit((parts.scheme, parts.netloc, parts.path, urlencode(query), ""))
                        next_response = await context.request.get(endpoint, timeout=12000, max_redirects=0)
                        next_page = await read_response(next_response)
                        pages.append(next_page)
                        pagination = "second_page_received_by_cursor"
                    except Exception as error:
                        pagination = "failed:" + type(error).__name__
                except Exception as error:
                    # 首屏仍是有效证据；翻页失败与首屏成功分别记录。
                    pagination = "failed:" + type(error).__name__
            return {"version": 1, "userId": user_id, "pages": pages, "paginationStatus": pagination,
                    "observedAt": datetime.now(timezone.utc).isoformat()}
        finally:
            await browser.close()


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("url")
    parser.add_argument("--browser", help="可选：独立 Chrome 可执行文件，不接受用户资料目录")
    parser.add_argument("--max-pages", type=int, choices=[1, 2], default=1)
    args = parser.parse_args()
    try:
        print(json.dumps(asyncio.run(collect(args.url, args.browser, args.max_pages)), ensure_ascii=False))
    except Exception as error:
        # Playwright 报错可能带跳转参数，仅输出类型；业务错误用固定中文描述。
        message = str(error) if isinstance(error, ValueError) else (
            "缺少 Python Playwright；当前命令不会自动安装依赖" if isinstance(error, ModuleNotFoundError) else type(error).__name__)
        print(json.dumps({"status": "failed", "error": message}, ensure_ascii=False), file=sys.stderr)
        sys.exit(1)
