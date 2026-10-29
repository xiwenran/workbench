import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { syncSkillsFromGithub } from "./github-skill-sync.js";

test("技能同步逐项报告失败，缓存只写入成功的文件且不留临时文件", async (context) => {
  const cacheDir = await fs.mkdtemp(path.join(os.tmpdir(), "skill-sync-"));
  const files: Record<string, { status: number; body: string }> = {
    "good.json": { status: 200, body: JSON.stringify({ id: "good", name: "好技能", steps: [] }) },
    "broken.json": { status: 200, body: JSON.stringify({ id: "broken" }) },
    "missing.json": { status: 404, body: "" },
  };
  context.mock.method(globalThis, "fetch", async (url: string) => {
    if (url.endsWith("/contents/skills")) return Response.json([...Object.keys(files), "../escape.json"].map(name => ({ name, type: "file", download_url: `https://raw.example/${name}` })));
    const file = files[url.split("/").pop()!]!;
    return new Response(file.body, { status: file.status });
  });

  const result = await syncSkillsFromGithub("https://github.com/owner/repo", cacheDir);

  assert.deepEqual(result.skills.map(skill => skill.id), ["good"]);
  assert.deepEqual(result.failed.map(item => item.file).sort(), ["../escape.json", "broken.json", "missing.json"]);
  assert.deepEqual(await fs.readdir(cacheDir), ["good.json"]);
});
