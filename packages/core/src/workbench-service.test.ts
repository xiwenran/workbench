import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { ProjectFileAccessError, WorkbenchService } from "./workbench-service.js";
import type {
  ChatRequest,
  ChatResponse,
  ImageGenerateRequest,
  ImageGenerateResult
} from "./types.js";

class FakeChatProvider {
  async chat(input: ChatRequest): Promise<ChatResponse> {
    return {
      text: `[${input.targetLanguage}] ${input.content}`
    };
  }
}

class FakeImageProvider {
  async generate(input: ImageGenerateRequest): Promise<ImageGenerateResult> {
    return {
      mimeType: "image/svg+xml",
      extension: "svg",
      binary: Buffer.from(
        `<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="800"><text x="40" y="80">${input.prompt}</text></svg>`
      )
    };
  }
}

class FailingImageProvider {
  async generate(): Promise<ImageGenerateResult> {
    throw new Error("provider quota exhausted");
  }
}

const PNG_1X1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScL0NwAAAABJRU5ErkJggg==",
  "base64"
);

class PngImageProvider {
  async generate(): Promise<ImageGenerateResult> {
    return { mimeType: "image/png", extension: "png", binary: PNG_1X1 };
  }
}

class RecordingImageProvider {
  readonly requests: ImageGenerateRequest[] = [];

  async generate(input: ImageGenerateRequest): Promise<ImageGenerateResult> {
    this.requests.push(input);
    return { mimeType: "image/png", extension: "png", binary: PNG_1X1 };
  }
}

class FailsOnSecondImageProvider {
  #calls = 0;

