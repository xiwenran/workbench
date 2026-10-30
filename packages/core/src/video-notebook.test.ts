import test from 'node:test';
import assert from 'node:assert/strict';
import { validateNotebookLayers, type VideoNotebookLayer } from './video-notebook.js';
import type { VideoAsset } from './video-types.js';
const note: VideoNotebookLayer = { id: 'note', kind: 'handwriting', start: 2, drawEnd: 4, end: 8, frame: { x: .55, y: .2, w: .4, h: .2 }, text: '先听再决定' };
const assets: VideoAsset[] = [{ id: 'screen', kind: 'image', path: 'assets/screen.png', sha256: 'a'.repeat(64), bytes: 20, createdAt: '' }];
test('手绘笔记保留批注与局部素材，丢弃执行性额外字段', () => {
  const input = [{ ...note, command: 'ignored' }, { ...note, id: 'screen', kind: 'image' as const, assetId: 'screen', crop: { x: .2, y: .1, w: .5, h: .5 } }];
  const result = validateNotebookLayers(input, assets, 10);
  assert.equal(result[0]!.text, '先听再决定');
  assert.equal('command' in result[0]!, false);
  assert.deepEqual(result[1]!.crop, input[1]!.crop);
});
test('手绘笔记拒绝外部素材、错误音轨类型、越界时序与字幕遮挡', () => {
  for (const change of [
    { kind: 'image', assetId: 'foreign' }, { kind: 'waveform', assetId: 'screen' },
    { start: -1 }, { drawEnd: 11 }, { end: 3 }, { frame: { x: .5, y: .7, w: .4, h: .2 } },
    { kind: 'stroke', points: [[0, 0], [2, 1]] }, { kind: 'image', assetId: 'screen', crop: { x: .8, y: 0, w: .4, h: 1 } },
  ]) assert.throws(() => validateNotebookLayers([{ ...note, ...change } as VideoNotebookLayer], assets, 10));
  assert.throws(() => validateNotebookLayers([note, note], assets, 10));
});
