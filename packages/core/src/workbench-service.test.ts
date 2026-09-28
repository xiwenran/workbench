import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { WorkbenchService } from "./workbench-service.js";
import type {
  ChatRequest,
  ChatResponse,
  ImageGenerateRequest,
  ImageGenerateResult,
  ImagineRunnerGenerateRequest,
  ImagineRunnerGenerateResult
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

class FakeImagineRunner {
  async generate(input: ImagineRunnerGenerateRequest): Promise<ImagineRunnerGenerateResult> {
    return {
      outputPath: `${input.outputDir}/${input.stem}.png`,
      mimeType: "image/png",
      extension: "png",
      binary: Buffer.from(
        `<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="800"><text x="40" y="80">${input.prompt}</text></svg>`
      )
    };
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

test("WorkbenchService prefers baoyu imagine runner when configured", async () => {
  const appDataDir = await fs.mkdtemp(path.join(os.tmpdir(), "cw-app-"));
  const projectsRoot = await fs.mkdtemp(path.join(os.tmpdir(), "cw-projects-"));
  const service = new WorkbenchService({
    appDataDir,
    projectsRoot,
    imagineRunner: new FakeImagineRunner()
  });

  await service.saveSettings({
    projectRoot: projectsRoot,
    providers: [],
    imageProviders: [],
    imagineRunner: {
      enabled: true,
      command: "bun",
      args: ["run", "baoyu-imagine"],
      workingDirectory: "/tmp/baoyu-skills",
      outputFormat: "png"
    },
    extensions: []
  });

  const project = await service.createProject({
    name: "Runner Visual",
    primaryLanguage: "zh-CN"
  });

  await service.ingestSource({
    projectId: project.id,
    type: "text",
    content: "# Runner Visual\n\nUse the baoyu imagine runner."
  });

  const visual = await service.generateVisual({
    projectId: project.id,
    kind: "cover"
  });

  const imageBuffer = await fs.readFile(visual.imagePath);
  assert.equal(path.basename(visual.imagePath), "generated.png");
  assert.equal(imageBuffer.byteLength > 0, true);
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

test("WorkbenchService bootstrap reports vendored baoyu skill status for image-gen and imagine", async () => {
  const workspaceRoot = await fs.mkdtemp(path.join(os.tmpdir(), "cw-workspace-"));
  const appDataDir = await fs.mkdtemp(path.join(os.tmpdir(), "cw-app-"));
  const projectsRoot = await fs.mkdtemp(path.join(os.tmpdir(), "cw-projects-"));
  const service = new WorkbenchService({
    appDataDir,
    projectsRoot,
    workspaceRoot
  });

  const initial = await service.getBootstrapState();
  assert.equal(
    initial.screenshotBase,
    path.join(workspaceRoot, "vendor", "baoyu-skills", "screenshots")
  );
  assert.equal(initial.vendoredSkills.baoyuImageGen.available, false);
  assert.equal(initial.vendoredSkills.baoyuImagine.available, false);

  const imageGenScriptPath = path.join(
    workspaceRoot,
    "vendor/baoyu-skills/skills/baoyu-image-gen/scripts/main.ts"
  );
  const imagineScriptPath = path.join(
    workspaceRoot,
    "vendor/baoyu-skills/skills/baoyu-imagine/scripts/main.ts"
  );
  await fs.mkdir(path.dirname(imageGenScriptPath), { recursive: true });
  await fs.mkdir(path.dirname(imagineScriptPath), { recursive: true });
  await fs.writeFile(imageGenScriptPath, "console.log('ok')\n", "utf8");
  await fs.writeFile(imagineScriptPath, "console.log('ok')\n", "utf8");

  const refreshed = await service.getBootstrapState();
  assert.equal(
    refreshed.screenshotBase,
    path.join(workspaceRoot, "vendor", "baoyu-skills", "screenshots")
  );
  assert.equal(refreshed.vendoredSkills.baoyuImageGen.available, true);
  assert.equal(refreshed.vendoredSkills.baoyuImageGen.entryPath, imageGenScriptPath);
  assert.equal(refreshed.vendoredSkills.baoyuImagine.available, true);
  assert.equal(refreshed.vendoredSkills.baoyuImagine.entryPath, imagineScriptPath);
});

test("WorkbenchService can smoke test the configured imagine runner", async () => {
  const appDataDir = await fs.mkdtemp(path.join(os.tmpdir(), "cw-app-"));
  const projectsRoot = await fs.mkdtemp(path.join(os.tmpdir(), "cw-projects-"));
  const service = new WorkbenchService({
    appDataDir,
    projectsRoot,
    shellExec: async (input) => {
      assert.match(input.cmd, /--help/);
      return "Usage:\n  node --import tsx scripts/main.ts --help";
    }
  });

  await service.saveSettings({
    projectRoot: projectsRoot,
    providers: [],
    imageProviders: [],
    imagineRunner: {
      enabled: true,
      command: "node",
      args: ["--import", "tsx", "/tmp/vendor/baoyu-skills/skills/baoyu-imagine/scripts/main.ts"],
      workingDirectory: "/tmp/vendor/baoyu-skills",
      outputFormat: "png",
      contract: "baoyu-image-gen"
    },
    extensions: []
  });

  const result = await service.smokeTestImagineRunner();

  assert.match(result.command, /--help/);
  assert.match(result.output, /Usage:/);
});

test("WorkbenchService runs catalog visual skills end-to-end through the CLI runner", async () => {
  const appDataDir = await fs.mkdtemp(path.join(os.tmpdir(), "cw-app-"));
  const projectsRoot = await fs.mkdtemp(path.join(os.tmpdir(), "cw-projects-"));
  const commands: string[] = [];
  const service = new WorkbenchService({
    appDataDir,
    projectsRoot,
    workspaceRoot: process.cwd(),
    shellExec: async (input) => {
      commands.push(input.cmd);
      const outputStem = input.cmd.match(/'--output-stem' '([^']+)'/)?.[1] ?? "generated";
      const outputDir = input.cmd.match(/'--output-dir' '([^']+)'/)?.[1];
      const outputPath = path.join(outputDir ?? projectsRoot, `${outputStem}.png`);
      await fs.mkdir(path.dirname(outputPath), { recursive: true });
      await fs.writeFile(outputPath, "png", "utf8");
      return JSON.stringify({ outputPath });
    }
  });

  await service.saveSettings({
    projectRoot: projectsRoot,
    providers: [],
    imageProviders: [
      {
        id: "visual",
        kind: "openai-images",
        label: "Visual",
        apiKey: "test-key",
        model: "gpt-image-1"
      }
    ],
    extensions: []
  });

  const project = await service.createProject({
    name: "Catalog Visual",
    primaryLanguage: "zh-CN"
  });

  await service.ingestSource({
    projectId: project.id,
    type: "markdown",
    content: "# Catalog Visual\n\n## 第一节\nA\n\n## 第二节\nB"
  });

  const result = await service.runCatalogVisualSkill({
    projectId: project.id,
    skillName: "baoyu-article-illustrator",
    providerId: "visual",
    dimensions: {
      style: "notion",
      palette: "warm"
    },
    sourceMode: "paste",
    articleContext: "# 本次内容\n\n## 第一节\nA\n\n## 第二节\nB"
  });

  assert.equal(result.imagePaths.length, 2);
  assert.equal(result.promptFilePaths.length, 2);
  assert.equal(result.task.artifacts.length >= 2, true);
  assert.equal(commands.length, 2);
  const generated = (await service.listProjectArtifacts(project.id)).find((item) => item.kind === "visual");
  assert.equal(generated?.kind === "visual" ? generated.edit?.sourceMode : undefined, "paste");
  assert.equal(generated?.kind === "visual" ? generated.edit?.sourceText.startsWith("# 本次内容") : false, true);
  assert.equal(generated?.kind === "visual" ? generated.edit?.dimensions.style : undefined, "notion");
  assert.ok((await fs.readFile(path.join(project.path, "content", "normalized.md"), "utf8")).includes("Catalog Visual"));
});

test("WorkbenchService runs vendored baoyu imagine skills with mapped image provider env", async () => {
  const appDataDir = await fs.mkdtemp(path.join(os.tmpdir(), "cw-app-"));
  const projectsRoot = await fs.mkdtemp(path.join(os.tmpdir(), "cw-projects-"));
  let invocation:
    | {
        cmd: string;
        cwd?: string;
        env?: Record<string, string | undefined>;
      }
    | undefined;
  const service = new WorkbenchService({
    appDataDir,
    projectsRoot,
    workspaceRoot: "/tmp/workspace",
    shellExec: async (input) => {
      invocation = input;
      return JSON.stringify({
        outputPath: `${projectsRoot}/project/skills/baoyu-imagine/generated.png`
      });
    }
  });

  await service.saveSettings({
    projectRoot: projectsRoot,
    providers: [],
    imageProviders: [
      {
        id: "visual",
        kind: "google-images",
        label: "Visual",
        apiKey: "google-secret",
        endpoint: "https://google.example.com",
        model: "gemini-image"
      }
    ],
    extensions: []
  });

  const project = await service.createProject({
    name: "Vendored Runner",
    primaryLanguage: "zh-CN"
  });

  const result = await service.runVendoredSkill({
    skillName: "baoyu-imagine",
    projectId: project.id,
    providerId: "visual",
    params: {
      "--prompt-file": "/tmp/project/prompt.txt",
      "--output-stem": "generated",
      "--provider": "google"
    }
  });

  assert.match(invocation?.cmd ?? "", /baoyu-imagine\/scripts\/main\.ts/);
  assert.match(invocation?.cmd ?? "", /--output-dir/);
  assert.equal(invocation?.env?.GOOGLE_API_KEY, "google-secret");
  assert.equal(invocation?.env?.GEMINI_API_KEY, "google-secret");
  assert.equal(invocation?.env?.GOOGLE_BASE_URL, "https://google.example.com");
  assert.equal(invocation?.env?.GOOGLE_IMAGE_MODEL, "gemini-image");
  assert.equal(result.outputPath?.endsWith("/generated.png"), true);
  assert.equal(result.task.status, "completed");
  assert.equal(result.task.artifacts[0]?.path.endsWith("/generated.png"), true);
});

test("WorkbenchService enhances content through the vendored baoyu format markdown CLI", async () => {
  const appDataDir = await fs.mkdtemp(path.join(os.tmpdir(), "cw-app-"));
  const projectsRoot = await fs.mkdtemp(path.join(os.tmpdir(), "cw-projects-"));
  let invocation:
    | {
        cmd: string;
        cwd?: string;
        env?: Record<string, string | undefined>;
      }
    | undefined;
  const service = new WorkbenchService({
    appDataDir,
    projectsRoot,
    workspaceRoot: "/tmp/workspace",
    shellExec: async (input) => {
      invocation = input;
      const match = input.cmd.match(/'([^']+enhanced-format\.md)'/);
      const outputPath = match?.[1];
      if (!outputPath) {
        throw new Error(`Missing enhance output path in command: ${input.cmd}`);
      }

      const existing = await fs.readFile(outputPath, "utf8");
      await fs.writeFile(outputPath, `${existing}\n> formatted\n`, "utf8");
      return "";
    }
  });

  const project = await service.createProject({
    name: "Format Markdown",
    primaryLanguage: "zh-CN"
  });

  await service.ingestSource({
    projectId: project.id,
    type: "markdown",
    content: "# Format Markdown\n\n原始内容。"
  });

  const result = await service.enhanceContent({
    projectId: project.id,
    quotes: true,
    spacing: false,
    emphasis: true
  });

  assert.match(invocation?.cmd ?? "", /baoyu-format-markdown\/scripts\/main\.ts/);
  assert.match(invocation?.cmd ?? "", /enhanced-format\.md/);
  assert.match(invocation?.cmd ?? "", /--quotes/);
  assert.match(invocation?.cmd ?? "", /--no-spacing/);
  assert.doesNotMatch(invocation?.cmd ?? "", /--emphasis/);
  assert.equal(result.outputPath.endsWith("/enhanced-format.md"), true);
  assert.match(result.text, /> formatted/);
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

test("WorkbenchService injects Google image provider env into imagine runner execution", async () => {
  const appDataDir = await fs.mkdtemp(path.join(os.tmpdir(), "cw-app-"));
  const projectsRoot = await fs.mkdtemp(path.join(os.tmpdir(), "cw-projects-"));
  let capturedEnv: Record<string, string | undefined> | undefined;
  const service = new WorkbenchService({
    appDataDir,
    projectsRoot,
    shellExec: async (input) => {
      capturedEnv = input.env;
      const outputMatch = input.cmd.match(/'--image'\s+'([^']+)'/);
      const outputPath = outputMatch?.[1];
      if (!outputPath) {
        throw new Error("Missing output path");
      }

      await fs.mkdir(path.dirname(outputPath), { recursive: true });
      await fs.writeFile(outputPath, Buffer.from("png"), "utf8");
      return JSON.stringify({
        outputPath,
        mimeType: "image/png",
        extension: "png"
      });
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
    imagineRunner: {
      enabled: true,
      command: "node",
      args: ["--import", "tsx", "/tmp/vendor/baoyu-skills/skills/baoyu-imagine/scripts/main.ts"],
      workingDirectory: "/tmp/vendor/baoyu-skills",
      outputFormat: "png",
      contract: "baoyu-image-gen"
    },
    extensions: []
  });

  const project = await service.createProject({
    name: "Gemini Visual",
    primaryLanguage: "zh-CN"
  });

  await service.ingestSource({
    projectId: project.id,
    type: "text",
    content: "# Gemini Visual\n\nGenerate with Google image provider."
  });

  const result = await service.generateVisual({
    projectId: project.id,
    kind: "cover",
    providerId: "visual-gemini"
  });

  assert.equal(capturedEnv?.GOOGLE_API_KEY, "google-secret");
  assert.equal(capturedEnv?.GEMINI_API_KEY, "google-secret");
  assert.equal(capturedEnv?.GOOGLE_IMAGE_MODEL, "gemini-3-pro-image-preview");
  assert.equal(capturedEnv?.GOOGLE_BASE_URL, "https://generativelanguage.googleapis.com/v1beta");
  assert.equal(path.basename(result.imagePath), "generated.png");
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
    imagineRunner: undefined,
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
    assert.equal(artifacts[0].skillName, "baoyu-slide-deck");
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

test("runCatalogVisualSkill decrypts enc:-prefixed apiKey before injecting env", async () => {
  const appDataDir = await fs.mkdtemp(path.join(os.tmpdir(), "cw-app-"));
  const projectsRoot = await fs.mkdtemp(path.join(os.tmpdir(), "cw-projects-"));
  const envSnapshots: Array<Record<string, string | undefined> | undefined> = [];
  const service = new WorkbenchService({
    appDataDir,
    projectsRoot,
    workspaceRoot: process.cwd(),
    decryptApiKey: (encrypted) =>
      encrypted.startsWith("enc:") ? encrypted.slice(4) : encrypted,
    shellExec: async (input) => {
      envSnapshots.push(input.env);
      const outputStem = input.cmd.match(/'--output-stem' '([^']+)'/)?.[1] ?? "generated";
      const outputDir = input.cmd.match(/'--output-dir' '([^']+)'/)?.[1];
      const outputPath = path.join(outputDir ?? projectsRoot, `${outputStem}.png`);
      await fs.mkdir(path.dirname(outputPath), { recursive: true });
      await fs.writeFile(outputPath, "png", "utf8");
      return JSON.stringify({ outputPath });
    }
  });

  await service.saveSettings({
    projectRoot: projectsRoot,
    providers: [],
    imageProviders: [
      {
        id: "visual-enc",
        kind: "google-images",
        label: "Enc Provider",
        apiKey: "enc:google-real-secret",
        endpoint: "https://google.example.com",
        model: "gemini-image"
      }
    ],
    extensions: []
  });

  const project = await service.createProject({
    name: "Enc Catalog",
    primaryLanguage: "zh-CN"
  });

  await service.ingestSource({
    projectId: project.id,
    type: "markdown",
    content: "# Enc\n\n## 第一节\nA"
  });

  await service.runCatalogVisualSkill({
    projectId: project.id,
    skillName: "baoyu-article-illustrator",
    providerId: "visual-enc",
    dimensions: { style: "notion", palette: "warm" }
  });

  assert.ok(envSnapshots.length >= 1);
  const firstEnv = envSnapshots[0];
  assert.equal(firstEnv?.GOOGLE_API_KEY, "google-real-secret");
  assert.equal(firstEnv?.GEMINI_API_KEY, "google-real-secret");
  assert.equal(firstEnv?.GOOGLE_API_KEY?.startsWith("enc:"), false);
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
