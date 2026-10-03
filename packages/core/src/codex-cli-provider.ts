import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { createShellExecutor } from "./system-shell.js";

import type { ChatProvider, ChatRequest, ChatResponse, ProviderSecretConfig } from "./types.js";

/** 验证 CLI 外壳确实能启动底层平台二进制。 */
function checkCodexBin(bin: string): string | undefined {
  const result = spawnSync(bin, ["--version"], {
    encoding: "utf8",
    timeout: 5_000,
    env: process.env
  });
  if (result.status === 0 && /^codex-cli\s/m.test(result.stdout ?? "")) return undefined;
  return (result.error?.message || result.stderr?.trim() || result.stdout?.trim() || `退出码 ${result.status}`)
    .split(/\r?\n/, 1)[0]!
    .slice(0, 300);
}

/** 优先用 PATH 中的 CLI；外壳损坏时验证并选用本机已存在的受支持候选。 */
export function resolveCodexBin(): string {
  const explicit = process.env["CODEX_CLI_PATH"]?.trim();
  if (explicit) {
    const error = checkCodexBin(explicit);
    if (error) throw new Error(`CODEX_CLI_PATH 指向的 Codex CLI 无法启动（${explicit}）：${error}`);
    return explicit;
  }
  const whichResult = spawnSync("which", ["codex"], { encoding: "utf8" });
  const fromPath = whichResult.status === 0 ? whichResult.stdout.trim().split("\n")[0] : undefined;
  const candidates = [
    fromPath,
    `${os.homedir()}/.local/bin/codex`,
    "/Applications/ChatGPT.app/Contents/Resources/codex"
  ].filter((candidate): candidate is string => Boolean(candidate));
  const failures: string[] = [];
  for (const candidate of new Set(candidates)) {
    const error = checkCodexBin(candidate);
    if (!error) {
      if (failures.length) console.warn(`Codex CLI 候选不可用：${failures.join("；")}；改用 ${candidate}`);
      return candidate;
    }
    failures.push(`${candidate}: ${error}`);
  }
  throw new Error(`没有可用的 Codex CLI：${failures.join("；")}`);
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
  const executor = createShellExecutor();
  return {
    dispose: executor.dispose,
    async chat(input: ChatRequest): Promise<ChatResponse> {
      const codexBin = resolveCodexBin();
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

      let result: Awaited<ReturnType<typeof executor.executeResult>>;
      try {
        result = await executor.executeResult({
        cmd: "", executable: codexBin, args,
        env: process.env,
        cwd: os.tmpdir(),
        timeoutMs: 120000,
        maxBuffer: 1024 * 1024
        });
      } catch (error) {
        try { fs.unlinkSync(outFile); } catch { /* 本次临时输出尚未生成。 */ }
        throw error;
      }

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
