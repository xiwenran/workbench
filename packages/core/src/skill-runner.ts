import type {
  CatalogVisualStep,
  EnhanceStep,
  ExportStep,
  SkillRunProgress,
  SkillStep,
  TranslateStep,
  VisualStep,
  WorkbenchSkill,
} from "./skill-types.js";

/* ================================================================
   SkillRunner
   接收一个 WorkbenchSkill 定义，依次执行每个 step，
   每步完成后调用 onProgress 回调。
   ================================================================ */

/** 最小化服务接口 —— SkillRunner 只需要这几个方法 */
export interface SkillServiceAdapter {
  enhanceContent(input: {
    projectId: string;
    providerId: string;
    mode: "polish" | "summarize" | "expand";
  }): Promise<{ text: string; outputPath: string }>;

  translateProject(input: {
    projectId: string;
    providerId: string;
    targetLanguage: string;
    mode: "quick" | "standard" | "refined";
  }): Promise<{ outputPath: string }>;

  generateVisual(input: {
    projectId: string;
    kind: "cover" | "infographic" | "xhs" | "illustrator" | "comic";
    providerId?: string;
    options?: { mood?: string; style?: string };
  }): Promise<{ imagePath: string; imagePaths: string[] }>;

  runCatalogVisualSkill(input: {
    skillName: string;
    dimensions: Record<string, string>;
    projectId: string;
    providerId?: string;
    aspectRatio?: string;
    extraRequirements?: string;
  }): Promise<{ imagePaths: string[]; promptFilePaths: string[] }>;

  exportHtml(input: { projectId: string }): Promise<{ outputPath: string }>;

  exportPptx(input: { projectId: string }): Promise<{ outputPath: string }>;

  runVendoredSkill(input: {
    skillName: string;
    params: Record<string, string | number | boolean>;
    projectId: string;
    providerId?: string;
  }): Promise<{ outputPath?: string; outputPaths?: string[] }>;

  /** 返回第一个可用 LLM provider 的 ID */
  getDefaultProviderId(): string | undefined;

  /** 返回第一个可用图片 provider 的 ID */
  getDefaultImageProviderId(): string | undefined;
}

function stepLabel(step: SkillStep): string {
  switch (step.type) {
    case "enhance":
      return { polish: "AI 润色", summarize: "AI 提炼摘要", expand: "AI 扩展内容" }[step.mode] ?? "AI 润色";
    case "translate":
      return `翻译 → ${step.targetLanguage}`;
    case "visual":
      return { cover: "生成封面图", xhs: "生成小红书图", infographic: "生成信息图", illustrator: "生成文章插图", comic: "生成漫画" }[step.kind] ?? "生成图片";
    case "export":
      return step.format === "html" ? "导出网页" : "导出幻灯片";
    case "catalog-visual":
      return `运行 ${step.skillName}`;
    case "skill":
      return step.name;
  }
}

export class SkillRunner {
  constructor(private readonly service: SkillServiceAdapter) {}

  async run(
    skill: WorkbenchSkill,
    projectId: string,
    onProgress?: (progress: SkillRunProgress) => void
  ): Promise<void> {
    const total = skill.steps.length;

    for (let i = 0; i < total; i++) {
      const step = skill.steps[i];
      const name = stepLabel(step);

      onProgress?.({
        skillId: skill.id,
        stepIndex: i,
        stepTotal: total,
        stepName: name,
        status: "running",
      });

      try {
        await this.executeStep(step, projectId);
      } catch (err) {
        const error = err instanceof Error ? err.message : String(err);
        onProgress?.({
          skillId: skill.id,
          stepIndex: i,
          stepTotal: total,
          stepName: name,
          status: "failed",
          error,
        });
        throw Object.assign(new Error(`步骤 ${i + 1}「${name}」失败：${error}`), {
          stepIndex: i,
        });
      }

      onProgress?.({
        skillId: skill.id,
        stepIndex: i,
        stepTotal: total,
        stepName: name,
        status: "done",
      });
    }
  }

  private async executeStep(step: SkillStep, projectId: string): Promise<void> {
    switch (step.type) {
      case "enhance":
        await this.runEnhance(step, projectId);
        break;
      case "translate":
        await this.runTranslate(step, projectId);
        break;
      case "visual":
        await this.runVisual(step, projectId);
        break;
      case "export":
        await this.runExport(step, projectId);
        break;
      case "catalog-visual":
        await this.runCatalogVisual(step, projectId);
        break;
      case "skill":
        await this.runVendoredSkill(step, projectId);
        break;
    }
  }

  private async runEnhance(step: EnhanceStep, projectId: string): Promise<void> {
    const providerId = step.providerId ?? this.service.getDefaultProviderId();
    if (!providerId) throw new Error("没有可用的 AI 服务，请在设置里连接 AI。");
    await this.service.enhanceContent({ projectId, providerId, mode: step.mode });
  }

  private async runTranslate(step: TranslateStep, projectId: string): Promise<void> {
    const providerId = step.providerId ?? this.service.getDefaultProviderId();
    if (!providerId) throw new Error("没有可用的 AI 服务，请在设置里连接 AI。");
    await this.service.translateProject({
      projectId,
      providerId,
      targetLanguage: step.targetLanguage,
      mode: step.mode ?? "standard",
    });
  }

  private async runVisual(step: VisualStep, projectId: string): Promise<void> {
    const providerId = step.providerId ?? this.service.getDefaultImageProviderId();
    await this.service.generateVisual({
      projectId,
      kind: step.kind,
      providerId,
    });
  }

  private async runExport(step: ExportStep, projectId: string): Promise<void> {
    if (step.format === "pptx") {
      await this.service.exportPptx({ projectId });
    } else {
      await this.service.exportHtml({ projectId });
    }
  }

  private async runCatalogVisual(step: CatalogVisualStep, projectId: string): Promise<void> {
    const providerId = step.providerId ?? this.service.getDefaultImageProviderId();
    await this.service.runCatalogVisualSkill({
      skillName: step.skillName,
      dimensions: step.dimensions,
      projectId,
      providerId,
      aspectRatio: step.aspectRatio
    });
  }

  private async runVendoredSkill(
    step: Extract<SkillStep, { type: "skill" }>,
    projectId: string
  ): Promise<void> {
    await this.service.runVendoredSkill({
      skillName: step.name,
      params: step.params,
      projectId,
      providerId: step.providerId
    });
  }
}
