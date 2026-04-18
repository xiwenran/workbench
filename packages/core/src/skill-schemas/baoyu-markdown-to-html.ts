import type { SkillParamSchema } from "../skill-param-schema.js";

export const BAOYU_MARKDOWN_TO_HTML_SKILL_SCHEMA: SkillParamSchema = {
  skillName: "baoyu-markdown-to-html",
  displayName: "Baoyu Markdown to HTML",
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
      key: "--theme",
      label: "主题",
      type: "select",
      options: [
        { value: "default", label: "默认" },
        { value: "grace", label: "优雅" },
        { value: "simple", label: "简洁" },
        { value: "modern", label: "现代" }
      ],
      default: "default"
    },
    {
      key: "--color",
      label: "主色调",
      type: "select",
      options: [
        { value: "blue", label: "经典蓝" },
        { value: "green", label: "翠绿" },
        { value: "vermilion", label: "朱红" },
        { value: "yellow", label: "柠檬黄" },
        { value: "purple", label: "薰衣草紫" },
        { value: "sky", label: "天蓝" },
        { value: "rose", label: "玫瑰金" },
        { value: "olive", label: "橄榄绿" }
      ]
    },
    {
      key: "--font-size",
      label: "字号",
      type: "select",
      options: [
        { value: "14px", label: "14px" },
        { value: "15px", label: "15px" },
        { value: "16px", label: "16px（默认）" },
        { value: "17px", label: "17px" },
        { value: "18px", label: "18px" }
      ],
      default: "16px"
    },
    {
      key: "--cite",
      label: "外链转引用",
      type: "toggle",
      default: false
    },
    {
      key: "--keep-title",
      label: "保留标题",
      type: "toggle",
      default: false
    }
  ],
  outputs: [
    {
      kind: "html",
      pathFrom: "outputDir",
      destinationHint: "article.html"
    }
  ]
};
