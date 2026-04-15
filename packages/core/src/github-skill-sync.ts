import { readFile, writeFile, mkdir, readdir } from "node:fs/promises";
import { join } from "node:path";
import type { WorkbenchSkill } from "./skill-types.js";

/* ================================================================
   GitHub Skill Sync
   从 GitHub repo 下载 skills/*.json 文件，缓存到本地
   ================================================================ */

/** 把 https://github.com/owner/repo 解析为 API URL */
function parseRepoUrl(repoUrl: string): { apiBase: string; owner: string; repo: string } {
  const url = repoUrl.trim().replace(/\/$/, "");
  const match = url.match(/github\.com\/([^/]+)\/([^/]+)/);
  if (!match) {
    throw new Error(`无效的 GitHub 仓库地址：${repoUrl}（格式：https://github.com/owner/repo）`);
  }
  const [, owner, repo] = match;
  return {
    apiBase: `https://api.github.com/repos/${owner}/${repo}`,
    owner,
    repo,
  };
}

/** 从 GitHub Contents API 下载 skills/ 目录下的所有 .json 文件 */
export async function syncSkillsFromGithub(
  repoUrl: string,
  cacheDir: string
): Promise<WorkbenchSkill[]> {
  const { apiBase } = parseRepoUrl(repoUrl);

  // 列出 skills/ 目录内容
  const listUrl = `${apiBase}/contents/skills`;
  const listResp = await fetch(listUrl, {
    headers: {
      Accept: "application/vnd.github+json",
      "User-Agent": "ContentWorkbench/1.0",
    },
  });

  if (!listResp.ok) {
    if (listResp.status === 404) {
      throw new Error(`仓库中没有找到 skills/ 目录，请确认 repo 结构。`);
    }
    throw new Error(`GitHub API 请求失败：${listResp.status} ${listResp.statusText}`);
  }

  const entries = (await listResp.json()) as Array<{
    name: string;
    type: string;
    download_url: string | null;
  }>;

  const jsonFiles = entries.filter(
    (e) => e.type === "file" && e.name.endsWith(".json") && e.download_url
  );

  if (jsonFiles.length === 0) {
    return [];
  }

  // 确保缓存目录存在
  await mkdir(cacheDir, { recursive: true });

  const skills: WorkbenchSkill[] = [];

  for (const file of jsonFiles) {
    try {
      const resp = await fetch(file.download_url!);
      if (!resp.ok) continue;
      const text = await resp.text();
      const skill = JSON.parse(text) as WorkbenchSkill;

      // 基本校验
      if (!skill.id || !skill.name || !Array.isArray(skill.steps)) {
        console.warn(`[skill-sync] 跳过格式不合法的文件：${file.name}`);
        continue;
      }

      // 写入缓存
      await writeFile(join(cacheDir, file.name), text, "utf-8");
      skills.push(skill);
    } catch (e) {
      console.warn(`[skill-sync] 下载失败：${file.name}`, e);
    }
  }

  return skills;
}

/** 读取本地缓存的所有 skills */
export async function listCachedSkills(cacheDir: string): Promise<WorkbenchSkill[]> {
  try {
    const files = await readdir(cacheDir);
    const skills: WorkbenchSkill[] = [];

    for (const file of files) {
      if (!file.endsWith(".json")) continue;
      try {
        const text = await readFile(join(cacheDir, file), "utf-8");
        const skill = JSON.parse(text) as WorkbenchSkill;
        if (skill.id && skill.name && Array.isArray(skill.steps)) {
          skills.push(skill);
        }
      } catch {
        // 忽略损坏的缓存文件
      }
    }

    return skills;
  } catch {
    return [];
  }
}
