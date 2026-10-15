import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { WorkbenchService } from "./workbench-service.js";
import { assertYoutubeUrl, fetchWebpageText, MAX_WEBPAGE_BYTES, renderSafeHtml } from "./tuyan-text-workflows.js";
import { SettingsStore } from "./settings-store.js";
import type { ChatRequest } from "./types.js";

test("网页输出转义主动 HTML，并拒绝危险 Markdown 链接", () => {
  const html = renderSafeHtml('# 标题\n<script>alert(1)</script>\n\n[x](javascript:alert(1))');
  assert.match(html, /<h1>标题<\/h1>/);
  assert.doesNotMatch(html, /<script>|href="javascript:/);
  assert.match(html, /&lt;script&gt;/);
  assert.match(html, /^<!doctype html>/);
  assert.match(html, /<meta charset="UTF-8">/);
  assert.match(html, /<meta name="viewport"/);
  assert.match(html, /<title>标题<\/title>/);
  assert.match(renderSafeHtml('# <img src=x onerror=alert(1)> & 标题'), /<title>&lt;img src=x onerror=alert\(1\)&gt; &amp; 标题<\/title>/);
});

test("两个网页导出入口落盘完整 UTF-8 网页，正文与安全转义保真且只有一层外壳", async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "tuyan-html-document-"));
  const service = new WorkbenchService({ appDataDir: path.join(root, "app"), projectsRoot: path.join(root, "projects") });
  t.after(() => service.dispose());
  const project = await service.createProject({ name: "中文网页", primaryLanguage: "zh-CN" });
  const markdown = '# 中文标题\n\n保留正文、数字 123 和 **重点**。\n\n| 项目 | 数量 |\n| --- | --- |\n| 示例 | 2 |\n\n```js\nconst n = 123;\n```\n\n<script>alert("测试")</script>\n\n[外链](https://example.test/article)';
  await service.ingestSource({ projectId: project.id, type: "markdown", content: markdown });
  const standalone = await service.convertMarkdownToHtmlStandalone({ projectId: project.id, markdown });
  const exported = await service.exportHtml({ projectId: project.id });
  for (const outputPath of [standalone.outputPath, exported.outputPath]) {
    const html = await fs.readFile(outputPath, "utf8");
    assert.match(html, /^<!doctype html>/);
    assert.equal(html.match(/<!doctype html>/gi)?.length, 1);
    assert.equal(html.match(/<html\b/gi)?.length, 1);
    assert.equal(html.match(/<body>/gi)?.length, 1);
    assert.match(html, /<meta charset="UTF-8">/);
    assert.match(html, /<title>中文标题<\/title>/);
    assert.match(html, /保留正文、数字 123 和 <strong>重点<\/strong>/);
    assert.match(html, /<table>/);
    assert.match(html, /<pre><code class="language-js">const n = 123;/);
    assert.match(html, /&lt;script&gt;alert\(&quot;测试&quot;\)&lt;\/script&gt;/);
    assert.match(html, /href="https:\/\/example.test\/article"/);
    assert.doesNotMatch(html, /<script>|<link[^>]+href=/);
  }
});

test("网页读取限制协议、重定向与实际响应体大小，保留 HTTP 失败", async (t) => {
  const server = http.createServer((request, response) => {
    if (request.url === "/large") { response.end("x".repeat(MAX_WEBPAGE_BYTES + 1)); return; }
    if (request.url === "/redirect") { response.writeHead(302, { location: "file:///tmp/source" }); response.end(); return; }
    if (request.url === "/missing") { response.writeHead(404); response.end(); return; }
    response.end("<article><h1>原文</h1><p>保留 123。</p></article>");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const address = server.address() as { port: number };
  const base = `http://127.0.0.1:${address.port}`;
  assert.match(await fetchWebpageText(base), /保留 123/);
  await assert.rejects(fetchWebpageText(base + "/large"), /大小限制/);
  await assert.rejects(fetchWebpageText(base + "/redirect"), /HTTP/);
  await assert.rejects(fetchWebpageText(base + "/missing"), /404/);
  await assert.rejects(fetchWebpageText("file:///tmp/source"), /HTTP/);
});

test("YouTube 校验拒绝相似域名和其它站点的视频参数", () => {
  assertYoutubeUrl("https://youtu.be/abcdefghijk");
  for (const url of ["https://example.com/?v=abcdefghijk", "https://youtube.com.evil.test/?v=abcdefghijk", "file:///youtube.com/abcdefghijk"]) {
    assert.throws(() => assertYoutubeUrl(url), /YouTube/);
  }
});

test("六文字工具走本地文件与假模型，服务失败不会伪造成功产物", async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "tuyan-tools-"));
  const calls: ChatRequest[] = [];
  const service = new WorkbenchService({ appDataDir: path.join(root, "app"), projectsRoot: path.join(root, "projects"),
    chatProviders: { good: { async chat(input) { calls.push(input); return { text: input.content }; } },
      bad: { async chat() { throw new Error("模型额度耗尽"); } } },
    fetchUrl: async (url) => url.includes("timedtext") ? JSON.stringify({ events: [{ segs: [{ utf8: "字幕事实 123" }] }] }) : url.includes("youtube.com")
      ? '<script>var ytInitialPlayerResponse = {"videoDetails":{"title":"测试视频"},"captions":{"playerCaptionsTracklistRenderer":{"captionTracks":[{"baseUrl":"https://www.youtube.com/api/timedtext?v=abcdefghijk","languageCode":"zh"}]}}};</script>'
      : "<html><body><article><h1>网页事实</h1><p>数字 123。</p></article></body></html>"
  });
  t.after(() => service.dispose());
  const project = await service.createProject({ name: "原创文字工具", primaryLanguage: "zh-CN" });
  const translate = await service.runContentTool({ projectId: project.id, skillName: "tuyan-translate", providerId: "good", params: { text: "Original 123", targetLanguage: "zh-CN" } });
  assert.equal((await fs.readFile(translate.outputPath!, "utf8")).trim(), "Original 123");
  assert.match(calls[0]!.extraRequirements!, /术语前后一致/);
  const format = await service.runContentTool({ projectId: project.id, skillName: "tuyan-format", providerId: "good", params: { text: "事实 123" } });
  assert.equal((await fs.readFile(format.outputPath!, "utf8")).trim(), "事实 123");
  assert.match(calls[1]!.extraRequirements!, /保持原有意思和信息量/);
  const html = await service.runContentTool({ projectId: project.id, skillName: "tuyan-html", params: { markdown: "# 本地网页\n<script>bad()</script>" } });
  assert.doesNotMatch(await fs.readFile(html.outputPath!, "utf8"), /<script>/);
  const page = await service.runContentTool({ projectId: project.id, skillName: "tuyan-webpage", params: { url: "https://example.test/post" } });
  assert.match(await fs.readFile(page.outputPath!, "utf8"), /数字 123/);
  const subtitle = await service.runContentTool({ projectId: project.id, skillName: "tuyan-youtube", params: { url: "https://youtu.be/abcdefghijk" } });
  assert.match(await fs.readFile(subtitle.outputPath!, "utf8"), /字幕事实 123/);
  await assert.rejects(service.runContentTool({ projectId: project.id, skillName: "tuyan-translate", providerId: "bad", params: { text: "原文" } }), /模型额度耗尽/);
  await assert.rejects(service.runContentTool({ projectId: project.id, skillName: "unknown", params: {} }), /不支持/);
  await assert.rejects(service.runContentTool({ projectId: project.id, skillName: "tuyan-compress", params: { imagePath: path.join(root, "app", "state", "settings.json") } }), /ENOENT|当前项目/);
});

