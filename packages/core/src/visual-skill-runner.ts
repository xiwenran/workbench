import fs from "node:fs/promises";
import path from "node:path";

import { randomUUID } from "node:crypto";
import { readSkillCatalog } from "./skill-catalog-reader.js";
import { buildVisualPrompt } from "./visual-prompt-builder.js";
import { createImageProvider } from "./image-provider-factory.js";
import type { CodexNativeWorkflow, NativeWorkflowScopeReader } from "./codex-native-workflow.js";
import type { AppSettings } from "./types.js";

export interface RunCatalogVisualInput {
  nativeWorkflow?: CodexNativeWorkflow;
  nativeScope?: NativeWorkflowScopeReader;
  skillName: string;
  dimensions: Record<string, string>;
  projectId: string;
  projectPath: string;
  settings: AppSettings;
  providerId?: string;
  aspectRatio?: string;
  articleContext?: string;
  extraRequirements?: string;
  resolveKey?: (value: string | undefined) => string | undefined;
}

export interface RunCatalogVisualResult {
  imagePaths: string[];
  promptFilePaths: string[];
}

function resolveImageProvider(settings: AppSettings, providerId?: string) {
  if (!providerId) {
    return settings.imageProviders[0];
  }

  return settings.imageProviders.find((item) => item.id === providerId);
}

async function loadArticleContext(
  projectPath: string,
  provided?: string
) {
  if (provided && provided.trim()) {
    return provided.trim();
  }

  const normalizedPath = path.join(projectPath, "content", "normalized.md");
  return fs.readFile(normalizedPath, "utf8");
}

export async function runCatalogVisual(input: RunCatalogVisualInput): Promise<RunCatalogVisualResult> {
  try {
    const catalog = await readSkillCatalog(input.skillName);
    const baseContext = await loadArticleContext(input.projectPath, input.articleContext);
    const articleContext = input.extraRequirements?.trim()
      ? `${baseContext}\n\n---\n额外要求：${input.extraRequirements.trim()}`
      : baseContext;
    const promptResult = await buildVisualPrompt({
      catalog,
      dimensions: input.dimensions,
      articleContext,
      aspectRatio: input.aspectRatio
    });

    const outputDir = path.join(input.projectPath, "visuals");
    await fs.mkdir(outputDir, { recursive: true });

    const timestamp = randomUUID();
    const promptFilePaths: string[] = [];
    const imagePaths: string[] = [];
    const promptList = promptResult.perImagePrompts ?? [promptResult.prompt];
    const selected = resolveImageProvider(input.settings, input.providerId);
    if (!selected) throw new Error("图片连接不存在，请先连接出图服务");
    const config = { ...selected, apiKey: input.resolveKey ? input.resolveKey(selected.apiKey) : selected.apiKey };
    const imageProvider = createImageProvider(config, fetch, input.nativeWorkflow, input.nativeScope);

    for (const [index, prompt] of promptList.entries()) {
      const suffix = index + 1;
      const promptFilePath = path.join(
        outputDir,
        `prompt-${input.skillName}-${timestamp}-${suffix}.md`
      );
      const outputStem = `${input.skillName}-${timestamp}-${suffix}`;
      await fs.writeFile(promptFilePath, `${prompt.trim()}\n`, "utf8");
      promptFilePaths.push(promptFilePath);

      const size = !input.nativeWorkflow && selected.kind === "openai-images"
        ? promptResult.aspectRatio === "1:1" ? "1024x1024" : Number(promptResult.aspectRatio.split(":")[0]) > Number(promptResult.aspectRatio.split(":")[1]) ? "1536x1024" : "1024x1536"
        : promptResult.aspectRatio;
      const generated = await imageProvider.generate({ prompt, size });
      if (!/^(png|jpe?g|webp)$/.test(generated.extension) || !generated.binary.byteLength) throw new Error("出图服务返回了无效图片");
      const outputPath = path.join(outputDir, `${outputStem}.${generated.extension}`);
      await fs.writeFile(outputPath, generated.binary);
      imagePaths.push(outputPath);
    }

    return {
      imagePaths,
      promptFilePaths
    };
  } catch (error) {
    throw new Error(`[visual-skill-runner] ${input.skillName}: ${error instanceof Error ? error.message : String(error)}`, {
      cause: error
    });
  }
}
