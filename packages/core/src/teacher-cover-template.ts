import type { RongjingCollageTemplate } from './rongjing-workspace.js';

export const TEACHER_COVER_NAME = '教师课件双页封面';
export const teacherCoverTemplate: RongjingCollageTemplate = {
  name: TEACHER_COVER_NAME, layout: 'grid', rows: 2, cols: 1,
  gap: 4, padding: 48, backgroundColor: '#FFFFFF', cellAspectRatio: 0,
  outputWidth: 1920, outputHeight: 2560, outputCount: 0,
};
export const teacherCoverStyle = {
  insetRatio: .025, blur: 32, angle: -8,
  font: '"Songti SC", "Source Han Serif SC", "Noto Serif CJK SC", serif',
  defaultText: '语文《课文名》\n课件PPT＋教学设计＋逐字稿',
};

export function teacherCoverLines(text: string) {
  const lines = text.split('\n').map(line => line.trim()).filter(Boolean);
  if (lines.length > 2) throw new Error('教师封面文字最多两行：课名与配套说明');
  return lines;
}
