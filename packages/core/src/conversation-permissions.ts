export type ApprovalMode = "request" | "auto" | "full";
export type DesktopApprovalMode = "request" | "auto" | "custom";
export type ApprovalRequirements = { allowedApprovalPolicies: unknown[] | null; allowedApprovalsReviewers: string[] | null };
export const approvalPresets = {
  request: { label: "请求批准", description: "在当前项目内工作，需额外授权时由你确认。", approvalPolicy: "on-request", approvalsReviewer: "user", permissions: ":workspace" },
  auto: { label: "帮我批准", description: "在当前项目内工作，由原生审查处理可自动判断的授权请求。", approvalPolicy: "on-request", approvalsReviewer: "auto_review", permissions: ":workspace" },
  full: { label: "完全访问权限", description: "不限制本机文件访问，且不请求操作批准。请仅用于明确可信的任务。", approvalPolicy: "never", approvalsReviewer: "user", permissions: ":danger-full-access" }
} as const;
export function allowedApprovalMode(mode: ApprovalMode, requirements: ApprovalRequirements): boolean {
  const preset = approvalPresets[mode];
  return (!requirements.allowedApprovalPolicies || requirements.allowedApprovalPolicies.includes(preset.approvalPolicy)) &&
    (!requirements.allowedApprovalsReviewers || requirements.allowedApprovalsReviewers.includes(preset.approvalsReviewer) ||
      mode === "auto" && requirements.allowedApprovalsReviewers.includes("guardian_subagent"));
}
