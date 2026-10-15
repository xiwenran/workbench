export type SkillCatalogKind = "visual";

export interface SkillCatalogOption {
  value: string;
  label: string;
  previewUrl?: string;
  previewPages?: Array<{ url: string; label: string }>;
  description?: string;
}

export interface SkillDimension {
  key: string;
  label: string;
  required: boolean;
  default?: string;
  options: SkillCatalogOption[];
}

export interface SkillAspectRatio {
  value: string;
  label: string;
  default?: boolean;
}

export interface SkillQuickPreset {
  id: string;
  label: string;
  description?: string;
  dimensions: Record<string, string>;
}

export interface SkillMultiImageSpec {
  minCount: number;
  maxCount: number;
  countKey?: string;
  description?: string;
}

export interface SkillCatalog {
  skillName: string;
  displayName: string;
  kind: SkillCatalogKind;
  aspectRatios: SkillAspectRatio[];
  multiImage: boolean;
  multiImageSpec?: SkillMultiImageSpec;
  dimensions: SkillDimension[];
  inlineBasePrompt?: string;
  quickPresets: SkillQuickPreset[];
}
