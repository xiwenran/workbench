import sys
from pathlib import Path

from playwright.sync_api import expect, sync_playwright

origin, cookie, input_path, project = sys.argv[1:]
name, value = cookie.split("=", 1)
chrome = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"

with sync_playwright() as playwright:
    options = {"executable_path": chrome} if Path(chrome).is_file() else {}
    browser = playwright.chromium.launch(headless=True, **options)
    try:
        context = browser.new_context(viewport={"width": 1150, "height": 760})
        context.add_cookies([{"url": origin, "name": name, "value": value}])
        page = context.new_page()
        page.goto(origin, wait_until="domcontentloaded")
        expect(page.locator('#rongjing-actions input[name="project"]')).to_have_value(project)
        page.get_by_role("button", name="融景", exact=True).click()
        page.locator("#rongjing-files").set_input_files(input_path)
        expect(page.get_by_text("已导入 1 张图片")).to_be_visible()
        page.get_by_role("checkbox", name="课堂测试样本", exact=False).check()
        with page.expect_response(lambda response: response.request.method == "POST" and
                                  response.url.endswith(f"/api/projects/{project}/rongjing/jobs")) as submitted:
            page.get_by_role("button", name="合成图片").click()
        assert submitted.value.status == 201
        page.get_by_role("button", name="AI 对话", exact=True).click()
        page.get_by_role("button", name="融景", exact=True).click()
        expect(page.get_by_text("已完成 · 1/1 张")).to_be_visible(timeout=12000)
        image = page.locator("#rongjing-output img")
        expect(image).to_be_visible()
        image.evaluate("image => image.decode()")
        assert image.evaluate("image => [image.naturalWidth, image.naturalHeight]") == [1200, 900]
        page.reload(wait_until="domcontentloaded")
        expect(page.locator('#rongjing-actions input[name="project"]')).to_have_value(project)
        page.get_by_role("button", name="融景", exact=True).click()
        page.get_by_text("合成历史", exact=True).click()
        page.locator("#rongjing-history").get_by_role("button", name="课件 · 1 张").click()
        expect(page.locator("#rongjing-output img")).to_be_visible()
        print("Playwright 融景端到端通过（模板、导入、跨模块、成品 1200×900、刷新后历史）")
    finally:
        browser.close()
