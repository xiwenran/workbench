export type ConversationWorkflow = {
  kind: "visual" | "text";
  tool: string;
  title: string;
  dimensions?: Record<string, string>;
  aspectRatio?: string;
  reference?: { path: string; name: string };
};

export function conversationWorkflowContext(
  workflow: ConversationWorkflow,
  continuation = false,
): { text: string; referenceFiles: Array<{ path: string; name: string; type: "mention" | "localImage" }> } {
  const lines = [
    continuation
      ? "本轮显式调整的参考要求；具体处理方式按最新消息执行。"
      : `初始内容处理入口：${workflow.title}。`,
  ];
  if (workflow.aspectRatio) {
    lines.push(`画幅比例：${workflow.aspectRatio}`);
  }
  const referenceFiles: Array<{ path: string; name: string; type: "mention" | "localImage" }> = [];
  if (workflow.reference) {
    referenceFiles.push({ path: workflow.reference.path, name: workflow.reference.name, type: "localImage" });
  }
  return { text: lines.join("\n"), referenceFiles };
}
