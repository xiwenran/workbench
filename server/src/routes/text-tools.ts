import { Hono } from "hono";
import type { WorkbenchService } from "../../../../packages/core/src/workbench-service.js";

/**
 * 文字工具组（P4-3）路由
 * 六个独立工具：翻译 / 整理排版 / 转网页 HTML / 网页转 Markdown / YouTube 字幕 / 图片压缩
 * 均直接处理用户粘贴/上传的内容，不依赖项目已导入的 normalized.md。
 */
export function createTextToolsRouter(svc: WorkbenchService) {
  const app = new Hono();

  app.post("/projects/:projectId/text-tools/translate", async (c) => {
    const projectId = c.req.param("projectId");
    const body = await c.req.json();
    const result = await svc.translateStandaloneText({ ...body, projectId });
    return c.json(result);
  });

  app.post("/projects/:projectId/text-tools/format", async (c) => {
    const projectId = c.req.param("projectId");
    const body = await c.req.json();
    const result = await svc.formatStandaloneText({ ...body, projectId });
    return c.json(result);
  });

  app.post("/projects/:projectId/text-tools/markdown-to-html", async (c) => {
    const projectId = c.req.param("projectId");
    const body = await c.req.json();
    const result = await svc.convertMarkdownToHtmlStandalone({ ...body, projectId });
    return c.json(result);
  });

  app.post("/projects/:projectId/text-tools/url-to-markdown", async (c) => {
    const projectId = c.req.param("projectId");
    const body = await c.req.json();
    const result = await svc.convertUrlToMarkdownStandalone({ ...body, projectId });
    return c.json(result);
  });

  app.post("/projects/:projectId/text-tools/youtube-transcript", async (c) => {
    const projectId = c.req.param("projectId");
    const body = await c.req.json();
    const result = await svc.extractYoutubeSubtitleStandalone({ ...body, projectId });
    return c.json(result);
  });

  app.post("/projects/:projectId/text-tools/compress-image", async (c) => {
    const projectId = c.req.param("projectId");
    const form = await c.req.formData();
    const file = form.get("file");
    if (!(file instanceof File)) {
      return c.json({ error: "缺少要上传的图片文件" }, 400);
    }
    const buffer = Buffer.from(await file.arrayBuffer());
    const result = await svc.compressUploadedImage({
      projectId,
      fileName: file.name,
      data: buffer
    });
    return c.json(result);
  });

  return app;
}
