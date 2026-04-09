import fs from "node:fs/promises";
import path from "node:path";

import type { ImagineRunnerConfig, VendoredSkillName, VendoredSkillStatus } from "./types.js";

function vendoredSkillRoot(workspaceRoot: string, skillName: VendoredSkillName) {
  return path.join(workspaceRoot, "vendor/baoyu-skills/skills", skillName);
}

export function getVendoredSkillEntry(workspaceRoot: string, skillName: VendoredSkillName) {
  return path.join(vendoredSkillRoot(workspaceRoot, skillName), "scripts/main.ts");
}

export function getVendoredBaoyuImageGenEntry(workspaceRoot: string) {
  return getVendoredSkillEntry(workspaceRoot, "baoyu-image-gen");
}

export function getVendoredBaoyuImagineEntry(workspaceRoot: string) {
  return getVendoredSkillEntry(workspaceRoot, "baoyu-imagine");
}

export async function getVendoredSkillStatus(
  workspaceRoot: string,
  skillName: VendoredSkillName
): Promise<VendoredSkillStatus> {
  const entryPath = getVendoredSkillEntry(workspaceRoot, skillName);
  const skillRoot = vendoredSkillRoot(workspaceRoot, skillName);
  const available = await fs
    .stat(entryPath)
    .then((stat) => stat.isFile())
    .catch(() => false);
  const [scriptBody, scripts, prompts, references] = await Promise.all([
    available ? fs.readFile(entryPath, "utf8").catch(() => "") : Promise.resolve(""),
    fs.stat(path.join(skillRoot, "scripts")).then((stat) => stat.isDirectory()).catch(() => false),
    fs.stat(path.join(skillRoot, "prompts")).then((stat) => stat.isDirectory()).catch(() => false),
    fs.stat(path.join(skillRoot, "references")).then((stat) => stat.isDirectory()).catch(() => false)
  ]);

  return {
    available,
    entryPath,
    isStub: scriptBody.includes("compatibility stub"),
    layout: {
      scripts,
      prompts,
      references
    }
  };
}

export async function getVendoredBaoyuImageGenStatus(workspaceRoot: string) {
  return getVendoredSkillStatus(workspaceRoot, "baoyu-image-gen");
}

export async function getVendoredBaoyuImagineStatus(workspaceRoot: string) {
  return getVendoredSkillStatus(workspaceRoot, "baoyu-imagine");
}

export async function getPreferredVendoredImagineRunnerPreset(
  workspaceRoot: string
): Promise<ImagineRunnerConfig> {
  const imagineStatus = await getVendoredBaoyuImagineStatus(workspaceRoot);
  if (imagineStatus.available) {
    return {
      enabled: false,
      command: "npx",
      args: ["-y", "bun", imagineStatus.entryPath],
      workingDirectory: path.join(workspaceRoot, "vendor/baoyu-skills"),
      outputFormat: "png",
      contract: "baoyu-image-gen"
    };
  }

  return getVendoredImagineRunnerPreset(workspaceRoot);
}

export function getVendoredImagineRunnerPreset(workspaceRoot: string): ImagineRunnerConfig {
  return {
    enabled: false,
    command: "npx",
    args: ["-y", "bun", getVendoredBaoyuImageGenEntry(workspaceRoot)],
    workingDirectory: path.join(workspaceRoot, "vendor/baoyu-skills"),
    outputFormat: "png",
    contract: "baoyu-image-gen"
  };
}
