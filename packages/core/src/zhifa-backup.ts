import type { ZhifaConfig } from "./integration-settings-types.js";

type Files = Record<string, string>;

export interface ZhifaBackup {
  format: "tuyan.zhifa.backup";
  version: 1;
  projectId: string;
  settings: ZhifaConfig;
  projectFiles: Files;
  publishFacts: Files;
}

export interface ZhifaBackupPreview {
  previewId: string;
  expiresAt: number;
  files: number;
  media: number;
  facts: number;
  warnings: string[];
  blockers?: string[];
}
