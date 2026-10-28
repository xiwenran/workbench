import { useEffect, useRef, useState } from 'react';
import type { RongjingCollageTemplate } from '@core/rongjing-workspace.js';
import { collageGroups, collageLayout, fitInside } from '@core/collage-layout.js';
import type { SelectedImage } from './ProjectImages.js';
import { TEACHER_COVER_NAME, teacherCoverStyle, teacherCoverLines } from '@core/teacher-cover-template.js';

export type CollageAppearance = { background: 'auto' | 'color' | 'image'; backgroundUrl?: string; blur: number; text: string; textColor: string; textSize: number };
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
async function mosaic(images: SelectedImage[], template: RongjingCollageTemplate, scale: number) {
  const first = await loadImage(images[0]!.previewUrl);
  const layout = collageLayout(template, first.naturalWidth / first.naturalHeight);
  const value = canvas(layout.width * scale, layout.height * scale), ctx = value.getContext('2d')!;
  ctx.scale(scale, scale); ctx.fillStyle = template.backgroundColor; ctx.fillRect(0, 0, layout.width, layout.height);
  for (let i = 0; i < images.length; i++) {
    const image = i === 0 ? first : await loadImage(images[i]!.previewUrl), cell = layout.cells[i]!;
    drawContain(ctx, image, cell.x, cell.y, cell.width, cell.height);
  }
  return value;
}
export async function renderCollage(images: SelectedImage[], template: RongjingCollageTemplate, appearance: CollageAppearance, index: number, preview = false) {
  const groups = collageGroups(images, template);
  const group = groups[index]; if (!group?.length) throw new Error('没有可合成的图片');
  const scale = preview ? Math.min(1, 900 / template.outputWidth) : 1;
  const content = await mosaic(group, template, scale);
  const width = Math.round(template.outputWidth * scale), height = template.outputHeight ? Math.round(template.outputHeight * scale) : content.height;
  const value = canvas(width, height), ctx = value.getContext('2d')!;
  ctx.fillStyle = template.backgroundColor; ctx.fillRect(0, 0, width, height);
  if (appearance.background !== 'color') {
    const backdrop = appearance.background === 'image' && appearance.backgroundUrl ? await loadImage(appearance.backgroundUrl) : index === 0 ? content : await mosaic(groups[0]!, template, scale);
    const factor = Math.max(width / backdrop.width, height / backdrop.height) * 1.08;
    ctx.save(); ctx.filter = `blur(${appearance.blur * scale}px)`;
    ctx.drawImage(backdrop, (width - backdrop.width * factor) / 2, (height - backdrop.height * factor) / 2, backdrop.width * factor, backdrop.height * factor); ctx.restore();
  }
  const teacherCover = template.name === TEACHER_COVER_NAME;
  const inset = appearance.background === 'color' ? 0 : Math.round(width * (teacherCover ? teacherCoverStyle.insetRatio : .045));
  drawContain(ctx, content, inset, inset, width - inset * 2, height - inset * 2);
  if (teacherCover && appearance.text.trim()) {
    await document.fonts.ready;
    ctx.save(); ctx.translate(width / 2, height * (1275 / 2560));
    ctx.rotate(teacherCoverStyle.angle * Math.PI / 180);
    ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    teacherCoverLines(appearance.text).forEach((text, i) => {
      let size = (i === 0 ? 108 : 92) * scale;
      ctx.font = `900 ${size}px ${teacherCoverStyle.font}`;
      const allowedWidth = width * .88;
      if (ctx.measureText(text).width + 65 * scale > allowedWidth) {
        size *= allowedWidth / (ctx.measureText(text).width + 65 * scale);
        ctx.font = `900 ${size}px ${teacherCoverStyle.font}`;
      }
      const stripWidth = ctx.measureText(text).width + 65 * scale;
      const y = (i === 0 ? -92 : 64) * scale;
      ctx.fillStyle = '#FFFF00'; ctx.fillRect(-stripWidth / 2, y - size * .58, stripWidth, size * 1.16);
      ctx.fillStyle = '#080808'; ctx.fillText(text, 0, y);
    });
    ctx.restore();
  } else if (appearance.text.trim()) {
    await document.fonts.ready;
    const size = appearance.textSize * scale;
    ctx.font = `600 ${size}px "PingFang SC", "Microsoft YaHei", sans-serif`; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    const lines: string[] = [];
    for (const paragraph of appearance.text.split('\n')) {
      let line = '';
      for (const character of paragraph) { if (line && ctx.measureText(line + character).width > width * .88) { lines.push(line); line = ''; } line += character; }
      lines.push(line);
    }
    const lineHeight = size * 1.4, top = height - width * .06 - lines.length * lineHeight;
    ctx.lineJoin = 'round'; ctx.lineWidth = Math.max(2, size * .08); ctx.strokeStyle = 'rgba(0,0,0,.65)'; ctx.fillStyle = appearance.textColor;
    lines.forEach((line, i) => { ctx.strokeText(line, width / 2, top + (i + .5) * lineHeight); ctx.fillText(line, width / 2, top + (i + .5) * lineHeight); });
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
  }, [images, template, appearance.background, appearance.backgroundUrl, appearance.blur, appearance.text, appearance.textColor, appearance.textSize, index]);
  return <div className="rj-collage-viewport" aria-label="拼图布局预览">{images.length ? <canvas ref={ref} /> : <p>选择图片或 PPT 开始预览</p>}{error && <p role="alert">{error}</p>}</div>;
}
