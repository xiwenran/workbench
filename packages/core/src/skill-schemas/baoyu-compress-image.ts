import type { SkillParamSchema } from "../skill-param-schema.js";

export const BAOYU_COMPRESS_IMAGE_SKILL_SCHEMA: SkillParamSchema = {
  skillName: "baoyu-compress-image",
  displayName: "图片压缩",
  category: "export",
  cliRelativePath: "scripts/main.ts",
  runtime: "node-tsx",
  params: [
    {
      key: "filePath",
      label: "文件或目录",
      type: "file",
      required: true,
      position: 0
    },
    {
      key: "--format",
      label: "输出格式",
      type: "select",
      options: [
        { value: "webp", label: "WebP（推荐）" },
        { value: "png", label: "PNG" },
        { value: "jpeg", label: "JPEG" }
      ],
      default: "webp"
    },
    {
      key: "--quality",
      label: "质量（0-100）",
      type: "number",
      default: 80
    },
    {
      key: "--keep",
      label: "保留原文件",
      type: "toggle",
      default: false
    },
    {
      key: "--recursive",
      label: "递归处理子目录",
      type: "toggle",
      default: false
    }
  ],
  outputs: [
    {
      kind: "image",
      pathFrom: "outputDir",
      destinationHint: "compressed/"
    }
  ]
};
