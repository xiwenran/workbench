import fs from "node:fs/promises";
import path from "node:path";

import type { ChatProvider } from "./types.js";

interface TranslationWorkflowOptions {
  provider: ChatProvider;
  chunkThreshold?: number;
  chunkSize?: number;
}

interface TranslationWorkflowInput {
  projectPath: string;
  sourceContent: string;
  sourceLanguage: string;
  targetLanguage: string;
  mode: "quick" | "standard" | "refined";
  extraRequirements?: string;
}

interface TranslationRunResult {
  outputPath: string;
  chunks: string[];
}

function chunkContent(content: string, chunkSize: number) {
  const paragraphs = content.split(/\n\s*\n/).filter(Boolean);
  const chunks: string[] = [];
  let current = "";

  for (const paragraph of paragraphs) {
    const next = current ? `${current}\n\n${paragraph}` : paragraph;
    if (next.length > chunkSize && current) {
      chunks.push(current);
      current = paragraph;
    } else {
      current = next;
    }
  }

  if (current) {
    chunks.push(current);
  }

  return chunks.length > 0 ? chunks : [content];
}

export class TranslationWorkflow {
  #provider: ChatProvider;
  #chunkThreshold: number;
  #chunkSize: number;

  constructor(options: TranslationWorkflowOptions) {
    this.#provider = options.provider;
    this.#chunkThreshold = options.chunkThreshold ?? 4000;
    this.#chunkSize = options.chunkSize ?? 5000;
  }

  async run(input: TranslationWorkflowInput): Promise<TranslationRunResult> {
    const chunks =
      input.sourceContent.length >= this.#chunkThreshold
        ? chunkContent(input.sourceContent, this.#chunkSize)
        : [input.sourceContent];

    const translated = await Promise.all(
      chunks.map((chunk) =>
        this.#provider.chat({
          content: chunk,
          targetLanguage: input.targetLanguage,
          mode: input.mode,
          extraRequirements: input.extraRequirements
        })
      )
    );

    const outputDir = path.join(
      input.projectPath,
      "translations",
      input.targetLanguage
    );
    await fs.mkdir(outputDir, { recursive: true });
    const outputPath = path.join(outputDir, "translation.md");
    await fs.writeFile(
      outputPath,
      translated.map((item) => item.text).join("\n\n"),
      "utf8"
    );

    return {
      outputPath,
      chunks
    };
  }
}
