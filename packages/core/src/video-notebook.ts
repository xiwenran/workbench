import type { VideoAsset, VideoSourceRect } from './video-types.js';

/** Normalized, project-owned notebook layers. No executable drawing payloads. */
export type VideoNotebookLayer = {
  id: string; kind: 'handwriting' | 'image' | 'stroke' | 'waveform';
  start: number; drawEnd: number; end: number;
  frame: VideoSourceRect;
  text?: string; size?: number; color?: string;
  assetId?: string; crop?: VideoSourceRect; points?: number[][]; lineWidth?: number;
};
const bad = (message: string): never => { throw new Error(`手绘笔记：${message}`); };
function bounded(value: number, min: number, max: number) {
  if (!Number.isFinite(value) || value < min || value > max) bad('数值越界');
  return value;
}
export function notebookFrame(value: VideoSourceRect): VideoSourceRect {
  if (!value || typeof value !== 'object') return bad('缺少绘制区域');
  const { x, y, w, h } = value;
  bounded(x, 0, 1); bounded(y, 0, .82); bounded(w, .001, 1); bounded(h, .001, .82);
  if (x + w > 1 || y + h > .82) bad('绘制区域越界或进入字幕区');
  return { x, y, w, h };
}
export function validateNotebookLayers(value: VideoNotebookLayer[], assets: VideoAsset[], duration: number): VideoNotebookLayer[] {
  if (!Array.isArray(value) || value.length > 100) return bad('图层数量无效');
  const ids = new Set<string>();
  return value.map(layer => {
    if (!layer || typeof layer.id !== 'string' || !/^[a-zA-Z0-9_-]{1,80}$/.test(layer.id) || ids.has(layer.id)) return bad('图层编号无效或重复');
    ids.add(layer.id);
    if (!['handwriting', 'image', 'stroke', 'waveform'].includes(layer.kind)) return bad('图层类型无效');
    bounded(layer.start, 0, duration); bounded(layer.drawEnd, layer.start + .01, duration); bounded(layer.end, layer.drawEnd, duration);
    const clean: VideoNotebookLayer = { id: layer.id, kind: layer.kind, start: layer.start, drawEnd: layer.drawEnd, end: layer.end, frame: notebookFrame(layer.frame) };
    if (layer.color !== undefined) {
      if (typeof layer.color !== 'string' || !/^#[0-9a-f]{6}$/i.test(layer.color)) bad('颜色无效');
      clean.color = layer.color;
    }
    if (layer.kind === 'handwriting') {
      if (typeof layer.text !== 'string' || !layer.text.trim() || layer.text.length > 40 || /[\x00-\x1f]/.test(layer.text)) bad('批注需要单行短句');
      clean.text = layer.text; clean.size = bounded(layer.size ?? 38, 18, 80);
    } else if (layer.kind === 'image' || layer.kind === 'waveform') {
      const kind = layer.kind === 'image' ? 'image' : 'audio';
      if (!assets.some(a => a.id === layer.assetId && a.kind === kind)) bad('素材不属于本视频或类型不符');
      clean.assetId = layer.assetId;
      if (layer.kind === 'image' && layer.crop !== undefined) {
        const c = layer.crop;
        if (!c) return bad('裁区无效');
        bounded(c.x, 0, 1); bounded(c.y, 0, 1); bounded(c.w, .001, 1); bounded(c.h, .001, 1);
        if (c.x + c.w > 1 || c.y + c.h > 1) bad('裁区越界');
        clean.crop = { x: c.x, y: c.y, w: c.w, h: c.h };
      }
    } else {
      if (!Array.isArray(layer.points) || layer.points.length < 2 || layer.points.length > 200) bad('线条需要有效路径');
      clean.points = layer.points!.map(p => {
        if (!Array.isArray(p) || p.length !== 2) return bad('路径点无效');
        return [bounded(p[0]!, 0, 1), bounded(p[1]!, 0, 1)];
      });
      clean.lineWidth = bounded(layer.lineWidth ?? 3, 1, 12);
    }
    return clean;
  });
}
