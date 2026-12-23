export type ProjectContentStatus = "draft" | "confirmed";
export type ProjectContentKind = "text" | "image" | "pptx";

export interface ProjectContentItem {
  id: string;
  title: string;
  kind: ProjectContentKind;
  status: ProjectContentStatus;
  path: string;
  preview?: string;
  tool: string;
  timestamp: number;
  artifactId?: string;
  source?: {
    threadId?: string;
    turnId?: string;
    itemId?: string;
    hostSyncContext?: {
      routeId: string;
      sourceFileSha256: string;
      mapFingerprint: string;
      targetZoneSha256: string;
    };
  };
}
