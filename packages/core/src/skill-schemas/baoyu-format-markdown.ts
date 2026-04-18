import type { SkillParamSchema } from "../skill-param-schema.js";

export const BAOYU_FORMAT_MARKDOWN_SKILL_SCHEMA: SkillParamSchema = {
  skillName: "baoyu-format-markdown",
  displayName: "Baoyu Format Markdown",
  category: "text",
  cliRelativePath: "scripts/main.ts",
  runtime: "node-tsx",
  params: [
    {
      key: "filePath",
      label: "Markdown 文件",
      type: "file",
      required: true,
      position: 0
    },
    {
      key: "--quotes",
      label: "替换引号",
      type: "toggle",
      default: false,
      falseKey: "--no-quotes"
    },
    {
      key: "--spacing",
      label: "中英文间距",
      type: "toggle",
      default: true,
      falseKey: "--no-spacing"
    },
    {
      key: "--emphasis",
      label: "强调修正",
      type: "toggle",
      default: true,
      falseKey: "--no-emphasis"
    }
  ],
  outputs: [
    {
      kind: "text",
      pathFrom: "outputDir",
      destinationHint: "enhanced-format.md"
    }
  ]
};
