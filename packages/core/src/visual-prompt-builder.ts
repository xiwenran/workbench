import type { SkillCatalog, SkillCatalogOption } from "./skill-catalog-types.js";

export interface BuildVisualPromptInput {
  catalog: SkillCatalog;
  dimensions: Record<string, string>;
  articleContext?: string;
  aspectRatio?: string;
}

export interface VisualPromptResult {
  prompt: string;
  aspectRatio: string;
  perImagePrompts?: string[];
}

function normalizeArticleContext(articleContext: string | undefined) {
  if (!articleContext) {
    return undefined;
  }

  const trimmed = articleContext.trim();
  if (!trimmed) {
    return undefined;
  }

  return trimmed;
}

function resolveOption(
  catalog: SkillCatalog,
  key: string,
  value: string | undefined
): { option: SkillCatalogOption; label: string; value: string } | undefined {
  if (value === undefined) {
    return undefined;
  }

  const dimension = catalog.dimensions.find((item) => item.key === key);
  if (!dimension) {
    throw new Error(`Unknown dimension: ${key}`);
  }

  const option = dimension.options.find((item) => item.value === value);
  if (!option) {
    throw new Error(`Invalid option for dimension ${key}: ${value}`);
  }

  return { option, label: dimension.label, value };
}

function resolveAspectRatio(catalog: SkillCatalog, requested?: string) {
  const supported = catalog.aspectRatios.map((item) => item.value);
  if (requested) {
    if (!supported.includes(requested)) {
      throw new Error(`Unsupported aspect ratio: ${requested}`);
    }
    return requested;
  }

  return (
    catalog.aspectRatios.find((item) => item.default)?.value ??
    catalog.aspectRatios[0]?.value ??
    "1:1"
  );
}

function splitArticleSections(articleContext: string) {
  const normalized = articleContext.trim();
  const headingMatches = [...normalized.matchAll(/^##\s+(.+)$/gm)];
  if (headingMatches.length === 0) {
    return [];
  }

  return headingMatches.map((match, index) => {
    const start = match.index ?? 0;
    const end = headingMatches[index + 1]?.index ?? normalized.length;
    return normalized.slice(start, end).trim();
  });
}

function readBasePrompt(catalog: SkillCatalog) {
  const prompt = catalog.inlineBasePrompt?.trim();
  if (!prompt) throw new Error(`做图说明缺失：${catalog.skillName}`);
  return prompt;
}

function buildDimensionsSection(catalog: SkillCatalog, dimensions: Record<string, string>) {
  const lines = ["## User Selected Dimensions"];

  for (const dimension of catalog.dimensions) {
    const value = dimensions[dimension.key] ?? dimension.default;
    const resolved = resolveOption(catalog, dimension.key, value);

    if (!resolved) {
      continue;
    }

    lines.push(`- ${resolved.label}: ${resolved.option.label} (${resolved.value})。${resolved.option.description ?? ""}`);
  }

  return lines.join("\n");
}

function validateDimensions(catalog: SkillCatalog, dimensions: Record<string, string>) {
  for (const key of Object.keys(dimensions)) {
    if (!catalog.dimensions.some((item) => item.key === key)) throw new Error(`旧参数或未知参数，请重新选择：${key}`);
  }
  for (const dimension of catalog.dimensions) {
    const rawValue = dimensions[dimension.key] ?? dimension.default;
    if (!rawValue) {
      if (dimension.required) {
        throw new Error(`Missing required dimension: ${dimension.key}`);
      }
      continue;
    }

    resolveOption(catalog, dimension.key, rawValue);
  }
}

function buildPrompt(basePrompt: string, dimensionsSection: string, articleContext?: string) {
  const sections = [basePrompt.trim(), dimensionsSection];

  if (articleContext) {
    sections.push(`## Article Context\n${articleContext}`);
  }

  return sections.join("\n\n").trim();
}

export async function buildVisualPrompt(input: BuildVisualPromptInput): Promise<VisualPromptResult> {
  validateDimensions(input.catalog, input.dimensions);

  const basePrompt = readBasePrompt(input.catalog);
  const articleContext = normalizeArticleContext(input.articleContext);
  const prompt = buildPrompt(
    basePrompt,
    buildDimensionsSection(input.catalog, input.dimensions),
    articleContext
  );
  const aspectRatio = resolveAspectRatio(input.catalog, input.aspectRatio);

  if (!input.catalog.multiImage) {
    return { prompt, aspectRatio };
  }

  const countKey = input.catalog.multiImageSpec?.countKey;
  if (countKey) {
    const total = Number(input.dimensions[countKey] ?? input.catalog.dimensions.find((item) => item.key === countKey)?.default ?? 0);
    const perImagePrompts = Array.from({ length: total }, (_, index) =>
      `${prompt}\n\n## Image Index ${index + 1}/${total}\n当前只生成第 ${index + 1} 张。先按总张数规划整组信息，再呈现本张对应内容；内容顺序和视觉规范跨图一致，每张承担不同的表达任务。${total > 1 ? index === 0 ? "本张建立主题与阅读目标。" : index === total - 1 ? "本张收束要点与结论。" : "本张按顺序展开中间内容，避免重复首尾页。" : "本张完整呈现主题。"}`
    );
    return { prompt, aspectRatio, perImagePrompts };
  }

  if (articleContext) {
    const sections = splitArticleSections(articleContext);
    if (sections.length > 0) {
      const maxCount = input.catalog.multiImageSpec?.maxCount;
      const clipped = maxCount && sections.length > maxCount
        ? sections.slice(0, maxCount)
        : sections;
      const perImagePrompts = clipped.map(
        (section, index) =>
          `${prompt}\n\n## Image Index ${index + 1}/${clipped.length}\n\n${section}`
      );
      return { prompt, aspectRatio, perImagePrompts };
    }
  }

  return { prompt, aspectRatio, perImagePrompts: [`${prompt}\n\n## Image Index 1/1`] };
}
