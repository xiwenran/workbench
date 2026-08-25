import type { ImageProviderSecretConfig, ProviderSecretConfig } from "@core/types.js";

export type AppTab = "library" | "content" | "translate" | "visual" | "exports" | "settings";
export type SettingsSection = "workspace" | "llm" | "image" | "runner" | "vendor" | "extensions";

export function toFileUrl(filePath: string) {
  if (filePath.startsWith("http://") || filePath.startsWith("https://") || filePath.startsWith("/api/")) {
    return filePath;
  }
  if (filePath.startsWith("file://")) {
    return `/api/system/image?path=${encodeURIComponent(decodeURIComponent(new URL(filePath).pathname))}`;
  }
  return `/api/system/image?path=${encodeURIComponent(filePath)}`;
}

export function humanizeErrorMessage(message: string) {
  if (message.includes("启动还没有完成") || message.includes("桌面桥接")) {
    return "启动还没有完成，请先关闭这个窗口，再重新双击打开软件。";
  }

  if (message.includes("registerExtension")) {
    return "软件后台还没完全接好，先重新打开一次软件。如果还有问题，我再继续帮你处理。";
  }

  return message;
}

export function imageKindLabel(kind: ImageProviderSecretConfig["kind"]) {
  if (kind === "google-images") return "Google Gemini";
  if (kind === "codex-cli") return "Codex 订阅（本机）";
  return "通用出图服务";
}

export function providerKindLabel(kind: ProviderSecretConfig["kind"]) {
  if (kind === "anthropic") {
    return "Claude";
  }

  if (kind === "gemini") {
    return "Gemini";
  }

  if (kind === "claude-cli") {
    return "Claude 订阅（本机）";
  }

  if (kind === "codex-cli") {
    return "Codex 订阅（本机）";
  }

  return "通用 AI 服务";
}

export function defaultProviderLabel(provider: ProviderSecretConfig, index: number) {
  return provider.label.trim() || `${providerKindLabel(provider.kind)} ${index + 1}`;
}

export function defaultImageProviderLabel(provider: ImageProviderSecretConfig, index: number) {
  return provider.label.trim() || `${imageKindLabel(provider.kind)} ${index + 1}`;
}

export function providerReady(provider?: ProviderSecretConfig | null) {
  if (!provider) return false;
  if (provider.kind === "claude-cli" || provider.kind === "codex-cli") return true;
  return Boolean(provider.apiKey?.trim()) && Boolean(provider.model?.trim());
}

export function imageProviderReady(provider?: ImageProviderSecretConfig | null) {
  if (!provider) return false;
  if (provider.kind === "codex-cli") return true;
  return Boolean(provider.apiKey?.trim()) && Boolean(provider.model?.trim());
}
