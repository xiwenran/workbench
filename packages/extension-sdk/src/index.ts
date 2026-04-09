export type ExtensionOperationKind = "import" | "transform" | "generate" | "export";

export interface ExtensionOperationManifest {
  id: string;
  kind: ExtensionOperationKind;
  title: string;
}

export interface ExtensionManifestPayload {
  id: string;
  name: string;
  version: string;
  operations: ExtensionOperationManifest[];
}

export interface ExtensionRunRequest {
  projectPath: string;
  inputs: Record<string, unknown>;
  settings: Record<string, unknown>;
}

export interface ExtensionRunResponse {
  runId: string;
}

export interface ExtensionRunStatus {
  status: "queued" | "running" | "completed" | "failed";
  progress?: number;
  artifacts?: Array<{ label: string; path: string }>;
  error?: string;
}
