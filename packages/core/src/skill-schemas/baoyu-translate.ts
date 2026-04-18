import type { SkillParamSchema } from "../skill-param-schema.js";

// baoyu-translate's scripts/main.ts is a markdown chunker utility (splits long
// articles into ≤N-word chunks). The actual translation is LLM-driven via
// TranslationWorkflow. This schema registers the chunker CLI for use in
// advanced/manual chunking workflows.
export const BAOYU_TRANSLATE_SKILL_SCHEMA: SkillParamSchema = {
  skillName: "baoyu-translate",
  displayName: "Baoyu Translate (Chunker)",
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
      key: "--max-words",
      label: "每块最大词数",
      type: "number",
      default: 5000
    },
    {
      key: "--output-dir",
      label: "输出目录",
      type: "text",
      required: false
    }
  ],
  outputs: [
    {
      kind: "text",
      pathFrom: "outputDir",
      destinationHint: "chunks/"
    }
  ]
};
