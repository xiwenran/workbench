export type ProjectRuleName = "AGENTS.md" | "CLAUDE.md" | "README.md" | ".gitignore";

export interface ProjectInitializationPreview {
  id: string;
  projectId: string;
  projectName: string;
  registered: true;
  files: Array<{ name: ProjectRuleName; action: "create" | "preserve"; content: string }>;
}

export interface ProjectInitializationReceipt {
  id: string;
  projectId: string;
  status: "completed" | "partial" | "conflict";
  created: Array<{ name: ProjectRuleName; sha256: string }>;
  preserved: ProjectRuleName[];
  error?: string;
  createdAt: string;
  verified?: boolean;
}
