import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { runCatalogVisual } from "./visual-skill-runner.js";
import type { CodexNativeWorkflow } from "./codex-native-workflow.js";
import type { AppSettings } from "./types.js";
const settings: AppSettings = { projectRoot: "/tmp/projects", providers: [], imageProviders: [{ id: "image-1", kind: "codex-cli", label: "内置图片" }], extensions: [] };
test("通过现有原生图片接口逐张生成并实际保存，独立运行不覆盖文件", async () => {
  const projectPath = await fs.mkdtemp(path.join(os.tmpdir(), "tuyan-visual-"));
  const calls: string[] = [];
  const image = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aN3sAAAAASUVORK5CYII=", "base64");
  const nativeWorkflow = { image: async (prompt: string) => { calls.push(prompt); return { mimeType: "image/png", extension: "png", binary: image }; } } as unknown as CodexNativeWorkflow;
  const input = { skillName: "tuyan-cards", dimensions: { count: "2" }, projectId: "project", projectPath, settings, nativeWorkflow, articleContext: "用户材料" };
  const a = await runCatalogVisual(input);
  const b = await runCatalogVisual(input);
  assert.equal(calls.length, 4);
  assert.equal(new Set([...a.imagePaths, ...b.imagePaths]).size, 4);
  for (const target of a.imagePaths) assert.deepEqual(await fs.readFile(target), image);
  for (const target of a.promptFilePaths) assert.match(await fs.readFile(target, "utf8"), /用户材料/);
});
test("真实失败保留错误上下文，缺少连接不伪造成功", async () => {
  const projectPath = await fs.mkdtemp(path.join(os.tmpdir(), "tuyan-visual-error-"));
  const input = { skillName: "tuyan-cover", dimensions: {}, projectId: "project", projectPath, settings, articleContext: "材料" };
  await assert.rejects(runCatalogVisual({ ...input, nativeWorkflow: { image: async () => { throw new Error("原生出图失败"); } } as unknown as CodexNativeWorkflow }), /tuyan-cover: 原生出图失败/);
  await assert.rejects(runCatalogVisual({ ...input, settings: { ...settings, imageProviders: [] } }), /图片连接不存在/);
});
