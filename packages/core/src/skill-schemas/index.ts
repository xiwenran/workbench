import type { SkillParamSchema } from "../skill-param-schema.js";

/** 内容工具通过工作台服务直接执行；此入口仅提供参数展示元数据。 */
export const SKILL_SCHEMAS: Record<string, SkillParamSchema> = Object.fromEntries([
  ["tuyan-translate", "翻译", "text"],
  ["tuyan-format", "整理 Markdown", "text"],
  ["tuyan-html", "Markdown 转网页", "export"],
  ["tuyan-webpage", "网页转 Markdown", "import"],
  ["tuyan-youtube", "提取 YouTube 字幕", "import"],
  ["tuyan-compress", "压缩图片", "export"]
].map(([skillName, displayName, category]) => [skillName, {
  skillName, displayName, category: category as SkillParamSchema["category"],
  cliRelativePath: "", runtime: "node-tsx", params: [],
  outputs: [{ kind: "text", pathFrom: "stdoutJsonField", field: "outputPath" }]
}]));
