export type RecoveryEntry = {
  id: string;
  epoch: string;
  threadId: string;
  cwd: string;
  startedAt: string;
  processId?: number;
  turnId?: string;
  review?: boolean;
  stopped?: boolean;
};

export type RecoveryCandidate = {
  id: string;
  threadId: string;
  cwd: string;
  title: string;
  startedAt: string;
  state: "running" | "ready" | "review";
  reason: string;
};

export const recoveryText = "请从本会话已保存的进度接着处理上次中断的任务，先核对已完成的内容。若需要写文件、发布、上传、删除或执行其他有副作用的操作，先说明并等待本次明确授权。";
const conversationItems = new Set(["userMessage", "agentMessage", "reasoning", "plan"]);
export const recoveryMayHaveEffects = (type: unknown) => typeof type !== "string" || !conversationItems.has(type);
