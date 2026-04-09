import fs from "node:fs/promises";
import path from "node:path";

import type { VendoredSkillName } from "./types.js";

interface ImportBaoyuSkillInput {
  sourceRoot: string;
  workspaceRoot: string;
}

interface ImportBaoyuSkillsInput extends ImportBaoyuSkillInput {
  skills?: VendoredSkillName[];
}

interface ImportBaoyuSkillsResult {
  vendorRoot: string;
  importedSkills: VendoredSkillName[];
  importedFiles: string[];
}

async function pathExists(filePath: string) {
  return fs
    .stat(filePath)
    .then(() => true)
    .catch(() => false);
}

async function copyFileIfPresent(sourcePath: string, targetPath: string, importedFiles: string[]) {
  if (!(await pathExists(sourcePath))) {
    return;
  }

  await fs.mkdir(path.dirname(targetPath), { recursive: true });
  await fs.copyFile(sourcePath, targetPath);
  importedFiles.push(targetPath);
}

async function copyDirectoryFiles(sourceDir: string, targetDir: string, importedFiles: string[]) {
  if (!(await pathExists(sourceDir))) {
    return;
  }

  const entries = await fs.readdir(sourceDir, { withFileTypes: true });
  await fs.mkdir(targetDir, { recursive: true });

  for (const entry of entries) {
    const sourcePath = path.join(sourceDir, entry.name);
    const targetPath = path.join(targetDir, entry.name);

    if (entry.isDirectory()) {
      await copyDirectoryFiles(sourcePath, targetPath, importedFiles);
    } else if (entry.isFile()) {
      await fs.copyFile(sourcePath, targetPath);
      importedFiles.push(targetPath);
    }
  }
}

async function importSingleSkill(
  sourceRoot: string,
  vendorRoot: string,
  skillName: VendoredSkillName,
  importedFiles: string[]
) {
  const sourceSkillRoot = path.join(sourceRoot, "skills", skillName);
  const targetSkillRoot = path.join(vendorRoot, "skills", skillName);

  await copyFileIfPresent(
    path.join(sourceSkillRoot, "SKILL.md"),
    path.join(targetSkillRoot, "SKILL.md"),
    importedFiles
  );
  await copyDirectoryFiles(
    path.join(sourceSkillRoot, "scripts"),
    path.join(targetSkillRoot, "scripts"),
    importedFiles
  );
  await copyDirectoryFiles(
    path.join(sourceSkillRoot, "prompts"),
    path.join(targetSkillRoot, "prompts"),
    importedFiles
  );
  await copyDirectoryFiles(
    path.join(sourceSkillRoot, "references"),
    path.join(targetSkillRoot, "references"),
    importedFiles
  );
}

export async function importBaoyuSkillsFromLocalCheckout(
  input: ImportBaoyuSkillsInput
): Promise<ImportBaoyuSkillsResult> {
  const vendorRoot = path.join(input.workspaceRoot, "vendor/baoyu-skills");
  const importedFiles: string[] = [];
  const requestedSkills = input.skills ?? ["baoyu-image-gen", "baoyu-imagine"];
  const importedSkills: VendoredSkillName[] = [];

  for (const skillName of requestedSkills) {
    const beforeCount = importedFiles.length;
    await importSingleSkill(input.sourceRoot, vendorRoot, skillName, importedFiles);
    if (importedFiles.length > beforeCount) {
      importedSkills.push(skillName);
    }
  }

  return {
    vendorRoot,
    importedSkills,
    importedFiles
  };
}

export async function importBaoyuImageGenFromLocalCheckout(
  input: ImportBaoyuSkillInput
): Promise<{ vendorRoot: string; importedFiles: string[] }> {
  const result = await importBaoyuSkillsFromLocalCheckout({
    ...input,
    skills: ["baoyu-image-gen"]
  });

  return {
    vendorRoot: path.join(result.vendorRoot, "skills/baoyu-image-gen"),
    importedFiles: result.importedFiles
  };
}
