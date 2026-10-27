import type { RongjingCollageTemplate } from './rongjing-workspace.js';

export function collageLayout(template: RongjingCollageTemplate, sourceAspect: number) {
  const { rows, cols, gap, padding, outputWidth: width } = template;
  const ratio = template.cellAspectRatio || sourceAspect || 1;
  const cellWidth = Math.max(1, (width - 2 * padding - gap * (cols - 1)) / cols);
  const cellHeight = Math.max(1, cellWidth / ratio);
  const heroHeight = Math.max(1, (width - 2 * padding) / ratio);
  const hero = template.layout === 'hero';
  const height = Math.ceil(2 * padding + rows * cellHeight + gap * (rows - 1) + (hero ? heroHeight + gap : 0));
  if (!Number.isFinite(height) || height > 30000 || width * height > 40_000_000) throw new Error('拼图过大，请调整行列或图片比例');
  const cells = [];
  if (hero) cells.push({ x: padding, y: padding, width: width - 2 * padding, height: heroHeight });
  for (let row = 0; row < rows; row++) for (let col = 0; col < cols; col++) cells.push({ x: padding + col * (cellWidth + gap), y: padding + row * (cellHeight + gap) + (hero ? heroHeight + gap : 0), width: cellWidth, height: cellHeight });
  return { width, height, cells };
}

export function collageGroups<T>(images: T[], template: RongjingCollageTemplate): T[][] {
  const count = template.rows * template.cols + (template.layout === 'hero' ? 1 : 0);
  if (!Number.isInteger(count) || count < 1) throw new Error('请选择有效的拼图行列');
  const minimum = Math.ceil(images.length / count), requested = template.outputCount;
  if (!Number.isInteger(requested) || requested < 0 || requested > 100) throw new Error('请选择有效的拆分张数');
  if (requested <= minimum) return Array.from({ length: minimum }, (_, i) => images.slice(i * count, (i + 1) * count));
  const total = Math.min(requested, images.length), groups: T[][] = [];
  let cursor = 0;
  for (let i = 0; i < total; i++) { const size = Math.ceil((images.length - cursor) / (total - i)); groups.push(images.slice(cursor, cursor + size)); cursor += size; }
  return groups;
}

export function fitInside(width: number, height: number, maxWidth: number, maxHeight: number) {
  const scale = Math.min(maxWidth / width, maxHeight / height);
  return { width: width * scale, height: height * scale };
}
