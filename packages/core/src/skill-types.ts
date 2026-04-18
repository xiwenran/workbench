/* ================================================================
   WORKBENCH SKILL — 结构化工作流定义
   一个 Skill 是一组步骤的有名字的组合，每步对应工作台的一个原子能力
   ================================================================ */

// ── Step 类型 ───────────────────────────────────────────────────

export interface EnhanceStep {
  type: "enhance";
  mode: "polish" | "summarize" | "expand";
  providerId?: string;
}

export interface TranslateStep {
  type: "translate";
  targetLanguage: string;
  mode?: "quick" | "standard" | "refined";
  providerId?: string;
}

export interface VisualStep {
  type: "visual";
  kind: "cover" | "infographic" | "xhs" | "illustrator" | "comic";
  preset?: string;
  providerId?: string;
}

export interface ExportStep {
  type: "export";
  format: "html" | "pptx";
}

export interface CatalogVisualStep {
  type: "catalog-visual";
  skillName: string;
  dimensions: Record<string, string>;
  providerId?: string;
  aspectRatio?: string;
}

export interface VendoredSkillStep {
  type: "skill";
  name: string;
  params: Record<string, string | number | boolean>;
  providerId?: string;
}

export type SkillStep =
  | EnhanceStep
  | TranslateStep
  | VisualStep
  | ExportStep
  | CatalogVisualStep
  | VendoredSkillStep;

// ── Skill 定义 ──────────────────────────────────────────────────

export interface WorkbenchSkill {
  id: string;
  name: string;
  description: string;
  version?: string;
  category?: string;
  icon?: string;
  steps: SkillStep[];
}

// ── 运行进度 ─────────────────────────────────────────────────────

export type SkillStepStatus = "pending" | "running" | "done" | "failed";

export interface SkillRunProgress {
  skillId: string;
  stepIndex: number;
  stepTotal: number;
  stepName: string;
  status: SkillStepStatus;
  error?: string;
}
