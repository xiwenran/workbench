import { getCatalog } from "./skill-catalog-registry.js";

export type ConversationWorkflow = {
  kind: "visual" | "text";
  tool: string;
  title: string;
  dimensions?: Record<string, string>;
  aspectRatio?: string;
  reference?: { path: string; name: string };
  referenceRoot?: string;
};
const visualSkills: Record<string, string> = { xhs: "baoyu-xhs-images", infographic: "baoyu-infographic", cover: "baoyu-cover-image", comic: "baoyu-comic", illustrator: "baoyu-article-illustrator", slides: "baoyu-slide-deck" };
const textSkills: Record<string, string> = { translate: "baoyu-translate", format: "baoyu-format-markdown", html: "baoyu-markdown-to-html", url2md: "baoyu-url-to-markdown", youtube: "baoyu-youtube-transcript", compress: "baoyu-compress-image" };

/** Shared contract: the initial entry seeds a native chat; later messages may switch tools. */
export function conversationWorkflowContext(workflow: ConversationWorkflow, continuation = false): { text: string; referenceFiles: Array<{ path: string; name: string; type: "mention" | "localImage" }> } {
  const skillName = (workflow.kind === "visual" ? visualSkills : textSkills)[workflow.tool];
  if (!skillName) throw new Error("内容处理入口不支持");
  const lines = [continuation ? "本轮显式调整的样式参考；内容类型按用户最新消息选择。" : `初始内容处理入口：${workflow.title}。后续按用户最新要求在同一会话中选择合适工具。`];
  if (workflow.kind === "visual") {
    const catalog = getCatalog(skillName);
    for (const [key, value] of Object.entries(workflow.dimensions ?? {})) {
      if (["count", "slides"].includes(key)) throw new Error("图片数量应在消息中说明");
      const dimension = catalog.dimensions.find((entry) => entry.key === key);
      const option = dimension?.options.find((entry) => entry.value === value);
      if (!dimension || !option) throw new Error("个性选项不属于当前做图入口");
      lines.push(`${dimension.label}：${option.label}`);
    }
    if (workflow.aspectRatio) {
      if (!catalog.aspectRatios.some((entry) => entry.value === workflow.aspectRatio)) throw new Error("画幅比例不属于当前做图入口");
      lines.push(`画幅比例：${workflow.aspectRatio}`);
    }
    lines.push("结合附件与消息理解内容，数量和尺寸以本轮明确要求为准，未明确时先确认。使用原生图片能力制作真实成果，在当前项目保存结果；后续可通过消息修改选中图片、风格或内容类型。");
  } else lines.push("结合附件与消息进行文字处理，保持来源文件原样，在当前项目保存结果。后续可在同一会话组合翻译、整理和转换等步骤。");
  const referenceFiles: Array<{ path: string; name: string; type: "mention" | "localImage" }> = [];
  if (workflow.referenceRoot && !continuation) {
    const root = workflow.referenceRoot.replace(/[\\/]screenshots[\\/]?$/, "");
    if (root === workflow.referenceRoot) throw new Error("流程参考目录无效");
    const skillFile = `${root}/skills/${skillName}/SKILL.md`;
    referenceFiles.push({ path: skillFile, name: `${workflow.title}流程参考`, type: "mention" });
    lines.push(`流程参考文件：${skillFile}。读取其中的内容规划和风格要求，并用当前会话允许的原生工具完成任务。`);
  }
  if (workflow.reference) referenceFiles.push({ path: workflow.reference.path, name: workflow.reference.name, type: "localImage" });
  return { text: lines.join("\n"), referenceFiles };
}
