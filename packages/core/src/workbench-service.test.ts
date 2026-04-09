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
