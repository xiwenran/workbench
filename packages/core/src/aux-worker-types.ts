export type AuxWorker = "ark" | "deepseek";
export type AuxStatus = { worker: AuxWorker; executorPath: string; ready: boolean; terminalReady?: boolean; reason: string; sha256?: string };
export type AuxJob = {
  runId: string; threadId: string; projectId: string; worker: AuxWorker;
  executorPath: string; executorSha256: string; input: string; outputDir: string;
  state: "prepared" | "terminal_ready" | "running" | "succeeded" | "failed" | "stopped" | "unknown";
  mode: "receipt" | "write"; sourceKey: string; terminalCommand?: string;
  createdAt: string; result?: string; exitCode?: number | null; notice: string;
};
export type AuxPrepare = { worker: AuxWorker; input: string; nonSensitive: true };

/** Only a direct, explicit user command can offer this temporary authorization. */
export function parseAuxWorkerRequest(text: string): {worker: AuxWorker; input: string; mode: "receipt" | "write"} | null {
  const match = text.match(/^\s*(?:请)?(?:帮我)?(?:用|使用)\s*(Ark|DeepSeek)\s*(提取|初筛|整理|核对交接|核对|写作|写一下|写)\s*(?:处理)?(?:以下|下面)(?:非敏感)?(?:这段|的)?(?:文字|内容|材料|文本)?[：:\n]\s*([\s\S]+)$/i);
  if (!match || !match[3].trim()) return null;
  const kind = match[1].toLowerCase() === "ark" ? "ark" : "deepseek";
  const writing = ["写作", "写一下", "写"].includes(match[2]);
  if (kind === "ark" && writing) return null;
  return { worker: kind, input: `${match[2]}：\n${match[3]}`, mode: writing ? "write" : "receipt" };
}
