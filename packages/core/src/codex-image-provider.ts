import { createShellExecutor } from "./system-shell.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";

import type { ImageGenerateResult, ImageProvider, ImageProviderSecretConfig } from "./types.js";
import { resolveCodexBin } from "./codex-cli-provider.js";

const DEFAULT_TIMEOUT_MS = 300_000;
const OUTPUT_FILENAME = "output.png";

/** 从 `codex exec --json` 的 JSONL 事件流里解析 thread_id（thread.started 事件）。解析不到返回 undefined。 */
function parseThreadId(stdout: string): string | undefined {
  for (const line of stdout.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) continue;
    try {
      const event = JSON.parse(trimmed);
      if (event?.type === "thread.started" && typeof event.thread_id === "string") {
        return event.thread_id;
      }
    } catch {
      // 非 JSON 行，忽略
    }
  }
  return undefined;
}

/** 在 codex 自身的生图目录（CODEX_HOME/generated_images/<threadId>/）里找本次产物：要求恰好一张 PNG。 */
function findImageInThreadDir(threadId: string): string | undefined {
  const codexHome = process.env["CODEX_HOME"] ?? path.join(os.homedir(), ".codex");
  const dir = path.join(codexHome, "generated_images", threadId);
  if (!fs.existsSync(dir)) return undefined;
  const pngs = fs.readdirSync(dir).filter((name) => name.toLowerCase().endsWith(".png"));
  if (pngs.length !== 1) return undefined;
  return path.join(dir, pngs[0]!);
}

function buildInstruction(prompt: string, size: string | undefined, targetPath: string): string {
  const sizeHint = size ? `\n图片尺寸/比例：${size}` : "";
  return [
    "请生成一张图片。",
    `图片内容要求：${prompt.trim()}`,
    sizeHint,
    `生成完成后，把最终图片文件复制（或另存为）到这个绝对路径，文件名必须完全一致：${targetPath}`,
    "复制完成后请确认已保存到该路径，不要输出其他多余内容。",
    "如果无法生成图片，请直接说明原因。"
  ]
    .filter(Boolean)
    .join("\n");
}

export function createCodexImageProvider(config: ImageProviderSecretConfig): ImageProvider {
  const executor = createShellExecutor();
  return {
    dispose: executor.dispose,
    async generate(input): Promise<ImageGenerateResult> {
      const codexBin = resolveCodexBin();
      const model = config.model?.trim();
      const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "codex-image-"));
      const targetPath = path.join(workDir, OUTPUT_FILENAME);
      const instruction = buildInstruction(input.prompt, input.size ?? config.size, targetPath);

      const args = [
        "exec",
        "--json",
        // 跳过用户级 $CODEX_HOME/config.toml：规避 Echo 装在 Codex 侧的派发闸门拦截
        // exec 会话首个工具调用（否则会被迫改用子代理生图，产物落进取不回的子线程目录）；
        // 同时避免读取项目 AGENTS.md 造成输出污染
        "--ignore-user-config",
        "--skip-git-repo-check",
        "--sandbox",
        "workspace-write",
        ...(model ? ["-m", model] : []),
        "--",
        instruction
      ];

      let result: Awaited<ReturnType<typeof executor.executeResult>>;
      try {
        result = await executor.executeResult({
        cmd: "", executable: codexBin, args,
        env: process.env,
        cwd: workDir,
        timeoutMs: DEFAULT_TIMEOUT_MS,
        maxBuffer: 64 * 1024 * 1024,
        });
      } catch (error) {
        cleanup(workDir);
        throw new Error(`Codex CLI 未安装或调用失败: ${error instanceof Error ? error.message : String(error)}`);
      }

      const stdout = result.stdout ?? "";
      const stderr = result.stderr ?? "";

      if (result.status !== 0) {
        cleanup(workDir);
        throw new Error(
          `Codex CLI 生图失败（退出码 ${result.status ?? "unknown"}）: ${stderr || stdout || "unknown error"}`
        );
      }

      // 优先取模型按指令复制到的固定路径；模型未遵照指令时，退化为按 thread_id 从
      // Codex 自身生图目录里找本次产物（要求恰好一张，避免拿错并发场景下的其他产物）。
      let sourcePath = fs.existsSync(targetPath) ? targetPath : undefined;
      if (!sourcePath) {
        const threadId = parseThreadId(stdout);
        sourcePath = threadId ? findImageInThreadDir(threadId) : undefined;
      }

      if (!sourcePath) {
        cleanup(workDir);
        throw new Error(
          `Codex CLI 生图未产出可识别的图片文件: ${stdout.slice(-2000) || stderr.slice(-2000) || "no output"}`
        );
      }

      const binary = fs.readFileSync(sourcePath);
      cleanup(workDir);

      return {
        mimeType: "image/png",
        extension: "png",
        binary
      };
    }
  };
}

function cleanup(workDir: string) {
  try {
    fs.rmSync(workDir, { recursive: true, force: true });
  } catch {
    // 清理失败不影响主流程
  }
}
