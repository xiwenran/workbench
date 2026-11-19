export const CODEX_ENGINE_VERSION = "0.169.1" as const;
export const SUPPORTED_CODEX_ENGINE_VERSIONS = ["0.160.0", "0.163.0", CODEX_ENGINE_VERSION] as const;
export type CodexEngineVersion = typeof SUPPORTED_CODEX_ENGINE_VERSIONS[number];
export function isSupportedCodexEngineVersion(value: unknown): value is CodexEngineVersion {
  return SUPPORTED_CODEX_ENGINE_VERSIONS.some(version => version === value);
}
