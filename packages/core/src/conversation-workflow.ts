import { getCatalog } from "./skill-catalog-registry.js";

export type ConversationWorkflow = {
  kind: "visual" | "text";
  tool: string;
  title: string;
  dimensions?: Record<string, string>;
  aspectRatio?: string;
  reference?: { path: string; name: string };
};
const visualSkills: Record<string, string> = { xhs: "tuyan-cards", infographic: "tuyan-infographic", cover: "tuyan-cover", comic: "tuyan-comic", illustrator: "tuyan-illustration", slides: "tuyan-slides" };
const visualResults: Record<string, string> = {
  xhs: "交付一组按阅读顺序排列的卡片：封面说明主题与阅读收获，内页分配各个要点或步骤，收束页归纳结论；每张承担不同内容，整组连贯且不遗漏关键材料。",
  infographic: "先确定材料中的流程、比较、层级或其他实际关系，再用图形、连线、分组和标签呈现；核对图形关系与原材料一致，数据保留数值、单位及实际可得的来源。交付可独立读懂的信息图。",
  cover: "围绕单一主题确定主体视觉焦点，为标题留出清晰的留白与安全边距，核对标题可读且与主体互相呼应。交付符合所选画幅的完整封面。",
  comic: "按事件因果安排分格与页面，让人物行动推动问题、发现和知识结论；人物外观、身份与场景关系跨页一致，对话与知识结论准确对应材料。交付按剧情顺序排列的漫画页面。",
  illustrator: "先将配图位置与文章具体段落逐一对应，为各图分配该段落的观点、情境或关系，再分别制作；每张只表达对应内容，不把整篇原样重复作每张内容。交付配图及段落对应说明。",
  slides: "先分配各页主题与演示顺序，再生成按页序组织的幻灯片图片，并复用现有 Codex 工具和工作台核心导出能力组成可打开的 .pptx。完成标志是幻灯片图片与可打开的 .pptx 均已实际保存，核对页数、顺序与文件后返回真实文件链接；明确说明这是图片型幻灯片，图片内文字不可编辑。工具或依赖不足时说明缺项并停在实际产物，只有图片时不得报告 PPT 已完成。"
};
const textInstructions: Record<string, string> = {
  translate: "忠实翻译用户指定的文字，保留事实、专名、数字、引用、链接和原有结构。目标语言不明时先询问；有歧义时说明，不补造原文。",
  format: "整理标题层级、段落、列表、引用和代码块，让结构清楚。保留原意、事实和全部必要内容，需要改写时先说明。",
  html: "将用户提供的 Markdown 或正文导出为可独立打开的 HTML 网页，保留内容、链接和代码，排版适合阅读；明确说明本地资源与联网资源的限制。",
  url2md: "从用户提供的网页链接提取正文，保留标题、作者、日期和来源链接等实际可得信息。遇登录、付费墙、访问限制或抓取失败时如实提示，不把摘要当完整正文。",
  youtube: "仅处理 YouTube 字幕。提取实际可用的字幕，保留语言、来源与必要时间信息。没有字幕、权限不足或字幕依赖缺失时明确提示，不编造转写或声称已听取音频。",
  compress: "对用户指定的本地图片进行压缩，在项目内保存新文件并保留原文件。根据目标尺寸和质量处理，报告实际输出大小；缺少本地压缩工具或读取权限时明确提示。"
};

/** Shared contract: the initial entry seeds a native chat; later messages may switch tools. */
export function conversationWorkflowContext(workflow: ConversationWorkflow, continuation = false): { text: string; referenceFiles: Array<{ path: string; name: string; type: "mention" | "localImage" }> } {
  const skillName = workflow.kind === "visual" ? visualSkills[workflow.tool] : textInstructions[workflow.tool];
  if (!skillName) throw new Error("内容处理入口不支持");
  const lines = [continuation ? "本轮显式调整的样式参考；内容类型按用户最新消息选择。" : `初始内容处理入口：${workflow.title}。后续按用户最新要求在同一会话中选择合适工具。`];
  if (workflow.kind === "visual") {
    const catalog = getCatalog(skillName);
    lines.push(catalog.inlineBasePrompt ?? "", visualResults[workflow.tool]!);
    const densityDefault = catalog.dimensions.find((dimension) => dimension.key === "density")?.default;
    const dimensions = { ...(densityDefault ? { density: densityDefault } : {}), ...workflow.dimensions };
    for (const [key, value] of Object.entries(dimensions)) {
      if (["count", "slides"].includes(key)) throw new Error("图片数量应在消息中说明");
      const dimension = catalog.dimensions.find((entry) => entry.key === key);
      const option = dimension?.options.find((entry) => entry.value === value);
      if (!dimension || !option) throw new Error("个性选项不属于当前做图入口");
      lines.push(`${dimension.label}：${option.label}。${option.description ?? ""}`);
    }
    if (workflow.aspectRatio) {
      if (!catalog.aspectRatios.some((entry) => entry.value === workflow.aspectRatio)) throw new Error("画幅比例不属于当前做图入口");
      lines.push(`画幅比例：${workflow.aspectRatio}`);
    }
    lines.push("按素材理解、结构分配、制作保存、核对结果推进。结合附件与消息理解内容，数量和尺寸以本轮明确要求为准；能根据材料判断时说明采用的安排并继续，必要信息缺失时最多问一个问题。使用原生图片能力制作真实成果，在当前项目保存结果，核对内容、顺序与实际文件并返回真实文件链接；后续可通过消息修改选中图片、风格或内容类型。");
  } else lines.push(textInstructions[workflow.tool]!, "结合附件与消息进行处理，保持来源文件原样，在当前项目保存结果。缺少工具、依赖或权限时明确提示，失败不报告为完成。");
  const referenceFiles: Array<{ path: string; name: string; type: "mention" | "localImage" }> = [];
  if (workflow.reference?.path.startsWith("/workflow-previews/") || workflow.reference?.path.toLowerCase().endsWith(".svg")) throw new Error("版式示意仅用于界面选择，不能作为图片附件");
  if (workflow.reference) referenceFiles.push({ path: workflow.reference.path, name: workflow.reference.name, type: "localImage" });
  return { text: lines.join("\n"), referenceFiles };
}
