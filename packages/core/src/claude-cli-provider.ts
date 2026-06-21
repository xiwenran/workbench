import { spawnSync } from "node:child_process";
import os from "node:os";

import type { ChatProvider, ChatRequest, ChatResponse, ProviderSecretConfig } from "./types.js";

function buildSystemPrompt(
  targetLanguage: string,
  mode: "quick" | "standard" | "refined",
  extraRequirements?: string
): string {
  const qualityHint =
    mode === "quick"
      ? "Keep the translation concise and natural."
      : mode === "refined"
        ? "Deliver a polished, publication-ready translation with careful tone choices."
        : "Deliver a faithful, readable translation.";
  const extra = extraRequirements?.trim() ? ` Additional requirements: ${extraRequirements.trim()}.` : "";
  // Note: "Do NOT output any preamble" is critical — prevents global CLAUDE.md rules (e.g. "执笔人，已接续") from leaking into output
  return `You are a professional translator for long-form content. Do NOT output any preamble, greeting, or acknowledgment. Translate into ${targetLanguage}. ${qualityHint}${extra} Output ONLY the translation result.`;
}

export function createClaudeCliProvider(config: ProviderSecretConfig): ChatProvider {
  // CLAUDE_CLI_PATH env var allows override; fallback searches common install locations
  const claudeBin =
    process.env["CLAUDE_CLI_PATH"] ??
    `${process.env["HOME"] ?? "~"}/.local/bin/claude`;

  return {
    async chat(input: ChatRequest): Promise<ChatResponse> {
      const model = config.model?.trim() || "sonnet";
      const systemPrompt = buildSystemPrompt(input.targetLanguage, input.mode, input.extraRequirements);
      const userPrompt = input.content;

      const result = spawnSync(
        claudeBin,
        [
          "--print",
          "--output-format",
          "text",
          "--model",
          model,
          "--system-prompt",
          systemPrompt,
          "--setting-sources",
          "user",
          userPrompt
        ],
        {
          env: process.env,
          cwd: os.tmpdir(),
          encoding: "utf8",
          timeout: 120000
        }
      );

      if (
        result.status !== 0 ||
        result.stdout?.includes("Not logged in") ||
        result.stderr?.includes("Not logged in")
      ) {
        throw new Error(
          "Claude CLI 未登录或调用失败: " +
            (result.stderr || result.stdout || "unknown error")
        );
      }

      // Post-process: strip any leaked global CLAUDE.md anchor ("执笔人，已接续。") as a safety net
      let text = result.stdout.trim();
      if (text.startsWith("执笔人，已接续。")) {
        text = text.slice("执笔人，已接续。".length).trimStart();
      }

      return { text };
    }
  };
}
