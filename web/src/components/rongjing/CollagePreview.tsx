import { useEffect, useRef, useState } from 'react';
import type { RongjingCollageTemplate } from '@core/rongjing-workspace.js';
import { collageGroups, collageLayout, fitInside, type CollageFitMode } from '@core/collage-layout.js';
import type { SelectedImage } from './ProjectImages.js';
import { TEACHER_COVER_NAME, teacherCoverStyle } from '@core/teacher-cover-template.js';

export type CollageTextMode = 'none' | 'highlight' | 'plain';

export type CollageAppearance = {
  background: 'auto' | 'color' | 'image';
  backgroundUrl?: string;
  blur: number;
  fitMode?: CollageFitMode;
  textMode?: CollageTextMode;
  textAngle?: number;
  text: string;
  textColor: string;
  textSize: number;
};

function canvas(width: number, height: number) {
  const value = document.createElement('canvas'); value.width = Math.round(width); value.height = Math.round(height);
  if (value.width * value.height > 40_000_000) throw new Error('拼图过大，请降低分辨率');
  return value;
}

async function loadImage(url: string) {
  const image = new Image(); image.src = url;
  await image.decode();
  return image;
}

function drawContain(ctx: CanvasRenderingContext2D, image: CanvasImageSource & { width: number; height: number }, x: number, y: number, width: number, height: number) {
  const fitted = fitInside(image.width, image.height, width, height);
  ctx.drawImage(image, x + (width - fitted.width) / 2, y + (height - fitted.height) / 2, fitted.width, fitted.height);
}

function drawCover(ctx: CanvasRenderingContext2D, image: HTMLImageElement, x: number, y: number, width: number, height: number) {
  const srcW = image.naturalWidth || image.width;
  const srcH = image.naturalHeight || image.height;
  if (!srcW || !srcH || !width || !height) return;
  const scale = Math.max(width / srcW, height / srcH);
  const cropW = width / scale;
  const cropH = height / scale;
  const sx = Math.max(0, (srcW - cropW) / 2);
  const sy = Math.max(0, (srcH - cropH) / 2);
  ctx.drawImage(image, sx, sy, cropW, cropH, x, y, width, height);
}

function isLightHex(color: string): boolean {
  const clean = color.replace('#', '').trim();
  if (clean.length !== 6) return false;
  const r = parseInt(clean.slice(0, 2), 16);
  const g = parseInt(clean.slice(2, 4), 16);
  const b = parseInt(clean.slice(4, 6), 16);
  if ([r, g, b].some(Number.isNaN)) return false;
  return (0.299 * r + 0.587 * g + 0.114 * b) > 180;
}

async function mosaic(
  images: SelectedImage[],
  template: RongjingCollageTemplate,
  scale: number,
  fitMode: CollageFitMode,
  opaqueBackground: boolean,
) {
  const first = await loadImage(images[0]!.previewUrl);
  const sourceAspect = first.naturalHeight > 0 ? first.naturalWidth / first.naturalHeight : 16 / 9;
  const layout = collageLayout(template, sourceAspect, { fitMode });
  const value = canvas(layout.width * scale, layout.height * scale), ctx = value.getContext('2d')!;
  ctx.scale(scale, scale);
  if (opaqueBackground) {
    ctx.fillStyle = template.backgroundColor;
    ctx.fillRect(0, 0, layout.width, layout.height);
  }
  for (let i = 0; i < Math.min(images.length, layout.cells.length); i++) {
    const image = i === 0 ? first : await loadImage(images[i]!.previewUrl), cell = layout.cells[i]!;
    if (fitMode === 'cover') {
      drawCover(ctx, image, cell.x, cell.y, cell.width, cell.height);
    } else {
      drawContain(ctx, image, cell.x, cell.y, cell.width, cell.height);
    }
  }
  return value;
}

