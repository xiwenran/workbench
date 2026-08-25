import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";

import type { ChatProvider, ChatRequest, ChatResponse, ProviderSecretConfig } from "./types.js";

/** 动态探测 codex 可执行路径：优先 which，找不到再用默认路径（对齐 claude-cli-provider 的探测逻辑） */
export function resolveCodexBin(): string {
  if (process.env["CODEX_CLI_PATH"]) {
    return process.env["CODEX_CLI_PATH"];
  }
  const whichResult = spawnSync("which", ["codex"], { encoding: "utf8" });
  if (whichResult.status === 0 && whichResult.stdout.trim()) {
    return whichResult.stdout.trim();
  }
  return `${process.env["HOME"] ?? os.homedir()}/.local/bin/codex`;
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

export function createCodexCliProvider(config: ProviderSecretConfig): ChatProvider {
  const codexBin = resolveCodexBin();

  return {
    async chat(input: ChatRequest): Promise<ChatResponse> {
      const model = config.model?.trim();
      const systemPrompt = buildSystemPrompt(input.targetLanguage, input.mode, input.extraRequirements);
      const combinedPrompt = `${systemPrompt}\n\n${input.content}`;

      // -o/--output-last-message 把模型最终回复单独写文件，避免从 stdout 里解析
      // Codex 自身打印的 header/hook 日志（stdout 也会混入 "codex" 前缀等噪音）
      const outFile = path.join(os.tmpdir(), `codex-cli-out-${crypto.randomUUID()}.txt`);

      const args = [
        "exec",
        "--sandbox",
        "read-only",
        "--skip-git-repo-check",
        // 跳过用户级 $CODEX_HOME/config.toml：既避免触发用户全局 hooks（Echo Stop/UserPromptSubmit
        // 等 hook 会把额外文本注入到最终回复里），也避免读取项目 AGENTS.md 造成输出污染
        "--ignore-user-config",
        "-o",
        outFile,
        ...(model ? ["-m", model] : []),
        "--",
        combinedPrompt
      ];

      const result = spawnSync(codexBin, args, {
        env: process.env,
        cwd: os.tmpdir(),
        encoding: "utf8",
        timeout: 120000,
        input: "" // 避免 codex 在无 TTY 时挂起等待 stdin
      });

      let text: string | undefined;
      try {
        text = fs.readFileSync(outFile, "utf8").trim();
      } catch {
        text = undefined;
      } finally {
        try {
          fs.unlinkSync(outFile);
        } catch {
          // 文件本就不存在，忽略
        }
      }

      if (result.status !== 0 || !text) {
        throw new Error(
          "Codex CLI 未登录或调用失败: " + (result.stderr || result.stdout || "unknown error")
        );
      }

      return { text };
    }
  };
}
