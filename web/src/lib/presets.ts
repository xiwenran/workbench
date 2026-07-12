import type { AppSettings, ImageProviderSecretConfig, ProviderSecretConfig } from "@core/types.js";
import { createImagineRunnerPreset } from "./imagine-runner-preset.js";

export type VisualPreset = "editorial" | "social" | "clean" | "dramatic";

export const EMPTY_SETTINGS: AppSettings = {
  projectRoot: "",
  providers: [],
  imageProviders: [],
  imagineRunner: undefined,
  extensions: []
};

export const EMPTY_PROVIDER: ProviderSecretConfig = {
  id: "",
  kind: "openai-compatible",
  label: "",
  endpoint: "",
  apiKey: "",
  model: ""
};

export function providerTemplate(seed: number): ProviderSecretConfig {
  return {
    ...EMPTY_PROVIDER,
    id: `provider-${seed}`,
    label: `AI 连接 ${seed}`
  };
}

export function extensionTemplate(seed: number) {
  return {
    url: `http://127.0.0.1:${4100 + seed}`
  };
}

export function imageProviderTemplate(seed: number): ImageProviderSecretConfig {
  return {
    id: `image-provider-${seed}`,
    kind: "openai-images",
    label: `出图服务 ${seed}`,
    endpoint: "",
    apiKey: "",
    model: "gpt-image-1",
    size: "1536x1024"
  };
}

export function imagineRunnerTemplate(workspaceRoot: string) {
  return createImagineRunnerPreset(workspaceRoot);
}

export function defaultSettingsDraft(settings: AppSettings, workspaceRoot: string): AppSettings {
  return {
    projectRoot: settings.projectRoot,
    providers: settings.providers.length > 0 ? settings.providers : [providerTemplate(1)],
    imageProviders: settings.imageProviders.length > 0 ? settings.imageProviders : [imageProviderTemplate(1)],
    imagineRunner: settings.imagineRunner ?? imagineRunnerTemplate(workspaceRoot),
    extensions: settings.extensions.length > 0 ? settings.extensions : [extensionTemplate(1)]
  };
}

export function initialProviderId(settings: AppSettings) {
  return settings.providers[0]?.id ?? "";
}

export function initialImageProviderId(settings: AppSettings) {
  return settings.imageProviders[0]?.id ?? "";
}

/** 服务网址里带 volces.com 的，判定为「火山方舟」系（文字/出图共用），用来决定模型下拉给哪套选项 */
export function isVolcanoEndpoint(endpoint?: string): boolean {
  return !!endpoint && endpoint.includes("volces.com");
}

export const TEXT_MODEL_OPTIONS_VOLCANO = ["ark-code-latest", "doubao-seed-1-6-250615"];
export const TEXT_MODEL_OPTIONS_GENERIC = ["gpt-4o", "gpt-4o-mini", "deepseek-chat"];
export const IMAGE_MODEL_OPTIONS_VOLCANO = ["doubao-seedream-5.0-lite"];
export const IMAGE_MODEL_OPTIONS_GENERIC = ["gpt-image-1", "dall-e-3"];
export const IMAGE_SIZE_OPTIONS = ["1024x1024", "1536x1024", "1024x1536"];

export function resolveVisualPreset(preset: VisualPreset) {
  if (preset === "social") {
    return {
      mood: "bright",
      style: "social storytelling",
      label: "适合社交分享"
    };
  }

  if (preset === "clean") {
    return {
      mood: "calm",
      style: "clean minimal",
      label: "简洁清爽"
    };
  }

  if (preset === "dramatic") {
    return {
      mood: "dramatic",
      style: "cinematic",
      label: "视觉冲击更强"
    };
  }

  return {
    mood: "warm",
    style: "editorial",
    label: "推荐，像杂志封面"
  };
}

export function buildProviderPreset(
  template: "openai-compatible" | "volcano-ark",
  index: number
): ProviderSecretConfig {
  if (template === "volcano-ark") {
    return {
      id: `provider-${index + 1}`,
      kind: "openai-compatible",
      label: "火山方舟",
      endpoint: "https://ark.cn-beijing.volces.com/api/plan/v3",
      apiKey: "",
      model: "ark-code-latest"
    };
  }

  return {
    id: `provider-${index + 1}`,
    kind: "openai-compatible",
    label: "通用 AI 服务",
    endpoint: "https://api.openai.com/v1",
    apiKey: "",
    model: "gpt-5.1-mini"
  };
}

export function buildImageProviderPreset(
  template: "google-gemini" | "openai-images" | "openai-compatible" | "volcano-ark",
  index: number
): ImageProviderSecretConfig {
  if (template === "volcano-ark") {
    return {
      id: `image-provider-${index + 1}`,
      kind: "openai-images",
      label: "火山方舟出图",
      endpoint: "https://ark.cn-beijing.volces.com/api/plan/v3",
      apiKey: "",
      model: "doubao-seedream-5.0-lite",
      size: "1536x1024"
    };
  }

  if (template === "google-gemini") {
    return {
      id: `image-provider-${index + 1}`,
      kind: "google-images",
      label: "Google 官方出图",
      endpoint: "https://generativelanguage.googleapis.com/v1beta",
      apiKey: "",
      model: "gemini-3-pro-image-preview",
      size: "1536x1024"
    };
  }

  if (template === "openai-compatible") {
    return {
      id: `image-provider-${index + 1}`,
      kind: "openai-images",
      label: "通用出图服务",
      endpoint: "",
      apiKey: "",
      model: "gpt-image-1",
      size: "1536x1024"
    };
  }

  return {
    id: `image-provider-${index + 1}`,
    kind: "openai-images",
    label: "OpenAI 官方出图",
    endpoint: "https://api.openai.com/v1",
    apiKey: "",
    model: "gpt-image-1",
    size: "1536x1024"
  };
}
