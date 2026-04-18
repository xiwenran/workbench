export type SkillParamType = "text" | "number" | "select" | "file" | "toggle" | "textarea";

export interface SkillParamOption {
  value: string;
  label: string;
}

export interface SkillParamDef {
  key: string;
  label: string;
  type: SkillParamType;
  falseKey?: string;
  position?: number;
  required?: boolean;
  default?: string | number | boolean;
  options?: SkillParamOption[];
  placeholder?: string;
  help?: string;
  showWhen?: { key: string; equals: string | number | boolean };
}

export interface EnvMappingRule {
  envKey: string;
  source:
    | { from: "imageProvider"; field: "apiKey" | "endpoint" | "model" }
    | { from: "llmProvider"; field: "apiKey" | "endpoint" | "model" }
    | { from: "literal"; value: string };
  when?: {
    kind: "openai-images" | "google-images" | "openai-compatible" | "anthropic" | "gemini";
  };
}

export interface SkillOutputDef {
  kind: "image" | "text" | "html" | "pptx" | "json";
  pathFrom: "stdoutJsonField" | "outputDir";
  field?: string;
  destinationHint?: string;
}

export interface SkillParamSchema {
  skillName: string;
  displayName: string;
  category: "visual" | "text" | "export" | "import" | "publish";
  cliRelativePath: string;
  runtime: "node-tsx" | "bun";
  params: SkillParamDef[];
  envMapping?: EnvMappingRule[];
  outputs: SkillOutputDef[];
}
