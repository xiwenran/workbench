import type { RongjingAIInput } from './rongjing-workspace.js';

export function rongjingBackgroundPrompt(input: RongjingAIInput) {
  const isPaper = input.target === '文档纸张' || input.device.includes('纸');
  return [
    `生成一张用于课件透视合成的实拍背景照片，画面比例 ${input.aspectRatio}。`,
    `场景：${input.target}。设备或主体：${input.device}。环境：${input.scene}。`,
    `装饰：${input.decor}。光线：${input.light}。拍摄角度：${input.angle}。`,
    isPaper
      ? '单张平放空白纯白 A4 打印纸，纸面占画幅 85%–92%，完整露出四个角与四条边，四周保留窄边真实桌面。\n手机原相机室内略暗自然光随手拍质感，低饱和真实光影，无手指、无活页线圈、无绿幕、无文字网格、无刻意摆笔与杂物，不使用不自然的木板纹。'
      : [
          '手机原相机室内弱光直拍颗粒质感，拒绝商业棚拍打光；近景实拍构图，横向屏幕宽度占整图 85%–95%，位置居中偏上，四边黑色屏幕外框完整闭合留出墙面边距（笔记本自然露出下半截真实键盘，小摆件仅放在屏幕外框之外、后方虚化或转轴下沿，不遮挡内屏四角），确保手机竖屏阅读正文清晰。',
          input.greenscreen
            ? '主体屏幕或纸张区域使用平整、纯净的绿色，完整露出四个角，方便之后替换课件图片。'
            : '主体屏幕处于开机点亮状态，显示平整纯净的浅灰白空白发光画面（无文字、无图标、无状态栏、无绿幕），完整露出四个角且与黑色外框分界清晰，适合之后自动识角与嵌入课件图片。',
        ].join('\n'),
    '真实自然的材质与空间光影，主体显示区域清晰。',
    input.extra.trim(),
  ].filter(Boolean).join('\n');
}
