export interface PlanEntry {
  draftId: string;
  account: { label: string; platform: "xiaohongshu" | "douyin"; storeGroup: string };
  scheduledAt: string;
}

export interface PlanInput {
  entries: PlanEntry[];
}

export interface ScheduleValidation {
  ok: true;
  approvals: { message?: string; [key: string]: unknown }[];
  stats: { warnings: string[]; [key: string]: unknown };
  [key: string]: unknown;
}

export interface PlanPreview {
  entries: PlanEntry[];
  sourceDrafts: string[];
  validation: ScheduleValidation;
}

export interface LocalPlan extends PlanPreview {
  schemaVersion: 1;
  id: string;
  projectId: string;
  status: "local";
  createdAt: string;
}
