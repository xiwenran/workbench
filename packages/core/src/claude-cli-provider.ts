import { spawnSync } from "node:child_process";
import os from "node:os";
import { createShellExecutor } from "./system-shell.js";

import type { ChatProvider, ChatRequest, ChatResponse, ProviderSecretConfig } from "./types.js";

/** 动态探测 claude 可执行路径：优先 which，找不到再用默认路径 */
function resolveClaudeBin(): string {
  if (process.env["CLAUDE_CLI_PATH"]) {
    return process.env["CLAUDE_CLI_PATH"];
  }
  // 尝试 which claude
  const whichResult = spawnSync("which", ["claude"], { encoding: "utf8" });
  if (whichResult.status === 0 && whichResult.stdout.trim()) {
    return whichResult.stdout.trim();
  }
  // 回退到默认安装路径
  return `${process.env["HOME"] ?? os.homedir()}/.local/bin/claude`;
}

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
  return `You are a professional translator for long-form content. Do NOT output any preamble, greeting, or acknowledgment. Translate into ${targetLanguage}. ${qualityHint}${extra} Output ONLY the translation result.`;
}

export function createClaudeCliProvider(config: ProviderSecretConfig): ChatProvider {
  const claudeBin = resolveClaudeBin();
  const executor = createShellExecutor();

  return {
    dispose: executor.dispose,
    async chat(input: ChatRequest): Promise<ChatResponse> {
      const model = config.model?.trim() || "sonnet";
      const systemPrompt = buildSystemPrompt(input.targetLanguage, input.mode, input.extraRequirements);
      const userPrompt = input.content;

      const result = await executor.executeResult({
        cmd: "", executable: claudeBin,
        args: [
          "--print",
          "--output-format",
          "text",
          "--model",
          model,
          "--system-prompt",
          systemPrompt,
          "--setting-sources",
          "",  // 空字符串 = 不加载任何 user/project/local 配置源，避免 ~/.claude/CLAUDE.md 全局规则泄漏到输出
          "--",  // 防止以 --- 开头的内容（如 frontmatter）被误解析为 CLI 选项
          userPrompt
        ],
          env: process.env,
          cwd: os.tmpdir(),
          timeoutMs: 120000,
          maxBuffer: 1024 * 1024
      });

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

      const text = result.stdout.trim();

      return { text };
    }
  };
}
