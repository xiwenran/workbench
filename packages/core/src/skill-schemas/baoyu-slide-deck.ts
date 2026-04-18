import type { SkillParamSchema } from "../skill-param-schema.js";

// baoyu-slide-deck's merge-to-pptx.ts merges a directory of slide images
// (produced by the LLM-driven slide-deck workflow) into a single PPTX file.
// The main slide generation workflow is LLM-driven; this schema registers
// the merge-to-pptx helper CLI for advanced/manual use.
export const BAOYU_SLIDE_DECK_SKILL_SCHEMA: SkillParamSchema = {
  skillName: "baoyu-slide-deck",
  displayName: "Baoyu Slide Deck (Merge to PPTX)",
  category: "text",
  cliRelativePath: "scripts/merge-to-pptx.ts",
  runtime: "node-tsx",
  params: [
    {
      key: "filePath",
      label: "幻灯片图片目录",
      type: "file",
      required: true,
      position: 0
    },
    {
      key: "--output",
      label: "输出文件名",
      type: "text",
      required: false
    }
  ],
  outputs: [
    {
      kind: "pptx",
      pathFrom: "outputDir",
      destinationHint: "slides.pptx"
    }
  ]
};
