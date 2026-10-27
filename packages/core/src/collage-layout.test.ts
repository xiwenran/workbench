import test from 'node:test';
import assert from 'node:assert/strict';
import { collageGroups, collageLayout, fitInside } from './collage-layout.js';

const template = { name: '', layout: 'grid' as const, rows: 3, cols: 1, gap: 4, padding: 0, backgroundColor: '#fff', cellAspectRatio: 0, outputWidth: 1920, outputHeight: 2560, outputCount: 1 };
test('切换长拼图规格后仍将完整画面限制在预览宽高内', () => {
  for (const layout of ['grid', 'hero'] as const) for (const rows of [1, 3, 4]) for (const cols of [1, 2, 6]) {
    const result = collageLayout({ ...template, layout, rows, cols }, 16 / 9);
    const fit = fitInside(result.width, result.height, 600, 400);
    assert.ok(fit.width <= 600.001 && fit.height <= 400.001);
    assert.equal(result.cells.length, rows * cols + (layout === 'hero' ? 1 : 0));
    assert.ok(result.cells.every(cell => cell.x + cell.width <= result.width + .001 && cell.y + cell.height <= result.height + .001));
  }
});
test('拼图分组保持顺序，最后一张不丢失、不重复', () => {
  const images = Array.from({ length: 15 }, (_, i) => i);
  const groups = collageGroups(images, template);
  assert.equal(groups.length, 5); assert.deepEqual(groups.flat(), images);
  assert.deepEqual(collageGroups([], template), []);
  const more = collageGroups(images, { ...template, rows: 3, cols: 4, outputCount: 5 });
  assert.equal(more.length, 5); assert.deepEqual(more.flat(), images); assert.ok(more.every(group => group.length === 3));
  assert.equal(collageGroups(images, { ...template, outputCount: 100 }).length, images.length);
});
