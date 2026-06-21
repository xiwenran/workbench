import { Hono } from "hono";
import fs from "node:fs/promises";
import path from "node:path";
import { spawn } from "node:child_process";
import type { WorkbenchService } from "../../../../packages/core/src/workbench-service.js";

/** 用 macOS `open` 命令打开 URL 或文件路径 */
function openNative(target: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const proc = spawn("open", [target], { detached: true, stdio: "ignore" });
    proc.on("error", reject);
    proc.on("close", (code) => {
      if (code === 0) resolve();
      else reject(new Error(`open exited with code ${code}`));
    });
  });
}

/** 在 Finder 中定位文件（Reveal） */
function revealInFinder(filePath: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const proc = spawn("open", ["-R", filePath], { detached: true, stdio: "ignore" });
    proc.on("error", reject);
    proc.on("close", (code) => {
      if (code === 0) resolve();
      else reject(new Error(`open -R exited with code ${code}`));
    });
  });
}

export function createSystemRouter(svc: WorkbenchService) {
  const app = new Hono();

  // POST /api/system/test-image — 用指定 provider 生成测试图
  app.post("/system/test-image", async (c) => {
    const input = await c.req.json();
    const result = await svc.generateTestImage(input);
    return c.json(result);
  });

  // POST /api/system/smoke-runner — 测试 Imagine Runner
  app.post("/system/smoke-runner", async (c) => {
    const result = await svc.smokeTestImagineRunner();
    return c.json(result);
  });

  // POST /api/system/compress-image — 压缩图片
  app.post("/system/compress-image", async (c) => {
    const input = await c.req.json();
    const result = await svc.compressImage(input);
    return c.json(result);
  });

  // GET /api/system/file?path=... — 读取本地文本文件
  app.get("/system/file", async (c) => {
    const filePath = c.req.query("path");
    if (!filePath) return c.json({ error: "path required" }, 400);
    try {
      const content = await fs.readFile(filePath, "utf8");
      return c.text(content);
    } catch {
      return c.json({ error: "file not found" }, 404);
    }
  });

  // GET /api/system/image?path=... — 读取本地图片（前端预览用）
  app.get("/system/image", async (c) => {
    const filePath = c.req.query("path");
    if (!filePath) return c.json({ error: "path required" }, 400);

    try {
      const ext = path.extname(filePath).toLowerCase();
      const mimeMap: Record<string, string> = {
        ".png": "image/png",
        ".jpg": "image/jpeg",
        ".jpeg": "image/jpeg",
        ".gif": "image/gif",
        ".webp": "image/webp",
        ".svg": "image/svg+xml"
      };
      const mimeType = mimeMap[ext] ?? "application/octet-stream";
      const data = await fs.readFile(filePath);
      return new Response(data, {
        headers: { "Content-Type": mimeType }
      });
    } catch {
      return c.json({ error: "file not found" }, 404);
    }
  });

  // POST /api/system/open-external — 用系统默认程序打开 URL 或文件路径
  app.post("/system/open-external", async (c) => {
    const { url } = await c.req.json();
    const allowed = ["https:", "http:", "file:"];
    const proto = new URL(url).protocol;
    if (!allowed.includes(proto)) {
      return c.json({ error: `不支持的协议: ${proto}` }, 400);
    }
    await openNative(url);
    return c.json({ ok: true });
  });

  // POST /api/system/reveal-path — 在 Finder 中显示文件
  app.post("/system/reveal-path", async (c) => {
    const { filePath } = await c.req.json();
    await revealInFinder(filePath);
    return c.json({ ok: true });
  });

  // ── 扩展 ─────────────────────────────────────────────────────────
  app.post("/system/extensions/register", async (c) => {
    const { url } = await c.req.json();
    const manifestUrl = url.endsWith("/") ? `${url}manifest.json` : `${url}/manifest.json`;
    await svc.registerExtension({
      url,
      loader: async () => {
        const resp = await fetch(manifestUrl);
        if (!resp.ok) throw new Error(`Failed to load manifest from ${manifestUrl}: ${resp.status}`);
        return resp.json() as Promise<import("../../../../packages/core/src/types.js").ExtensionManifest>;
      }
    });
    return c.json({ ok: true });
  });

  // ── Vendor import ────────────────────────────────────────────────
  app.post("/system/vendor/import-baoyu-skills", async (c) => {
    const { sourceRoot } = await c.req.json();
    const result = await svc.importVendoredBaoyuSkills(sourceRoot);
    return c.json(result);
  });

  app.post("/system/vendor/import-baoyu-image-gen", async (c) => {
    const { sourceRoot } = await c.req.json();
    const result = await svc.importVendoredBaoyuImageGen(sourceRoot);
    return c.json(result);
  });

  return app;
}
