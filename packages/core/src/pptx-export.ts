/**
 * PPT 导出
 *
 * 将 normalized.md 内容转换为 PowerPoint 演示文稿：
 * - # 标题 → 单独封面页（大标题）
 * - ## 子标题 → 每个新 section 起一页（标题 + 内容区）
 * - 普通段落 / 列表 → 追加到当前页内容区
 * - 若无 section 划分则每 N 行一页
 */

// pptxgenjs 使用 CommonJS default export
import PptxGenJS from "pptxgenjs";
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const pptxgen: typeof PptxGenJS = (PptxGenJS as any).default ?? PptxGenJS;

export interface PptxExportOptions {
  title: string;
  content: string;
  outputPath: string;
  /** 演示文稿作者，默认"内容工作台" */
  author?: string;
}

interface Slide {
  heading: string;
  bullets: string[];
}

// 把 Markdown 按 ## 切分成若干幻灯片
function parseMarkdownSlides(md: string): Slide[] {
  const lines = md.split("\n");
  const slides: Slide[] = [];
  let current: Slide | null = null;

  for (const raw of lines) {
    const line = raw.trim();

    if (line.startsWith("# ")) {
      // 顶级标题：单独一张封面幻灯片（bullets 为空）
      slides.push({ heading: line.slice(2).trim(), bullets: [] });
      current = null;
      continue;
    }

    if (line.startsWith("## ")) {
      current = { heading: line.slice(3).trim(), bullets: [] };
      slides.push(current);
      continue;
    }

    if (!current) {
      // 还没有 section，建一个无标题幻灯片
      current = { heading: "", bullets: [] };
      slides.push(current);
    }

    if (!line) continue;

    // 列表项去掉前缀符号
    const bullet = line.replace(/^[-*•]\s+/, "").replace(/^\d+\.\s+/, "").trim();
    if (bullet) {
      current.bullets.push(bullet);
    }
  }

  // 如果整个内容没有 ## 分节，按每 8 条 bullet 一页强制分页
  if (slides.length === 1 && slides[0]!.bullets.length > 8) {
    const all = slides[0]!;
    const pages: Slide[] = [{ heading: all.heading, bullets: [] }];
    for (const b of all.bullets) {
      const last = pages.at(-1)!;
      if (last.bullets.length >= 8) {
        pages.push({ heading: `${all.heading}（续）`, bullets: [b] });
      } else {
        last.bullets.push(b);
      }
    }
    return pages;
  }

  return slides.filter((s) => s.heading || s.bullets.length > 0);
}

// 颜色主题
const THEME = {
  accent: "0F7B6C",
  dark: "111827",
  gray: "6B7280",
  light: "F9FAFB",
  white: "FFFFFF",
  border: "E5E7EB",
};

export async function exportPptx(options: PptxExportOptions): Promise<void> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const prs = new (pptxgen as any)();
  prs.author = options.author ?? "内容工作台";
  prs.title = options.title;
  prs.layout = "LAYOUT_WIDE"; // 16:9 1333×750pt

  const slides = parseMarkdownSlides(options.content);

  if (slides.length === 0) {
    // 兜底：空内容也生成一张标题页
    slides.push({ heading: options.title || "幻灯片", bullets: [] });
  }

  slides.forEach((s, idx) => {
    const slide = prs.addSlide();

    // 背景
    slide.background = { color: THEME.white };

    const isCover = idx === 0;

    if (isCover) {
      // 封面：全宽标题 + 装饰条
      slide.addShape(prs.ShapeType.rect, {
        x: 0, y: 0, w: "100%", h: 0.08,
        fill: { color: THEME.accent },
        line: { type: "none" },
      });
      slide.addText(s.heading || options.title, {
        x: 0.6, y: 1.6, w: 11.8, h: 1.8,
        fontSize: 44,
        bold: true,
        color: THEME.dark,
        fontFace: "Arial",
        align: "left",
        wrap: true,
      });
      if (s.bullets.length > 0) {
        slide.addText(s.bullets.join("\n"), {
          x: 0.6, y: 3.8, w: 11.8, h: 2.5,
          fontSize: 20,
          color: THEME.gray,
          fontFace: "Arial",
          align: "left",
          wrap: true,
        });
      }
      slide.addText("内容工作台", {
        x: 0.6, y: 6.9, w: 11.8, h: 0.3,
        fontSize: 11,
        color: THEME.gray,
        fontFace: "Arial",
        align: "right",
      });
    } else {
      // 内容页：顶部色条 + 标题 + bullets
      slide.addShape(prs.ShapeType.rect, {
        x: 0, y: 0, w: "100%", h: 0.06,
        fill: { color: THEME.accent },
        line: { type: "none" },
      });

      if (s.heading) {
        slide.addText(s.heading, {
          x: 0.5, y: 0.3, w: 12.3, h: 0.9,
          fontSize: 28,
          bold: true,
          color: THEME.dark,
          fontFace: "Arial",
          align: "left",
        });
      }

      if (s.bullets.length > 0) {
        const bulletObjs = s.bullets.map((b) => ({
          text: b,
          options: {
            bullet: { type: "bullet" as const },
            fontSize: 18,
            color: THEME.dark,
            paraSpaceAfter: 6,
          },
        }));
        slide.addText(bulletObjs, {
          x: 0.5,
          y: s.heading ? 1.4 : 0.5,
          w: 12.3,
          h: s.heading ? 5.0 : 6.2,
          fontFace: "Arial",
          align: "left",
          valign: "top",
          wrap: true,
        });
      }

      // 页码
      slide.addText(`${idx + 1} / ${slides.length}`, {
        x: 0.5, y: 6.9, w: 12.3, h: 0.3,
        fontSize: 10,
        color: THEME.gray,
        fontFace: "Arial",
        align: "right",
      });
    }
  });

  await prs.writeFile({ fileName: options.outputPath });
}
