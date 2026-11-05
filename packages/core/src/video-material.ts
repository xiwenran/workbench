import type { VideoMaterialShot } from './video-types.js';

/** Normalize model/editor data before storing it or passing it to the renderer. */
export function materialShot(value: unknown): VideoMaterialShot {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('动效分镜格式无效。');
  const v = value as Record<string, any>;
  if (!['hero', 'wave', 'media', 'focus', 'compare', 'quote'].includes(v.layout)) throw new Error('动效构图类型无效。');
  const result: VideoMaterialShot = { layout: v.layout };
  if (v.body !== undefined) {
    if (typeof v.body !== 'string' || v.body.length > 500) throw new Error('动效说明文字过长或无效。');
    result.body = v.body;
  }
  if (v.theme !== undefined) {
    if (!['dark', 'light'].includes(v.theme)) throw new Error('动效配色无效。');
    result.theme = v.theme;
  }
  if (v.focus !== undefined) {
    const r = v.focus;
    if (!r || !['x', 'y', 'w', 'h'].every(k => Number.isFinite(r[k])) || r.x < 0 || r.y < 0 || r.w <= 0 || r.h <= 0 || r.x + r.w > 1 || r.y + r.h > 1) throw new Error('动效聚焦范围无效。');
    result.focus = { x: r.x, y: r.y, w: r.w, h: r.h };
  }
  if (result.layout === 'focus' && !result.focus) throw new Error('聚焦镜头需要指定局部范围。');
  if (v.compareAssetId !== undefined) {
    if (typeof v.compareAssetId !== 'string' || !v.compareAssetId.trim() || v.compareAssetId.length > 200) throw new Error('对照素材编号无效。');
    result.compareAssetId = v.compareAssetId;
  }
  if (v.transition !== undefined) {
    const t = v.transition;
    if (!t || !['cut', 'dissolve', 'wipe', 'zoom', 'iris'].includes(t.type) || !Number.isFinite(t.duration) || t.duration < 0 || t.duration > 2 || (t.type === 'cut' ? t.duration !== 0 : t.duration === 0)) throw new Error('动效转场类型或时间无效。');
    result.transition = { type: t.type, duration: t.duration };
  }
  return result;
}