  async generate(): Promise<ImageGenerateResult> {
    this.#calls += 1;
    if (this.#calls === 2) throw new Error("第二张生成失败");
    return { mimeType: "image/png", extension: "png", binary: PNG_1X1 };
  }
}

test("WorkbenchService ingests URL content, normalizes markdown, and exports html", async () => {
  const appDataDir = await fs.mkdtemp(path.join(os.tmpdir(), "cw-app-"));
  const projectsRoot = await fs.mkdtemp(path.join(os.tmpdir(), "cw-projects-"));
  const service = new WorkbenchService({
    appDataDir,
    projectsRoot,
    fetchUrl: async () =>
      "<html><body><article><h1>Weekly Note</h1><p>Hello workbench.</p></article></body></html>"
  });

  const project = await service.createProject({
    name: "Weekly Note",
    primaryLanguage: "zh-CN"
  });

  const ingestion = await service.ingestSource({
    projectId: project.id,
    type: "url",
    url: "https://example.com/post"
  });

  const htmlExport = await service.exportHtml({
    projectId: project.id
  });

  const normalized = await fs.readFile(ingestion.normalizedPath, "utf8");
  const html = await fs.readFile(htmlExport.outputPath, "utf8");

  assert.match(normalized, /title: Weekly Note/);
  assert.match(normalized, /Hello workbench/);
  assert.match(html, /<h1>Weekly Note<\/h1>/);
  assert.match(html, /<p>Hello workbench\.<\/p>/);
});

test("WorkbenchService translates normalized content and creates visual prompt artifacts", async () => {
  const appDataDir = await fs.mkdtemp(path.join(os.tmpdir(), "cw-app-"));
  const projectsRoot = await fs.mkdtemp(path.join(os.tmpdir(), "cw-projects-"));
  const service = new WorkbenchService({
    appDataDir,
    projectsRoot,
    chatProviders: {
      primary: new FakeChatProvider()
    },
    imageProviders: {
      visual: new FakeImageProvider()
    }
  });

  await service.saveSettings({
    projectRoot: projectsRoot,
    providers: [],
    imageProviders: [
      {
        id: "visual",
        kind: "openai-images",
        label: "Visual"
      }
    ],
    extensions: []
  });

  const project = await service.createProject({
    name: "Launch Playbook",
    primaryLanguage: "en"
  });

  await service.ingestSource({
    projectId: project.id,
    type: "text",
    content: "# Launch Playbook\n\nBuild once, ship many assets."
  });

  const translation = await service.translateProject({
    projectId: project.id,
    providerId: "primary",
    targetLanguage: "zh-CN",
    mode: "standard"
  });

  const visual = await service.generateVisual({
    projectId: project.id,
    kind: "cover",
    providerId: "visual",
    options: {
      mood: "confident",
      style: "editorial"
    }
  });

  const translationText = await fs.readFile(translation.outputPath, "utf8");
  const promptText = await fs.readFile(visual.promptPath, "utf8");
  const previewText = await fs.readFile(visual.previewPath, "utf8");
  const imageText = await fs.readFile(visual.imagePath, "utf8");

  assert.match(translationText, /\[zh-CN\]/);
  assert.match(promptText, /Launch Playbook/);
  assert.match(promptText, /confident/i);
  assert.match(previewText, /Launch Playbook/);
  assert.match(imageText, /Launch Playbook/);
});

test("WorkbenchService.removeProject 只从项目列表移除记录", async () => {
  const appDataDir = await fs.mkdtemp(path.join(os.tmpdir(), "cw-app-"));
  const projectsRoot = await fs.mkdtemp(path.join(os.tmpdir(), "cw-projects-"));
  const service = new WorkbenchService({
    appDataDir,
    projectsRoot
  });

  const project = await service.createProject({
    name: "待移除项目",
    primaryLanguage: "zh-CN"
  });

  const removedProject = await service.removeProject(project.id);
  const listed = await service.listProjects();
  const projectDirStat = await fs.stat(project.path);

  assert.equal(removedProject.id, project.id);
  assert.equal(listed.length, 0);
  assert.equal(projectDirStat.isDirectory(), true);
});

test("WorkbenchService can seed a demo project with sample content", async () => {
  const appDataDir = await fs.mkdtemp(path.join(os.tmpdir(), "cw-app-"));
  const projectsRoot = await fs.mkdtemp(path.join(os.tmpdir(), "cw-projects-"));
  const service = new WorkbenchService({
    appDataDir,
    projectsRoot
  });

  const project = await service.createProject({
    name: "演示项目",
    primaryLanguage: "zh-CN"
  });

  const result = await service.seedDemoProject(project.id);
  const normalized = await fs.readFile(result.normalizedPath, "utf8");

  assert.match(result.sourceMarkdown, /内容工作台演示项目/);
  assert.match(normalized, /内容工作台演示项目/);
  assert.match(normalized, /把一篇内容整理成多种产物/);
});

test("WorkbenchService can run a demo flow that creates a project, cover image, and html export", async () => {
  const appDataDir = await fs.mkdtemp(path.join(os.tmpdir(), "cw-app-"));
  const projectsRoot = await fs.mkdtemp(path.join(os.tmpdir(), "cw-projects-"));
  const service = new WorkbenchService({
    appDataDir,
    projectsRoot,
    imageProviders: {
      visual: new FakeImageProvider()
    }
  });

  await service.saveSettings({
    projectRoot: projectsRoot,
    providers: [],
    imageProviders: [
      {
        id: "visual",
        kind: "openai-images",
        label: "Visual"
      }
    ],
    extensions: []
  });

  const result = await service.runDemoFlow({
    imageProviderId: "visual"
  });

  const html = await fs.readFile(result.htmlPath, "utf8");
  const prompt = await fs.readFile(result.promptPath, "utf8");
  const image = await fs.readFile(result.imagePath, "utf8");

  assert.match(result.project.name, /演示项目/);
  assert.match(html, /内容工作台演示项目/);
  assert.match(prompt, /内容工作台演示项目/);
  assert.match(image, /内容工作台演示项目/);
});

test("WorkbenchService can generate a test image through the configured direct image provider", async () => {
  const appDataDir = await fs.mkdtemp(path.join(os.tmpdir(), "cw-app-"));
  const projectsRoot = await fs.mkdtemp(path.join(os.tmpdir(), "cw-projects-"));
  const service = new WorkbenchService({
    appDataDir,
    projectsRoot,
    imageProviders: {
      "visual-gemini": new FakeImageProvider()
    }
  });

  await service.saveSettings({
    projectRoot: projectsRoot,
    providers: [],
    imageProviders: [
      {
        id: "visual-gemini",
        kind: "google-images",
        label: "Visual Gemini",
        endpoint: "https://generativelanguage.googleapis.com/v1beta",
        apiKey: "google-secret",
        model: "gemini-3-pro-image-preview"
      }
    ],
    extensions: []
  });

  const result = await service.generateTestImage({
    providerId: "visual-gemini",
    prompt: "A concise Gemini smoke test poster"
  });

  const image = await fs.readFile(result.outputPath, "utf8");
  assert.equal(path.basename(result.outputPath), "generated.svg");
  assert.match(image, /Gemini smoke test poster/);
});

test("WorkbenchService.generateAiImages 只使用 prompt，真实写入 visuals 并可被历史记录分组", async () => {
  const appDataDir = await fs.mkdtemp(path.join(os.tmpdir(), "cw-app-"));
  const projectsRoot = await fs.mkdtemp(path.join(os.tmpdir(), "cw-projects-"));
  const service = new WorkbenchService({
    appDataDir,
    projectsRoot,
    imageProviders: { "codex-local": new FakeImageProvider() }
  });
  await service.saveSettings({
    projectRoot: projectsRoot,
    providers: [],
    imageProviders: [{ id: "codex-local", kind: "codex-cli", label: "Codex 本机订阅" }],
    extensions: []
  });
  const project = await service.createProject({ name: "纯 Prompt 出图", primaryLanguage: "zh-CN" });

  // 此项目没有 content/normalized.md：证明独立出图不依赖文章内容。
  const result = await service.generateAiImages({
    projectId: project.id,
    prompt: "  一只在月光下奔跑的狐狸  ",
    providerId: "codex-local",
    count: 2,
    aspectRatio: "2:3"
  });

  assert.equal(result.imagePaths.length, 2);
  assert.equal(result.promptPaths.length, 2);
  for (const imagePath of result.imagePaths) {
    assert.match(imagePath, /\/visuals\/ai-image-\d{10,}-\d+\.svg$/);
    assert.ok((await fs.stat(imagePath)).size > 0);
  }
  assert.equal(await fs.readFile(result.promptPaths[0]!, "utf8"), "一只在月光下奔跑的狐狸\n");
  const artifacts = await service.listProjectArtifacts(project.id);
  assert.equal(artifacts.length, 1);
  assert.equal(artifacts[0]?.kind, "visual");
  if (artifacts[0]?.kind === "visual") {
    assert.equal(artifacts[0].skillName, "ai-image");
    assert.equal(artifacts[0].imagePaths.length, 2);
  }
});

test("WorkbenchService uses the selected default image connection and rejects a stale default", async () => {
  const appDataDir = await fs.mkdtemp(path.join(os.tmpdir(), "cw-app-"));
  const projectsRoot = await fs.mkdtemp(path.join(os.tmpdir(), "cw-projects-"));
  const preferred = new RecordingImageProvider();
  const service = new WorkbenchService({
    appDataDir,
    projectsRoot,
    imageProviders: { first: new FailingImageProvider(), preferred }
  });
  const imageProviders = [
    { id: "first", kind: "codex-cli" as const, label: "首项" },
    { id: "preferred", kind: "codex-cli" as const, label: "已选择" }
  ];
  await service.saveSettings({ projectRoot: projectsRoot, providers: [], imageProviders, defaultImageProviderId: "preferred", extensions: [] });
  const project = await service.createProject({ name: "默认出图连接", primaryLanguage: "zh-CN" });
  await service.generateAiImages({ projectId: project.id, prompt: "测试默认连接", count: 1, aspectRatio: "1:1" });
  assert.equal(preferred.requests.length, 1);

  await service.saveSettings({ projectRoot: projectsRoot, providers: [], imageProviders, defaultImageProviderId: "missing", extensions: [] });
  await assert.rejects(
    service.generateAiImages({ projectId: project.id, prompt: "失效默认连接", count: 1, aspectRatio: "1:1" }),
    /默认出图连接已不存在/
  );
  assert.equal(preferred.requests.length, 1);
});

test("WorkbenchService.generateAiImages 使用真实 provider 尺寸映射", async () => {
  const appDataDir = await fs.mkdtemp(path.join(os.tmpdir(), "cw-app-"));
  const projectsRoot = await fs.mkdtemp(path.join(os.tmpdir(), "cw-projects-"));
  const provider = new RecordingImageProvider();
  const service = new WorkbenchService({ appDataDir, projectsRoot, imageProviders: { recorder: provider } });
  await service.saveSettings({ projectRoot: projectsRoot, providers: [], imageProviders: [{ id: "recorder", kind: "codex-cli", label: "记录服务" }], extensions: [] });
  const project = await service.createProject({ name: "尺寸映射", primaryLanguage: "zh-CN" });

  await service.generateAiImages({ projectId: project.id, prompt: "横图", providerId: "recorder", count: 1, aspectRatio: "3:2" });
  await service.generateAiImages({ projectId: project.id, prompt: "竖图", providerId: "recorder", count: 1, aspectRatio: "2:3" });

  assert.deepEqual(provider.requests.map((request) => request.size), ["1536x1024", "1024x1536"]);
});

test("WorkbenchService.generateAiImages 第二张失败时不留下历史可识别产物", async () => {
  const appDataDir = await fs.mkdtemp(path.join(os.tmpdir(), "cw-app-"));
  const projectsRoot = await fs.mkdtemp(path.join(os.tmpdir(), "cw-projects-"));
  const service = new WorkbenchService({ appDataDir, projectsRoot, imageProviders: { flaky: new FailsOnSecondImageProvider() } });
  await service.saveSettings({ projectRoot: projectsRoot, providers: [], imageProviders: [{ id: "flaky", kind: "codex-cli", label: "波动服务" }], extensions: [] });
  const project = await service.createProject({ name: "多图失败", primaryLanguage: "zh-CN" });

  await assert.rejects(service.generateAiImages({ projectId: project.id, prompt: "两张图", providerId: "flaky", count: 2, aspectRatio: "1:1" }), /第二张生成失败/);
  assert.deepEqual(await service.listProjectArtifacts(project.id), []);
  assert.deepEqual(await fs.readdir(path.join(project.path, "visuals")), []);
});

test("WorkbenchService.generateAiImages 在 provider 失败时抛出真实错误，不返回成功产物", async () => {
  const appDataDir = await fs.mkdtemp(path.join(os.tmpdir(), "cw-app-"));
  const projectsRoot = await fs.mkdtemp(path.join(os.tmpdir(), "cw-projects-"));
  const service = new WorkbenchService({
    appDataDir,
    projectsRoot,
    imageProviders: { failed: new FailingImageProvider() }
  });
  await service.saveSettings({
    projectRoot: projectsRoot,
    providers: [],
    imageProviders: [{ id: "failed", kind: "codex-cli", label: "失败服务" }],
    extensions: []
  });
  const project = await service.createProject({ name: "失败出图", primaryLanguage: "zh-CN" });

  await assert.rejects(
    service.generateAiImages({
      projectId: project.id,
      prompt: "不会生成",
      providerId: "failed",
      count: 1,
      aspectRatio: "1:1"
    }),
    /provider quota exhausted/
  );
  assert.deepEqual(await service.listProjectArtifacts(project.id), []);
});

test("WorkbenchService.generateSlideDeck 生成非空 PPTX 并让历史记录按同次产物分组", async () => {
  const appDataDir = await fs.mkdtemp(path.join(os.tmpdir(), "cw-app-"));
  const projectsRoot = await fs.mkdtemp(path.join(os.tmpdir(), "cw-projects-"));
  const service = new WorkbenchService({
    appDataDir,
    projectsRoot,
    imageProviders: { slides: new PngImageProvider() }
  });
  await service.saveSettings({
    projectRoot: projectsRoot,
    providers: [],
    imageProviders: [{ id: "slides", kind: "codex-cli", label: "PNG 图片服务" }],
    extensions: []
  });
  const project = await service.createProject({ name: "PPT 测试", primaryLanguage: "zh-CN" });
  await service.ingestSource({ projectId: project.id, type: "text", content: "# PPT 测试\n\n摘要\n\n## 第一节\n\n内容" });

  const result = await service.generateSlideDeck({
    projectId: project.id,
    providerId: "slides",
    style: "minimal",
    slides: 3
  });

  const pptx = await fs.readFile(result.pptxPath);
  assert.ok(pptx.byteLength > 0);
  assert.equal(pptx.subarray(0, 2).toString("utf8"), "PK");
  const artifacts = await service.listProjectArtifacts(project.id);
  assert.equal(artifacts.length, 1);
  assert.equal(artifacts[0]?.kind, "visual");
  if (artifacts[0]?.kind === "visual") {
    assert.equal(artifacts[0].skillName, "tuyan-slides");
    assert.equal(artifacts[0].pptxPaths[0], result.pptxPath);
  }
});

test("WorkbenchService.generateSlideDeck 第二页失败时不留下历史可识别产物", async () => {
  const appDataDir = await fs.mkdtemp(path.join(os.tmpdir(), "cw-app-"));
  const projectsRoot = await fs.mkdtemp(path.join(os.tmpdir(), "cw-projects-"));
  const service = new WorkbenchService({ appDataDir, projectsRoot, imageProviders: { slides: new FailsOnSecondImageProvider() } });
  await service.saveSettings({ projectRoot: projectsRoot, providers: [], imageProviders: [{ id: "slides", kind: "codex-cli", label: "波动服务" }], extensions: [] });
  const project = await service.createProject({ name: "PPT 失败", primaryLanguage: "zh-CN" });
  await service.ingestSource({ projectId: project.id, type: "text", content: "# PPT 测试\n\n## 第一节\n\n内容" });

  await assert.rejects(service.generateSlideDeck({ projectId: project.id, providerId: "slides", style: "minimal", slides: 3 }), /第二张生成失败/);
  assert.deepEqual(await service.listProjectArtifacts(project.id), []);
  assert.deepEqual(await fs.readdir(path.join(project.path, "visuals")), []);
});

test("WorkbenchService.generateSlideDeck 提示 16:9 安全区域", async () => {
  const appDataDir = await fs.mkdtemp(path.join(os.tmpdir(), "cw-app-"));
  const projectsRoot = await fs.mkdtemp(path.join(os.tmpdir(), "cw-projects-"));
  const provider = new RecordingImageProvider();
  const service = new WorkbenchService({ appDataDir, projectsRoot, imageProviders: { slides: provider } });
  await service.saveSettings({ projectRoot: projectsRoot, providers: [], imageProviders: [{ id: "slides", kind: "codex-cli", label: "记录服务" }], extensions: [] });
  const project = await service.createProject({ name: "安全区域", primaryLanguage: "zh-CN" });
  await service.ingestSource({ projectId: project.id, type: "text", content: "# PPT 测试\n\n## 第一节\n\n内容" });

  await service.generateSlideDeck({ projectId: project.id, providerId: "slides", style: "minimal", slides: 3 });
  assert.match(provider.requests[0]!.prompt, /中央 16:9 安全区域/);
  assert.equal(provider.requests[0]!.size, "1536x1024");
});

test("WorkbenchService.generateSlideDeck 缺少 normalized.md 时返回真实错误", async () => {
  const appDataDir = await fs.mkdtemp(path.join(os.tmpdir(), "cw-app-"));
  const projectsRoot = await fs.mkdtemp(path.join(os.tmpdir(), "cw-projects-"));
  const service = new WorkbenchService({ appDataDir, projectsRoot });
  const project = await service.createProject({ name: "空项目", primaryLanguage: "zh-CN" });

  await assert.rejects(
    service.generateSlideDeck({ projectId: project.id, style: "minimal", slides: 3 }),
    /无法读取项目内容/
  );
});

test("WorkbenchService.listProjectArtifacts 列出项目 visuals 目录下的产物，按时间倒序分组", async () => {
  const appDataDir = await fs.mkdtemp(path.join(os.tmpdir(), "cw-app-"));
  const projectsRoot = await fs.mkdtemp(path.join(os.tmpdir(), "cw-projects-"));
  const service = new WorkbenchService({ appDataDir, projectsRoot });

  const project = await service.createProject({
    name: "历史记录项目",
    primaryLanguage: "zh-CN"
  });

  const visualsDir = path.join(project.path, "visuals");
  await fs.mkdir(visualsDir, { recursive: true });
  await fs.writeFile(path.join(visualsDir, "prompt-baoyu-cover-image-1700000000000-1.md"), "prompt", "utf8");
  await fs.writeFile(path.join(visualsDir, "baoyu-cover-image-1700000000000-1.png"), "img", "utf8");
  await fs.writeFile(path.join(visualsDir, "prompt-baoyu-xhs-images-1700000000001-1.md"), "prompt", "utf8");
  await fs.writeFile(path.join(visualsDir, "baoyu-xhs-images-1700000000001-1.png"), "img", "utf8");

  const artifacts = await service.listProjectArtifacts(project.id);

  assert.equal(artifacts.length, 2);
  const first = artifacts[0];
  const second = artifacts[1];
  assert.equal(first?.kind, "visual");
  assert.equal(second?.kind, "visual");
  assert.equal(first?.kind === "visual" ? first.skillName : undefined, "baoyu-xhs-images");
  assert.equal(first?.timestamp, 1700000000001);
  assert.equal(second?.kind === "visual" ? second.skillName : undefined, "baoyu-cover-image");
  assert.equal(second?.timestamp, 1700000000000);
});

test("WorkbenchService.trashProjectArtifact 把产物移入废纸篓，并从磁盘移除", async () => {
  const appDataDir = await fs.mkdtemp(path.join(os.tmpdir(), "cw-app-"));
  const projectsRoot = await fs.mkdtemp(path.join(os.tmpdir(), "cw-projects-"));
  const service = new WorkbenchService({ appDataDir, projectsRoot });

  const project = await service.createProject({
    name: "待删产物项目",
    primaryLanguage: "zh-CN"
  });

  const visualsDir = path.join(project.path, "visuals");
  await fs.mkdir(visualsDir, { recursive: true });
  const imagePath = path.join(visualsDir, "baoyu-cover-image-1700000000000-1.png");
  const promptPath = path.join(visualsDir, "prompt-baoyu-cover-image-1700000000000-1.md");
  await fs.writeFile(imagePath, "img", "utf8");
  await fs.writeFile(promptPath, "prompt", "utf8");

  // 注入临时废纸篓目录，避免测试污染用户真实 ~/.Trash
  const trashDir = await fs.mkdtemp(path.join(os.tmpdir(), "cw-trash-"));
  const result = await service.trashProjectArtifact({
    projectId: project.id,
    paths: [imagePath, promptPath],
    trashDir
  });

  assert.equal(result.trashed.length, 2);
  assert.equal(result.failed.length, 0);
  await assert.rejects(fs.stat(imagePath));
  await assert.rejects(fs.stat(promptPath));

  const artifacts = await service.listProjectArtifacts(project.id);
  assert.equal(artifacts.length, 0);

  const trashEntries = await fs.readdir(trashDir);
  assert.equal(trashEntries.length, 2);
});

test("WorkbenchService.listProjectArtifacts 同时列出 text-tools 文字工具产物，并支持删除", async () => {
  const appDataDir = await fs.mkdtemp(path.join(os.tmpdir(), "cw-app-"));
  const projectsRoot = await fs.mkdtemp(path.join(os.tmpdir(), "cw-projects-"));
  const service = new WorkbenchService({ appDataDir, projectsRoot });

  const project = await service.createProject({
    name: "文字工具历史项目",
    primaryLanguage: "zh-CN"
  });

  const translateDir = path.join(project.path, "text-tools", "translate");
  await fs.mkdir(translateDir, { recursive: true });
  const translatePath = path.join(translateDir, "translate-1700000000002.md");
  await fs.writeFile(translatePath, "已翻译内容", "utf8");

  const artifacts = await service.listProjectArtifacts(project.id);
  assert.equal(artifacts.length, 1);
  const textItem = artifacts[0];
  assert.equal(textItem?.kind, "text-tool");
  if (textItem?.kind === "text-tool") {
    assert.equal(textItem.toolDir, "translate");
    assert.equal(textItem.fileName, "translate-1700000000002.md");
    assert.equal(textItem.isImage, false);
    assert.equal(textItem.timestamp, 1700000000002);
  }

  const trashDir = await fs.mkdtemp(path.join(os.tmpdir(), "cw-trash-"));
  const result = await service.trashProjectArtifact({
    projectId: project.id,
    paths: [translatePath],
    trashDir
  });
  assert.equal(result.trashed.length, 1);
  assert.equal(result.failed.length, 0);
  await assert.rejects(fs.stat(translatePath));

  const artifactsAfter = await service.listProjectArtifacts(project.id);
  assert.equal(artifactsAfter.length, 0);
});

test("WorkbenchService.trashProjectArtifact 拒绝 text-tools 下嵌套子目录的路径（只放行直接子目录）", async () => {
  const appDataDir = await fs.mkdtemp(path.join(os.tmpdir(), "cw-app-"));
  const projectsRoot = await fs.mkdtemp(path.join(os.tmpdir(), "cw-projects-"));
  const service = new WorkbenchService({ appDataDir, projectsRoot });

  const project = await service.createProject({
    name: "文字工具嵌套越界项目",
    primaryLanguage: "zh-CN"
  });

  const nestedDir = path.join(project.path, "text-tools", "translate", "nested");
  await fs.mkdir(nestedDir, { recursive: true });
  const nestedPath = path.join(nestedDir, "sneaky.md");
  await fs.writeFile(nestedPath, "content", "utf8");

  await assert.rejects(
    () => service.trashProjectArtifact({ projectId: project.id, paths: [nestedPath] }),
    /不在 visuals 或 text-tools 子目录内/
  );

  const stillStat = await fs.stat(nestedPath);
  assert.equal(stillStat.isFile(), true);
});

test("WorkbenchService.trashProjectArtifact 拒绝删除项目文件夹之外的路径", async () => {
  const appDataDir = await fs.mkdtemp(path.join(os.tmpdir(), "cw-app-"));
  const projectsRoot = await fs.mkdtemp(path.join(os.tmpdir(), "cw-projects-"));
  const service = new WorkbenchService({ appDataDir, projectsRoot });

  const project = await service.createProject({
    name: "越界删除项目",
    primaryLanguage: "zh-CN"
  });

  const outsideDir = await fs.mkdtemp(path.join(os.tmpdir(), "cw-outside-"));
  const outsidePath = path.join(outsideDir, "not-mine.png");
  await fs.writeFile(outsidePath, "img", "utf8");

  await assert.rejects(
    () => service.trashProjectArtifact({ projectId: project.id, paths: [outsidePath] }),
    /不在项目文件夹内/
  );

  // 越界路径未被误删
  const stillStat = await fs.stat(outsidePath);
  assert.equal(stillStat.isFile(), true);
});

test("WorkbenchService.trashProjectArtifact 拒绝项目内非 visuals/text-tools 子目录下的路径", async () => {
  const appDataDir = await fs.mkdtemp(path.join(os.tmpdir(), "cw-app-"));
  const projectsRoot = await fs.mkdtemp(path.join(os.tmpdir(), "cw-projects-"));
  const service = new WorkbenchService({ appDataDir, projectsRoot });

  const project = await service.createProject({
    name: "非法子目录删除项目",
    primaryLanguage: "zh-CN"
  });

  const contentPath = path.join(project.path, "content.md");
  await fs.writeFile(contentPath, "content", "utf8");

  await assert.rejects(
    () => service.trashProjectArtifact({ projectId: project.id, paths: [contentPath] }),
    /不在 visuals 或 text-tools 子目录内/
  );

  // 项目内非 visuals 路径未被误删
  const stillStat = await fs.stat(contentPath);
  assert.equal(stillStat.isFile(), true);
});

test("WorkbenchService.trashProjectArtifact 拒绝指向项目外的产物目录符号链接，且整批文件均未移动", async () => {
  const appDataDir = await fs.mkdtemp(path.join(os.tmpdir(), "cw-app-"));
  const projectsRoot = await fs.mkdtemp(path.join(os.tmpdir(), "cw-projects-"));
  const outsideDir = await fs.mkdtemp(path.join(os.tmpdir(), "cw-outside-"));
  const trashDir = await fs.mkdtemp(path.join(os.tmpdir(), "cw-trash-"));
  const service = new WorkbenchService({ appDataDir, projectsRoot });
  const project = await service.createProject({ name: "符号链接边界项目", primaryLanguage: "zh-CN" });
  const validDir = path.join(project.path, "text-tools", "format");
  await fs.mkdir(validDir, { recursive: true });
  const validPath = path.join(validDir, "valid.md");
  await fs.writeFile(validPath, "valid", "utf8");
  const outsidePath = path.join(outsideDir, "outside.png");
  await fs.writeFile(outsidePath, "outside", "utf8");
  await fs.symlink(outsideDir, path.join(project.path, "visuals"));

  await assert.rejects(
    () => service.trashProjectArtifact({ projectId: project.id, paths: [validPath, path.join(project.path, "visuals", "outside.png")], trashDir }),
    /产物目录不是项目内真实目录/
  );
  assert.equal(await fs.readFile(validPath, "utf8"), "valid");
  assert.equal(await fs.readFile(outsidePath, "utf8"), "outside");
  assert.deepEqual(await fs.readdir(trashDir), []);
});

test("WorkbenchService.trashProjectArtifact 拒绝单个产物文件符号链接", async () => {
  const appDataDir = await fs.mkdtemp(path.join(os.tmpdir(), "cw-app-"));
  const projectsRoot = await fs.mkdtemp(path.join(os.tmpdir(), "cw-projects-"));
  const outsideDir = await fs.mkdtemp(path.join(os.tmpdir(), "cw-outside-"));
  const trashDir = await fs.mkdtemp(path.join(os.tmpdir(), "cw-trash-"));
  const service = new WorkbenchService({ appDataDir, projectsRoot });
  const project = await service.createProject({ name: "文件链接边界项目", primaryLanguage: "zh-CN" });
  const visualsDir = path.join(project.path, "visuals");
  await fs.mkdir(visualsDir);
  const outsidePath = path.join(outsideDir, "outside.png");
  await fs.writeFile(outsidePath, "outside", "utf8");
  const linkedPath = path.join(visualsDir, "linked.png");
  await fs.symlink(outsidePath, linkedPath);
  await assert.rejects(
    () => service.trashProjectArtifact({ projectId: project.id, paths: [linkedPath], trashDir }),
    /产物文件不是项目内真实文件/
  );
  assert.equal(await fs.readFile(outsidePath, "utf8"), "outside");
  assert.equal((await fs.lstat(linkedPath)).isSymbolicLink(), true);
  assert.deepEqual(await fs.readdir(trashDir), []);
});

test("WorkbenchService.trashProjectArtifact 部分文件失败时其余文件仍继续处理，返回 trashed/failed 明细", async () => {
  const appDataDir = await fs.mkdtemp(path.join(os.tmpdir(), "cw-app-"));
  const projectsRoot = await fs.mkdtemp(path.join(os.tmpdir(), "cw-projects-"));
  const service = new WorkbenchService({ appDataDir, projectsRoot });

  const project = await service.createProject({
    name: "部分失败删除项目",
    primaryLanguage: "zh-CN"
  });

  const visualsDir = path.join(project.path, "visuals");
  await fs.mkdir(visualsDir, { recursive: true });
  const imagePath = path.join(visualsDir, "baoyu-cover-image-1700000000000-1.png");
  const missingPath = path.join(visualsDir, "baoyu-cover-image-1700000000001-1.png");
  await fs.writeFile(imagePath, "img", "utf8");

  const trashDir = await fs.mkdtemp(path.join(os.tmpdir(), "cw-trash-"));
  const result = await service.trashProjectArtifact({
    projectId: project.id,
    paths: [imagePath, missingPath],
    trashDir
  });

  // missingPath 本就不存在，视为已完成（ENOENT 跳过），两者都记入 trashed，无 failed
  assert.equal(result.failed.length, 0);
  assert.deepEqual(result.trashed.sort(), [imagePath, missingPath].sort());
  await assert.rejects(fs.stat(imagePath));
});

test("readProjectFile 只读取已登记项目内的文件，拒绝项目外路径和指向项目外的链接", async () => {
  const appDataDir = await fs.mkdtemp(path.join(os.tmpdir(), "cw-app-"));
  const projectsRoot = await fs.mkdtemp(path.join(os.tmpdir(), "cw-projects-"));
  const outside = await fs.mkdtemp(path.join(os.tmpdir(), "cw-outside-"));
  const service = new WorkbenchService({ appDataDir, projectsRoot });
  try {
    const project = await service.createProject({ name: "读取边界", primaryLanguage: "zh-CN" });
    await fs.mkdir(path.join(project.path, "content"), { recursive: true });
    await fs.writeFile(path.join(project.path, "content", "normalized.md"), "项目正文", "utf8");
    await fs.writeFile(path.join(outside, "secret.txt"), "项目外内容", "utf8");
    await fs.symlink(path.join(outside, "secret.txt"), path.join(project.path, "content", "link.txt"));

    assert.equal(await service.readProjectFile(path.join(project.path, "content", "normalized.md")), "项目正文");
    await assert.rejects(service.readProjectFile(path.join(outside, "secret.txt")), ProjectFileAccessError);
    await assert.rejects(service.readProjectFile(path.join(project.path, "content", "link.txt")), ProjectFileAccessError);
    await assert.rejects(service.readProjectFile("relative.txt"), ProjectFileAccessError);
  } finally {
    await service.dispose();
  }
});

test("项目内产物目录是指向项目外的链接时拒绝写入，项目外文件不被改动", async () => {
  const appDataDir = await fs.mkdtemp(path.join(os.tmpdir(), "cw-app-"));
  const projectsRoot = await fs.mkdtemp(path.join(os.tmpdir(), "cw-projects-"));
  const outside = await fs.mkdtemp(path.join(os.tmpdir(), "cw-outside-"));
  const service = new WorkbenchService({ appDataDir, projectsRoot, chatProviders: { primary: new FakeChatProvider() } });
  try {
    const project = await service.createProject({ name: "链接越界", primaryLanguage: "zh-CN" });
    await fs.mkdir(path.join(project.path, "text-tools"), { recursive: true });
    await fs.symlink(outside, path.join(project.path, "text-tools", "translate"));
    await fs.mkdir(path.join(project.path, "content"), { recursive: true });
    await fs.writeFile(path.join(project.path, "content", "normalized.md"), "正文", "utf8");
    await assert.rejects(service.translateStandaloneText({ projectId: project.id, text: "你好", targetLanguage: "en", providerId: "primary" }), /输出目录指向项目外/);
    assert.deepEqual(await fs.readdir(outside), []);
  } finally {
    await service.dispose();
  }
});
