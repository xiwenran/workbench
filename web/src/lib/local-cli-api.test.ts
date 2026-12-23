import assert from "node:assert/strict";
import test from "node:test";
import { safeExternalHttpUrl } from "./external-url.js";
import { isCliNeedsLoginError } from "./local-cli-api.js";

test("safeExternalHttpUrl 仅允许 https 与 http 链接并阻断危险协议", () => {
  assert.equal(safeExternalHttpUrl("https://www.xiaohongshu.com/explore/123"), "https://www.xiaohongshu.com/explore/123");
  assert.equal(safeExternalHttpUrl("http://example.com/a?b=1"), "http://example.com/a?b=1");
  assert.equal(safeExternalHttpUrl("javascript:alert(1)"), null);
  assert.equal(safeExternalHttpUrl("data:text/html,<script>alert(1)</script>"), null);
  assert.equal(safeExternalHttpUrl("file:///etc/passwd"), null);
  assert.equal(safeExternalHttpUrl("/relative/path"), null);
  assert.equal(safeExternalHttpUrl(""), null);
});

test("isCliNeedsLoginError 识别 CLI_NEEDS_LOGIN 错误码与认证失效提示", () => {
  assert.equal(isCliNeedsLoginError({ code: "CLI_NEEDS_LOGIN", message: "failed" }), true);
  assert.equal(isCliNeedsLoginError(new Error("当前账号尚未登录")), true);
  assert.equal(isCliNeedsLoginError(new Error("网络请求超时")), false);
});