test("无字幕明确失败，不把页面文本作为字幕", async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "tuyan-subtitle-"));
  const service = new WorkbenchService({ appDataDir: path.join(root, "app"), projectsRoot: path.join(root, "projects"),
    fetchUrl: async () => '<script>var ytInitialPlayerResponse = {"videoDetails":{"title":"无字幕"}};</script>' });
  t.after(() => service.dispose());
  const project = await service.createProject({ name: "字幕失败", primaryLanguage: "zh-CN" });
  await assert.rejects(service.extractYoutubeSubtitleStandalone({ projectId: project.id, url: "https://youtu.be/abcdefghijk" }), /没有可用字幕/);
});

test("旧设置只读兼容，不改原文件；新保存不再包含旧执行器", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "tuyan-settings-"));
  const state = path.join(root, "state"); await fs.mkdir(state);
  const file = path.join(state, "settings.json");
  const original = JSON.stringify({ projectRoot: "", providers: [], imageProviders: [], extensions: [], imagineRunner: { enabled: true, command: "old" } });
  await fs.writeFile(file, original);
  const store = new SettingsStore({ appDataDir: root });
  const settings = await store.load();
  assert.equal(await fs.readFile(file, "utf8"), original);
  assert.equal("imagineRunner" in settings, false);
  await store.save({ ...settings, ...JSON.parse('{"imagineRunner":{"enabled":true}}') });
  assert.equal("imagineRunner" in JSON.parse(await fs.readFile(file, "utf8")), false);
});

test("图片压缩使用本地受控进程并写出真实 PNG；非法尺寸提前失败", { skip: process.platform !== "darwin" }, async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "tuyan-compress-"));
  const service = new WorkbenchService({ appDataDir: path.join(root, "app"), projectsRoot: path.join(root, "projects") });
  t.after(() => service.dispose());
  const project = await service.createProject({ name: "图片压缩", primaryLanguage: "zh-CN" });
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScL0NwAAAABJRU5ErkJggg==", "base64");
  const result = await service.compressUploadedImage({ projectId: project.id, fileName: "带 空格.png", data: png, maxDimension: 1200 });
  assert.ok(result.compressedSize > 0);
  assert.equal((await fs.readFile(result.outputPath)).subarray(1, 4).toString(), "PNG");
  await assert.rejects(service.compressImage({ imagePath: result.outputPath, maxDimension: NaN }), /整数/);
  const task = await service.runContentTool({ projectId: project.id, skillName: "tuyan-compress", params: { imagePath: result.outputPath, maxDimension: 600 } });
  assert.ok((await fs.stat(task.outputPath!)).size > 0);
});

test("项目导出保留源文件不存在的实际失败原因", async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "tuyan-export-error-"));
  const service = new WorkbenchService({ appDataDir: path.join(root, "app"), projectsRoot: path.join(root, "projects") });
  t.after(() => service.dispose());
  const project = await service.createProject({ name: "空正文", primaryLanguage: "zh-CN" });
  await assert.rejects(service.exportHtml({ projectId: project.id }), /ENOENT/);
  await assert.rejects(service.exportPptx({ projectId: project.id }), /ENOENT/);
});
