/** 工作台与命令行共用的手绘制作默认值；素材由当前视频登记。 */
export const XILI_HANDDRAW_PRESET = {
  id: 'xili-notes-v1', width: 1600, height: 900,
  layout: { paperColor: '#fdfdfc', paperGrain: false, captionSize: 34, captionBaseline: 844, labelBottom: 774 },
  title: { size: 52, x: 112, baseline: 116 }, label: { size: 26 },
  drawing: { speed: 3, playbackRate: 7 },
  speech: { macRate: 240, windowsRate: 1, sampleRate: 24000, initialLeadSeconds: .12, phraseGapSeconds: .04, tailGuardSeconds: .07, headGuardSeconds: .06 },
  hand: { nib: [136, 98] as readonly [number, number], wrist: [465, 520] as readonly [number, number], scale: .28, forearmToEdge: true },
} as const;
