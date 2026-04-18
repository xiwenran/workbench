import type { SkillParamSchema } from "../skill-param-schema.js";

export const BAOYU_POST_TO_WECHAT_SKILL_SCHEMA: SkillParamSchema = {
  skillName: "baoyu-post-to-wechat",
  displayName: "发布到微信公众号",
  category: "publish",
  cliRelativePath: "scripts/wechat-browser.ts",
  runtime: "bun",
  params: [
    {
      key: "--markdown",
      label: "Markdown 文件",
      type: "file",
      required: true,
      placeholder: "选择要发布的 Markdown 文稿"
    },
    {
      key: "--images",
      label: "图片目录",
      type: "file",
      help: "包含文章配图的目录"
    },
    {
      key: "--account",
      label: "账号别名",
      type: "text",
      placeholder: "留空使用默认账号"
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
