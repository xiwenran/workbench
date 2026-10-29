import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { ProjectFileAccessError, type WorkbenchService } from "../../../packages/core/src/workbench-service.js";
import { createSystemRouter } from "./system.js";

test("系统接口只读项目内文本、只返回图片且禁止 SVG 脚本、外部打开不接受本机文件", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "cw-system-route-"));
  await fs.writeFile(path.join(dir, "note.txt"), "本机文本", "utf8");
  await fs.writeFile(path.join(dir, "icon.svg"), "<svg xmlns='http://www.w3.org/2000/svg'><script>alert(1)</script></svg>", "utf8");
  const svc = { readProjectFile: async (filePath: string) => { if (filePath.endsWith("inside.md")) return "项目正文"; throw new ProjectFileAccessError("只能读取已登记项目文件夹内的文件"); } } as unknown as WorkbenchService;
  const app = createSystemRouter(svc);
  const get = (url: string) => app.request(url);

  assert.equal(await (await get(`/system/file?path=${encodeURIComponent("/p/inside.md")}`)).text(), "项目正文");
  assert.equal((await get(`/system/file?path=${encodeURIComponent(path.join(dir, "note.txt"))}`)).status, 403);
  assert.equal((await get(`/system/image?path=${encodeURIComponent(path.join(dir, "note.txt"))}`)).status, 415);
  const svg = await get(`/system/image?path=${encodeURIComponent(path.join(dir, "icon.svg"))}`);
  assert.equal(svg.status, 200);
  assert.match(svg.headers.get("Content-Security-Policy") ?? "", /sandbox/);
  assert.equal(svg.headers.get("X-Content-Type-Options"), "nosniff");
  const open = await app.request("/system/open-external", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ url: `file://${path.join(dir, "note.txt")}` }) });
  assert.equal(open.status, 400);
});
