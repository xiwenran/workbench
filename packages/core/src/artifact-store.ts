export interface VisualEditMetadata {
  schemaVersion: 1;
  projectId: string;
  skillName: string;
  dimensions: Record<string, string>;
  aspectRatio: string;
  extraRequirements: string;
  sourceMode: "project" | "paste";
  sourceText: string;
  imagePaths: string[];
  promptFilePaths: string[];
  pptxPath?: string;
}

export interface VisualArtifactGroup {
  kind: "visual";
  id: string;
  skillName: string;
  timestamp: number;
  imagePaths: string[];
  promptPaths: string[];
  pptxPaths: string[];
  edit?: VisualEditMetadata;
  editPath?: string;
}

export interface TextToolArtifactItem {
  kind: "text-tool";
  id: string;
  toolDir: string;
  fileName: string;
  path: string;
  isImage: boolean;
  timestamp: number;
}

export type ProjectArtifactEntry = VisualArtifactGroup | TextToolArtifactItem;
