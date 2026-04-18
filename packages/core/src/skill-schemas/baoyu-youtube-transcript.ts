import type { SkillParamSchema } from "../skill-param-schema.js";

export const BAOYU_YOUTUBE_TRANSCRIPT_SKILL_SCHEMA: SkillParamSchema = {
  skillName: "baoyu-youtube-transcript",
  displayName: "YouTube 字幕抓取",
  category: "import",
  cliRelativePath: "scripts/main.ts",
  runtime: "node-tsx",
  params: [
    {
      key: "filePath",
      label: "YouTube URL 或视频 ID",
      type: "text",
      required: true,
      position: 0
    },
    {
      key: "--languages",
      label: "字幕语言（逗号分隔，按优先级）",
      type: "text",
      default: "en"
    },
    {
      key: "--format",
      label: "输出格式",
      type: "select",
      options: [
        { value: "text", label: "纯文本" },
        { value: "srt", label: "SRT 字幕" }
      ],
      default: "text"
    },
    {
      key: "--timestamps",
      label: "包含时间戳",
      type: "toggle",
      default: true,
      falseKey: "--no-timestamps"
    },
    {
      key: "--chapters",
      label: "按章节分段",
      type: "toggle",
      default: false
    }
  ],
  outputs: [
    {
      kind: "text",
      pathFrom: "outputDir",
      destinationHint: "transcript.md"
    }
  ]
};
