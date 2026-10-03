import assert from "node:assert/strict";
import test from "node:test";
import { absoluteFilePath, externalUrl, headersForServiceOrigin, isTrustedSender, readyMessage } from "../src/security.js";
import path from "node:path";

test("nonce Cookie 只向服务精确origin发送，同主机其他端口也移除", () => {
  const origin = "http://127.0.0.1:48231";
  const headers = { Cookie: "tuyan_session_48231=secret", Accept: "text/html" };
  assert.deepEqual(headersForServiceOrigin(headers, origin + "/api", origin), headers);
  for (const url of ["http://127.0.0.1:48232/api", "http://localhost:48231", "https://example.com", "invalid"]) assert.deepEqual(headersForServiceOrigin(headers, url, origin), { Accept: "text/html" });
  assert.deepEqual(headersForServiceOrigin({ cookie: "secret" }, origin, undefined), {});
  assert.equal(headers.Cookie, "tuyan_session_48231=secret");
});

test("显示文件仅接受绝对路径，不执行命令", () => {
  const filePath = path.resolve("tests", "file.txt");
  assert.equal(absoluteFilePath(filePath), filePath);
  for (const value of ["", "relative.txt", "/bad\0path", null]) assert.throws(() => absoluteFilePath(value));
});

test("IPC 仅接受当前主窗口、主 frame 与服务同源", () => {
  const mainFrame = {};
  const contents = { mainFrame, getURL: () => "http://127.0.0.1:48231/" };
  assert.equal(isTrustedSender({ sender: contents, senderFrame: mainFrame }, contents, "http://127.0.0.1:48231"), true);
  for (const event of [{ sender: {}, senderFrame: mainFrame }, { sender: contents, senderFrame: {} }]) assert.equal(isTrustedSender(event, contents, "http://127.0.0.1:48231"), false);
  assert.equal(isTrustedSender({ sender: contents, senderFrame: mainFrame }, contents, "http://127.0.0.1:48232"), false);
  assert.equal(isTrustedSender({ sender: contents, senderFrame: mainFrame }, contents, undefined), false);
});

test("外部链接校验阻断脚本、文件、带认证信息与非字符串", () => {
  assert.equal(externalUrl("https://example.com/a?q=1"), "https://example.com/a?q=1");
  for (const value of ["javascript:alert(1)", "file:///etc/passwd", "https://user:secret@example.com", {}, null]) assert.throws(() => externalUrl(value));
});

test("启动信息只能是带nonce的随机本机服务", () => {
  assert.deepEqual(readyMessage({ type: "ready", origin: "http://127.0.0.1:48231", sessionToken: "test-nonce" }), { origin: "http://127.0.0.1:48231", sessionToken: "test-nonce" });
  for (const origin of ["http://example.com:3722", "https://127.0.0.1:3722", "http://127.0.0.1:3722/x", "http://u:p@127.0.0.1:3722"]) assert.throws(() => readyMessage({ type: "ready", origin, sessionToken: "test" }));
  assert.throws(() => readyMessage({ type: "ready", origin: "http://127.0.0.1:48231", sessionToken: "" }));
});
