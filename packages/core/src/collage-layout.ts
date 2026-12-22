import type { RongjingCollageTemplate } from './rongjing-workspace.js';

export type CollageFitMode = 'contain' | 'cover';

export function collageLayout(
  template: RongjingCollageTemplate,
  sourceAspect: number,
  options?: { fitMode?: CollageFitMode },
) {
  const { rows, cols, gap, padding, outputWidth: width, outputHeight } = template;
  const hero = template.layout === 'hero';
  const fitMode = options?.fitMode ?? (template.cellAspectRatio > 0 ? 'cover' : 'contain');
  const useTargetCanvas = fitMode === 'cover' && outputHeight > 0 && template.cellAspectRatio === 0;

  if (useTargetCanvas) {
    const innerWidth = width - 2 * padding;
    const cellWidth = Math.max(1, (innerWidth - gap * (cols - 1)) / cols);
    const cells: { x: number; y: number; width: number; height: number }[] = [];
    if (hero) {
      const availableHeight = outputHeight - 2 * padding - gap * rows;
      if (availableHeight < rows + 1) throw new Error('输出高度不足，请减小间距、边距或行数');
      const heroHeight = Math.min(availableHeight - rows, Math.max(1, Math.round(availableHeight * 0.58)));
      const cellHeight = Math.max(1, (availableHeight - heroHeight) / rows);
      cells.push({ x: padding, y: padding, width: Math.max(1, innerWidth), height: heroHeight });
      const thumbY = padding + heroHeight + gap;
      for (let row = 0; row < rows; row++) {
        for (let col = 0; col < cols; col++) {
          cells.push({
            x: padding + col * (cellWidth + gap),
            y: thumbY + row * (cellHeight + gap),
            width: cellWidth,
            height: cellHeight,
          });
        }
      }
    } else {
      const innerHeight = outputHeight - 2 * padding - gap * (rows - 1);
      if (innerHeight < rows) throw new Error('输出高度不足，请减小间距、边距或行数');
      const cellHeight = Math.max(1, innerHeight / rows);
      for (let row = 0; row < rows; row++) {
        for (let col = 0; col < cols; col++) {
          cells.push({
            x: padding + col * (cellWidth + gap),
            y: padding + row * (cellHeight + gap),
            width: cellWidth,
            height: cellHeight,
          });
        }
      }
    }
    return { width, height: outputHeight, cells };
  }

  const ratio = template.cellAspectRatio || sourceAspect || 1;
  const cellWidth = Math.max(1, (width - 2 * padding - gap * (cols - 1)) / cols);
  const cellHeight = Math.max(1, cellWidth / ratio);
  const heroRatio = sourceAspect > 0 ? sourceAspect : ratio;
  const heroHeight = Math.max(1, (width - 2 * padding) / (template.cellAspectRatio > 0 && fitMode === 'cover' ? ratio : heroRatio));
  const height = Math.ceil(2 * padding + rows * cellHeight + gap * (rows - 1) + (hero ? heroHeight + gap : 0));
  if (!Number.isFinite(height) || height > 30000 || width * height > 40_000_000) throw new Error('拼图过大，请调整行列或图片比例');
  const cells = [];
  if (hero) cells.push({ x: padding, y: padding, width: width - 2 * padding, height: heroHeight });
  for (let row = 0; row < rows; row++) for (let col = 0; col < cols; col++) cells.push({ x: padding + col * (cellWidth + gap), y: padding + row * (cellHeight + gap) + (hero ? heroHeight + gap : 0), width: cellWidth, height: cellHeight });
  return { width, height, cells };
}

export function autoFitCollageGrid(
  imageCount: number,
  outputCount: number,
  layout: RongjingCollageTemplate['layout'],
  sourceAspect = 16 / 9,
  targetAspect = 3 / 4,
): { rows: number; cols: number } {
  const safeImages = Math.max(1, imageCount);
  const perOutput = Math.ceil(safeImages / Math.max(1, outputCount));
  const isHero = layout === 'hero';
  const safeSource = sourceAspect > 0 ? sourceAspect : 16 / 9;
  const safeTarget = targetAspect > 0 ? targetAspect : 3 / 4;
  // 单张拼图内超过最大格子容量（24 / 25）时，以单张合理清晰排布（不超过 6-9 格）贴合目标画幅
  const maxCapacity = isHero ? 25 : 24;
  const targetSlots = perOutput > maxCapacity ? Math.min(perOutput, isHero ? 7 : 6) : perOutput;

  let best = { score: Infinity, rows: 2, cols: 1 };
  for (let rows = 1; rows <= 4; rows++) {
    for (let cols = 1; cols <= 6; cols++) {
      const capacity = rows * cols + (isHero ? 1 : 0);
      if (capacity < targetSlots) continue;
      const waste = capacity - targetSlots;
      // 估算拼图整体宽高比（宽 = 1，高 = rows / (cols * sourceAspect) + hero 1/sourceAspect）
      const gridHeight = rows / (cols * safeSource) + (isHero ? 1 / safeSource : 0);
      const gridAspect = 1 / Math.max(0.05, gridHeight);
      const aspectDiff = Math.abs(Math.log(gridAspect / safeTarget));
      const extremePenalty = (!isHero && ((rows === 1 && cols >= 3) || (cols === 1 && rows >= 4))) ? 0.5 : 0;
      const score = aspectDiff * 2.2 + waste * 0.25 + extremePenalty;
      if (score < best.score) best = { score, rows, cols };
    }
  }
  return { rows: best.rows, cols: best.cols };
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
