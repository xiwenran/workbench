import fs from "node:fs/promises";
import path from "node:path";

import { createSkillCliRunner, type ExecLike } from "./skill-cli-runner.js";
import { BAOYU_IMAGINE_SKILL_SCHEMA } from "./skill-schemas/baoyu-imagine.js";
import { readSkillCatalog } from "./skill-catalog-reader.js";
import { buildVisualPrompt } from "./visual-prompt-builder.js";
import { createImageProvider } from "./image-provider-factory.js";
import type { CodexNativeWorkflow, NativeWorkflowScopeReader } from "./codex-native-workflow.js";
import type { AppSettings, ProjectRecord } from "./types.js";

export interface RunCatalogVisualInput {
  nativeWorkflow?: CodexNativeWorkflow;
  nativeScope?: NativeWorkflowScopeReader;
  skillName: string;
  dimensions: Record<string, string>;
  projectId: string;
  projectPath: string;
  workspaceRoot: string;
  vendorRoot: string;
  settings: AppSettings;
  shellExec: ExecLike;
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

function buildImagineEnv(
  settings: AppSettings,
  providerId?: string,
  resolveKey?: (value: string | undefined) => string | undefined
) {
  const provider = resolveImageProvider(settings, providerId);
  if (!provider) {
    return undefined;
  }

  const apiKey = resolveKey ? resolveKey(provider.apiKey) : provider.apiKey;

  if (provider.kind === "google-images") {
    return {
      GOOGLE_API_KEY: apiKey,
      GEMINI_API_KEY: apiKey,
      GOOGLE_BASE_URL: provider.endpoint,
      GOOGLE_IMAGE_MODEL: provider.model
    };
  }

  return {
    OPENAI_API_KEY: apiKey,
    OPENAI_BASE_URL: provider.endpoint,
    OPENAI_IMAGE_MODEL: provider.model
  };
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
    const catalog = await readSkillCatalog(input.vendorRoot, input.skillName);
    const baseContext = await loadArticleContext(input.projectPath, input.articleContext);
    const articleContext = input.extraRequirements?.trim()
      ? `${baseContext}\n\n---\n额外要求：${input.extraRequirements.trim()}`
      : baseContext;
    const promptResult = await buildVisualPrompt({
      catalog,
      dimensions: input.dimensions,
      articleContext,
      aspectRatio: input.aspectRatio,
      vendorRoot: input.vendorRoot
    });

    const outputDir = path.join(input.projectPath, "visuals");
    await fs.mkdir(outputDir, { recursive: true });

    const runner = createSkillCliRunner({
      workspaceRoot: input.workspaceRoot,
      execLike: input.shellExec
    });

    const timestamp = Date.now();
    const promptFilePaths: string[] = [];
    const imagePaths: string[] = [];
    const promptList = promptResult.perImagePrompts ?? [promptResult.prompt];

    // codex-cli 出图不经 baoyu-imagine CLI（它只会调用 OpenAI 兼容接口）；直接走
    // image-provider-factory 驱动本机 codex exec，与「测试出图」走同一条真实生成路径。
    const resolvedImageProvider = resolveImageProvider(input.settings, input.providerId);
    const useCodexCli = Boolean(input.nativeWorkflow) || resolvedImageProvider?.kind === "codex-cli";
    if (input.nativeWorkflow && !resolvedImageProvider) throw new Error("内置 Codex 图片连接不存在");
    const codexImageProvider = useCodexCli ? createImageProvider(resolvedImageProvider!, fetch, input.nativeWorkflow, input.nativeScope) : undefined;

    for (const [index, prompt] of promptList.entries()) {
      const suffix = index + 1;
      const promptFilePath = path.join(
        outputDir,
        `prompt-${input.skillName}-${timestamp}-${suffix}.md`
      );
      const outputStem = `${input.skillName}-${timestamp}-${suffix}`;
      await fs.writeFile(promptFilePath, `${prompt.trim()}\n`, "utf8");
      promptFilePaths.push(promptFilePath);

      if (codexImageProvider) {
        const generated = await codexImageProvider.generate({ prompt, size: promptResult.aspectRatio });
        const outputPath = path.join(outputDir, `${outputStem}.${generated.extension}`);
        await fs.writeFile(outputPath, generated.binary);
        imagePaths.push(outputPath);
        continue;
      }

      if (input.nativeWorkflow) throw new Error("内置 Codex 不支持旧图片 CLI 回退");
      const result = await runner.run({
        schema: BAOYU_IMAGINE_SKILL_SCHEMA,
        params: {
          "--prompt-file": promptFilePath,
          "--output-dir": outputDir,
          "--output-stem": outputStem,
          "--ar": promptResult.aspectRatio
        },
        projectId: input.projectId,
        outputDir,
        env: buildImagineEnv(input.settings, input.providerId, input.resolveKey)
      });

      if (!result.outputPath) {
        throw new Error(`baoyu-imagine did not return an output path for image ${suffix}`);
      }

      imagePaths.push(result.outputPath);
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
