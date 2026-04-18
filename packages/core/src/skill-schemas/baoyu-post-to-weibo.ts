import type { SkillParamSchema } from "../skill-param-schema.js";

export const BAOYU_POST_TO_WEIBO_SKILL_SCHEMA: SkillParamSchema = {
  skillName: "baoyu-post-to-weibo",
  displayName: "发布到微博",
  category: "publish",
  cliRelativePath: "scripts/weibo-post.ts",
  runtime: "bun",
  params: [
    {
      key: "filePath",
      label: "发布内容",
      type: "textarea",
      required: true,
      position: 0,
      placeholder: "输入发布内容（最多 2000 字）"
    },
    {
      key: "--image",
      label: "图片路径",
      type: "file",
      help: "可附带图片（最多 18 个文件）"
    },
    {
      key: "--video",
      label: "视频路径",
      type: "file",
      help: "可附带视频文件"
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
