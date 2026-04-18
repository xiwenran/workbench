import type { SkillParamSchema } from "../skill-param-schema.js";

export const BAOYU_IMAGINE_SKILL_SCHEMA: SkillParamSchema = {
  skillName: "baoyu-imagine",
  displayName: "Baoyu Imagine",
  category: "visual",
  cliRelativePath: "scripts/main.ts",
  runtime: "node-tsx",
  params: [
    {
      key: "--prompt-file",
      label: "Prompt 文件",
      type: "file",
      required: true
    },
    {
      key: "--output-dir",
      label: "输出目录",
      type: "file",
      required: true
    },
    {
      key: "--output-stem",
      label: "输出文件名前缀",
      type: "text",
      default: "generated"
    },
    {
      key: "--format",
      label: "输出格式",
      type: "select",
      default: "png",
      options: [
        { value: "png", label: "PNG" },
        { value: "svg", label: "SVG" }
      ]
    },
    {
      key: "--ar",
      label: "宽高比",
      type: "text",
      placeholder: "16:9"
    },
    {
      key: "--quality",
      label: "质量",
      type: "select",
      options: [
        { value: "normal", label: "Normal" },
        { value: "2k", label: "2K" }
      ]
    },
    {
      key: "--provider",
      label: "服务商",
      type: "select",
      options: [
        { value: "google", label: "Google" },
        { value: "openai", label: "OpenAI" }
      ]
    },
    {
      key: "--model",
      label: "模型",
      type: "text"
    },
    {
      key: "--ref",
      label: "参考图片",
      type: "file"
    }
  ],
  envMapping: [
    {
      envKey: "GOOGLE_API_KEY",
      source: { from: "imageProvider", field: "apiKey" },
      when: { kind: "google-images" }
    },
    {
      envKey: "GEMINI_API_KEY",
      source: { from: "imageProvider", field: "apiKey" },
      when: { kind: "google-images" }
    },
    {
      envKey: "GOOGLE_BASE_URL",
      source: { from: "imageProvider", field: "endpoint" },
      when: { kind: "google-images" }
    },
    {
      envKey: "GOOGLE_IMAGE_MODEL",
      source: { from: "imageProvider", field: "model" },
      when: { kind: "google-images" }
    },
    {
      envKey: "OPENAI_API_KEY",
      source: { from: "imageProvider", field: "apiKey" },
      when: { kind: "openai-images" }
    },
    {
      envKey: "OPENAI_BASE_URL",
      source: { from: "imageProvider", field: "endpoint" },
      when: { kind: "openai-images" }
    },
    {
      envKey: "OPENAI_IMAGE_MODEL",
      source: { from: "imageProvider", field: "model" },
      when: { kind: "openai-images" }
    }
  ],
  outputs: [
    {
      kind: "image",
      pathFrom: "stdoutJsonField",
      field: "outputPath",
      destinationHint: "generated.png"
    }
  ]
};
