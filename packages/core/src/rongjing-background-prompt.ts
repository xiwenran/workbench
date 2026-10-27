import type { RongjingAIInput } from './rongjing-workspace.js';

export function rongjingBackgroundPrompt(input: RongjingAIInput) {
  return [
    `生成一张用于课件透视合成的实拍背景照片，画面比例 ${input.aspectRatio}。`,
    `场景：${input.target}。设备或主体：${input.device}。环境：${input.scene}。`,
    `装饰：${input.decor}。光线：${input.light}。拍摄角度：${input.angle}。`,
    input.greenscreen ? '主体屏幕或纸张区域使用平整、纯净的绿色，完整露出四个角，方便之后替换课件图片。' : '主体显示区域保持干净，完整露出四个角，适合之后嵌入课件图片。',
    '真实自然的材质与空间光影，主体显示区域清晰。',
    input.extra.trim()
  ].filter(Boolean).join('\n');
}
