import fs from "node:fs/promises";
import path from "node:path";

import type {
  ImagineRunner,
  ImagineRunnerConfig,
  ImagineRunnerGenerateResult
} from "./types.js";

interface ShellInvocation {
  cmd: string;
  cwd?: string;
  env?: Record<string, string | undefined>;
}

type ExecLike = (input: ShellInvocation) => Promise<string>;

function shellQuote(value: string) {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

function joinCommand(command: string, args: string[]) {
  return [command, ...args].map(shellQuote).join(" ");
}

export function buildBaoyuImagineSmokeCommand(config: ImagineRunnerConfig) {
  return joinCommand(config.command, [...config.args, "--help"]);
}

function buildCommand(config: ImagineRunnerConfig, promptPath: string, outputDir: string, stem: string) {
  if (config.contract === "baoyu-image-gen") {
    const outputPath = path.join(outputDir, `${stem}.${config.outputFormat ?? "png"}`);
    const args = [
      ...config.args,
      "--promptfiles",
      promptPath,
      "--image",
      outputPath,
      "--json"
    ];

    return joinCommand(config.command, args);
  }

  const args = [
    ...config.args,
    "--prompt-file",
    promptPath,
    "--output-dir",
    outputDir,
    "--output-stem",
    stem,
    "--format",
    config.outputFormat ?? "png"
  ];

  return joinCommand(config.command, args);
}

function parseStdout(stdout: string): Partial<ImagineRunnerGenerateResult> {
  try {
    return JSON.parse(stdout) as Partial<ImagineRunnerGenerateResult>;
  } catch {
    return {};
  }
}

export function createBaoyuImagineRunner(
  config: ImagineRunnerConfig,
  execLike: ExecLike
): ImagineRunner {
  return {
    async generate(input) {
      const stdout = await execLike({
        cmd: buildCommand(config, input.promptPath, input.outputDir, input.stem),
        cwd: config.workingDirectory
      });
      const parsed = parseStdout(stdout);
      const outputPath =
        parsed.outputPath ?? path.join(input.outputDir, `${input.stem}.${config.outputFormat ?? "png"}`);
      const binary =
        parsed.binary ??
        (await fs.readFile(outputPath).catch(() => new Uint8Array()));

      return {
        outputPath,
        mimeType: parsed.mimeType ?? "image/png",
        extension: parsed.extension ?? (config.outputFormat ?? "png"),
        binary
      };
    }
  };
}
