import type { SkillParamSchema } from "../skill-param-schema.js";

export const BAOYU_POST_TO_X_SKILL_SCHEMA: SkillParamSchema = {
  skillName: "baoyu-post-to-x",
  displayName: "发布到 X",
  category: "publish",
  cliRelativePath: "scripts/x-browser.ts",
  runtime: "bun",
  params: [
    {
      key: "filePath",
      label: "发布内容",
      type: "textarea",
      required: true,
      position: 0,
      placeholder: "输入发布内容（最多 280 字）"
    },
    {
      key: "--image",
      label: "图片路径",
      type: "file",
      help: "可附带一张图片（最多 4 张，此处填入第一张路径）"
    },
    {
      key: "--submit",
      label: "直接发布（否则仅预填）",
      type: "toggle",
      default: false
    },
    {
      key: "--profile",
      label: "Chrome 配置目录",
      type: "text",
      placeholder: "留空使用默认配置"
    }
  ],
  outputs: []
};
