export const RUNTIME_COMPONENT_IDS = ['codex', 'echo-runtime', 'windows-git', 'rongjing', 'video', 'computer-use', 'social-research'] as const;
export type RuntimeComponentId = typeof RUNTIME_COMPONENT_IDS[number];
export type RuntimeComponentTarget = 'darwin-arm64' | 'win32-x64';
export type RuntimeComponentState = 'not_prepared' | 'downloading' | 'verifying' | 'configuring' | 'ready' | 'failed' | 'unsupported';
export type RuntimeComponentFileEntry = { kind: 'file'; sha256: string; bytes: number; mode: number } | { kind: 'symlink'; target: string };
export interface RuntimeComponentEntry {
  id: RuntimeComponentId; label: string; version: string; visible?: boolean; requires: RuntimeComponentId[]; mounts: string[];
  archive: { url: string; sha256: string; bytes: number }; manifestSha256: string; bindings?: Record<string, string>;
}
export interface RuntimeComponentCatalog {
  schemaVersion: 1; release: string; target: RuntimeComponentTarget; sourceCommit: string; baseSourceCommit?: string;
  baseFiles: Record<string, RuntimeComponentFileEntry>; components: RuntimeComponentEntry[];
}
export interface RuntimeComponentPayloadManifest {
  schemaVersion: 1; id: RuntimeComponentId; target: RuntimeComponentTarget; sourceCommit: string; files: Record<string, RuntimeComponentFileEntry>;
}
export interface RuntimeComponentSnapshot {
  id: RuntimeComponentId; label: string; supported: boolean; state: RuntimeComponentState; message: string;
  downloadedBytes?: number; totalBytes?: number; version?: string; operationId?: string;
  error?: { code: string; message: string; retryable: boolean };
}
export interface RuntimeComponentsSnapshot { mode: 'full' | 'light'; components: RuntimeComponentSnapshot[] }
export interface VerifiedRuntimeComponent { id: RuntimeComponentId; resourceRoot: string; target: RuntimeComponentTarget; version: string; manifestSha256: string }
export interface RuntimeComponentManagerOptions {
  catalogBytes: Uint8Array; expectedCatalogSha256: string; appDataDir: string; bundledResourceRoot: string;
  fetch?: typeof globalThis.fetch; onChange?: (overview: RuntimeComponentsSnapshot) => void;
}