export async function renderCollage(
  images: SelectedImage[],
  template: RongjingCollageTemplate,
  appearance: CollageAppearance,
  index: number,
  preview = false,
) {
  const groups = collageGroups(images, template);
  const group = groups[index]; if (!group?.length) throw new Error('没有可合成的图片');
  const scale = preview ? Math.min(1, 900 / template.outputWidth) : 1;
  const fitMode: CollageFitMode = appearance.fitMode ?? (template.cellAspectRatio > 0 ? 'cover' : 'contain');
  const opaqueMosaic = appearance.background === 'color';
  const content = await mosaic(group, template, scale, fitMode, opaqueMosaic);
  const width = Math.round(template.outputWidth * scale);
  const height = template.outputHeight ? Math.round(template.outputHeight * scale) : content.height;
  const value = canvas(width, height), ctx = value.getContext('2d')!;
  ctx.fillStyle = template.backgroundColor; ctx.fillRect(0, 0, width, height);
  if (appearance.background !== 'color') {
    const backdrop = appearance.background === 'image' && appearance.backgroundUrl
      ? await loadImage(appearance.backgroundUrl)
      : index === 0
        ? content
        : await mosaic(groups[0]!, template, scale, fitMode, true);
    const factor = Math.max(width / backdrop.width, height / backdrop.height) * 1.08;
    ctx.save(); ctx.filter = `blur(${appearance.blur * scale}px)`;
    ctx.drawImage(backdrop, (width - backdrop.width * factor) / 2, (height - backdrop.height * factor) / 2, backdrop.width * factor, backdrop.height * factor);
    ctx.restore();
  }
  const teacherCover = template.name === TEACHER_COVER_NAME;
  const inset = appearance.background === 'color' ? 0 : Math.round(width * (teacherCover ? teacherCoverStyle.insetRatio : 0.035));
  drawContain(ctx, content, inset, inset, width - inset * 2, height - inset * 2);

  const textMode: CollageTextMode = appearance.textMode ?? (teacherCover ? 'highlight' : 'plain');
  const angleDeg = Number.isFinite(appearance.textAngle) ? (appearance.textAngle as number) : (textMode === 'highlight' ? teacherCoverStyle.angle : 0);
  const angleRad = (angleDeg * Math.PI) / 180;
  const rawText = appearance.text.trim();

  if (textMode === 'highlight' && rawText) {
    await document.fonts.ready;
    const lines = rawText.split('\n').map(line => line.trim()).filter(Boolean).slice(0, 4);
    if (lines.length) {
      const sizeFactor = Math.max(0.4, Math.min(2.4, (appearance.textSize || 72) / 72));
      const textColor = appearance.textColor || '#080808';
      const stripFill = isLightHex(textColor) ? '#1C1C1E' : '#FFFF00';
      ctx.save();
      ctx.translate(width / 2, height * (1275 / 2560));
      ctx.rotate(angleRad);
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      const sizes = lines.map((text, i) => {
        let size = (i === 0 ? 108 : 92) * sizeFactor * scale;
        ctx.font = `900 ${size}px ${teacherCoverStyle.font}`;
        const allowedWidth = width * 0.88;
        const measured = ctx.measureText(text).width + 65 * scale;
        if (measured > allowedWidth) size *= allowedWidth / measured;
        return size;
      });
      const gapY = 18 * scale;
      const heights = sizes.map(s => s * 1.16);
      const totalH = heights.reduce((sum, h) => sum + h, 0) + gapY * Math.max(0, lines.length - 1);
      let cursorY = -totalH / 2;
      lines.forEach((text, i) => {
        const size = sizes[i]!;
        const boxH = heights[i]!;
        const centerY = cursorY + boxH / 2;
        ctx.font = `900 ${size}px ${teacherCoverStyle.font}`;
        const stripWidth = ctx.measureText(text).width + 65 * scale;
        ctx.fillStyle = stripFill;
        ctx.fillRect(-stripWidth / 2, centerY - boxH / 2, stripWidth, boxH);
        ctx.fillStyle = textColor;
        ctx.fillText(text, 0, centerY);
        cursorY += boxH + gapY;
      });
      ctx.restore();
    }
  } else if (textMode === 'plain' && rawText) {
    await document.fonts.ready;
    const size = Math.max(24, appearance.textSize || 72) * scale;
    ctx.font = `600 ${size}px "PingFang SC", "Microsoft YaHei", sans-serif`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    const lines: string[] = [];
    for (const paragraph of appearance.text.split('\n')) {
      let line = '';
      for (const character of paragraph) {
        if (line && ctx.measureText(line + character).width > width * 0.88) { lines.push(line); line = ''; }
        line += character;
      }
      lines.push(line);
    }
    const lineHeight = size * 1.4;
    const totalH = lines.length * lineHeight;
    const centerY = height - width * 0.06 - totalH / 2;
    ctx.save();
    ctx.translate(width / 2, centerY);
    ctx.rotate(angleRad);
    ctx.lineJoin = 'round';
    ctx.lineWidth = Math.max(2, size * 0.08);
    ctx.strokeStyle = 'rgba(0,0,0,.65)';
    ctx.fillStyle = appearance.textColor;
    lines.forEach((line, i) => {
      const y = -totalH / 2 + (i + 0.5) * lineHeight;
      ctx.strokeText(line, 0, y);
      ctx.fillText(line, 0, y);
    });
    ctx.restore();
  }
  return value;
}

export function CollagePreview({ images, template, appearance, index }: { images: SelectedImage[]; template: RongjingCollageTemplate; appearance: CollageAppearance; index: number }) {
  const ref = useRef<HTMLCanvasElement>(null), revision = useRef(0), [error, setError] = useState('');
  useEffect(() => {
    const token = ++revision.current; setError('');
    if (!images.length) return;
    const timer = setTimeout(() => { void renderCollage(images, template, appearance, index, true).then(result => {
      if (revision.current !== token || !ref.current) return;
      ref.current.width = result.width; ref.current.height = result.height; ref.current.getContext('2d')!.drawImage(result, 0, 0);
    }).catch(reason => { if (revision.current === token) setError(reason instanceof Error ? reason.message : '拼图预览失败'); }); }, 100);
    return () => { clearTimeout(timer); revision.current++; };
  }, [images, template, appearance.background, appearance.backgroundUrl, appearance.blur, appearance.fitMode, appearance.textMode, appearance.textAngle, appearance.text, appearance.textColor, appearance.textSize, index]);
  return <div className="rj-collage-viewport" aria-label="拼图布局预览">{images.length ? <canvas ref={ref} /> : <p>选择图片或 PPT 开始预览</p>}{error && <p role="alert">{error}</p>}</div>;
}
