import type { SkillParamSchema } from "../skill-param-schema.js";

// baoyu-url-to-markdown uses baoyu-fetch CLI (Chrome CDP + site-specific adapters).
// Requires a running Chrome instance. Handles login/CAPTCHA via interaction wait modes.
export const BAOYU_URL_TO_MARKDOWN_SKILL_SCHEMA: SkillParamSchema = {
  skillName: "baoyu-url-to-markdown",
  displayName: "URL 转 Markdown",
  category: "import",
  cliRelativePath: "scripts/vendor/baoyu-fetch/src/cli.ts",
  runtime: "node-tsx",
  params: [
    {
      key: "filePath",
      label: "URL",
      type: "text",
      required: true,
      position: 0
    },
    {
      key: "--output",
      label: "输出文件",
      type: "text",
      required: false
    },
    {
      key: "--headless",
      label: "无头模式",
      type: "toggle",
      default: true
    },
    {
      key: "--download-media",
      label: "下载媒体文件",
      type: "toggle",
      default: false
    },
    {
      key: "--wait-for",
      label: "等待模式",
      type: "select",
      options: [
        { value: "load", label: "页面加载完成" },
        { value: "interaction", label: "等待登录/验证码" },
        { value: "force", label: "手动控制" }
      ],
      default: "load"
    }
  ],
  outputs: [
    {
      kind: "text",
      pathFrom: "outputDir",
      destinationHint: "article.md"
    }
  ]
};
