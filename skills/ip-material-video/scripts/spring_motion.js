/**
 * ip-material-video 独立物理弹簧与局部一镜到底（Carry）动效库（独立备用库）
 * 注意：本文件未挂载至 templates/keynote-stage.html 加载链；
 * 现役舞台唯一弹簧真源为 keynote_stage.js 内的 swiftSpring，动效编排唯一真源为 motion_choreography.js，禁止另建第三套弹簧。
 * 原创独立实现（MIT / 自有商用安全），原生支持 3:4（1080x1440）与 16:9（1920x1080）双画幅。
 *
 * 浏览器用法：<script src="spring_motion.js"></script> → window.IPMotion
 * Node 用法：const IPMotion = require('./spring_motion.js');
 */
(function (global) {
  'use strict';

  const CANVAS_PRESETS = {
    '3:4': {
      aspect: '3:4',
      width: 1080,
      height: 1440,
      safeX: 64,
      safeTop: 72,
      subtitleReserveBottom: 180,
      subtitleBottom: 84,
      axis: 'vertical',
    },
    '16:9': {
      aspect: '16:9',
      width: 1920,
      height: 1080,
      safeX: 80,
      safeTop: 64,
      subtitleReserveBottom: 180,
      subtitleBottom: 88,
      axis: 'horizontal',
    },
  };

  // 常用物理弹簧预设（刚度 stiffness / 阻尼 damping / 质量 mass）
  const SPRING_PRESETS = {
    snappy: { stiffness: 320, damping: 28, mass: 1.0 }, // 利落弹窗与卡片落位
    smooth: { stiffness: 180, damping: 26, mass: 1.0 }, // 镜头推拉与锚点承接变形
    bouncy: { stiffness: 260, damping: 18, mass: 1.0 }, // 轻度过冲强调（数字、徽章）
    settle: { stiffness: 140, damping: 24, mass: 1.0 }, // 沉稳大标题与收尾定格
  };

  function clamp(value, minVal, maxVal) {
    return Math.max(minVal, Math.min(maxVal, value));
  }

  function lerp(a, b, t) {
    return a + (b - a) * t;
  }

  /**
   * 获取指定画幅的安全区与布局基准（默认 3:4）
   */
  function canvasSpec(aspect) {
    const key = aspect === '16:9' ? '16:9' : '3:4';
    const base = CANVAS_PRESETS[key];
    return {
      ...base,
      safeRect: {
        x: base.safeX,
        y: base.safeTop,
        w: base.width - base.safeX * 2,
        h: base.height - base.safeTop - base.subtitleReserveBottom,
      },
    };
  }

  /**
   * 确定性二阶阻尼弹簧阶跃响应（0 → 1）
   * 任意时刻 dt 直接求解析解，保证 window.__seek(t) 随机跳转完全一致。
   */
  function spring(dt, options) {
    if (dt <= 0) return 0;
    const cfg =
      typeof options === 'string'
        ? SPRING_PRESETS[options] || SPRING_PRESETS.smooth
        : Object.assign({}, SPRING_PRESETS.smooth, options || {});

    const k = cfg.stiffness;
    const c = cfg.damping;
    const m = cfg.mass || 1.0;

    const w0 = Math.sqrt(k / m);
    const zeta = c / (2 * Math.sqrt(k * m));

    if (zeta < 1 - 1e-6) {
      const wd = w0 * Math.sqrt(1 - zeta * zeta);
      const decay = Math.exp(-zeta * w0 * dt);
      return 1 - decay * (Math.cos(wd * dt) + ((zeta * w0) / wd) * Math.sin(wd * dt));
    }
    if (Math.abs(zeta - 1) <= 1e-6) {
      return 1 - Math.exp(-w0 * dt) * (1 + w0 * dt);
    }
    const root = Math.sqrt(zeta * zeta - 1);
    const r1 = -w0 * (zeta - root);
    const r2 = -w0 * (zeta + root);
    const a = r2 / (r2 - r1);
    const b = -r1 / (r2 - r1);
    return 1 - (a * Math.exp(r1 * dt) + b * Math.exp(r2 * dt));
  }

  /**
   * 弹簧瞬时速度（用于按速度驱动轻微缩放或动态模糊强度）
   */
  function springVelocity(dt, options) {
    if (dt <= 0) return 0;
    const eps = 1e-4;
    return (spring(dt + eps, options) - spring(Math.max(0, dt - eps), options)) / (2 * eps);
  }

  /**
   * 局部一镜到底（Carry）锚点变形器
   * 原则：容器平滑变形，绝不压扁内部文字（旧内容先虚出 → 盒体弹簧变形 → 新内容依次落位）。
   *
   * @param {{x:number,y:number,w:number,h:number,radius?:number}} fromRect 上一镜锚点矩形
   * @param {{x:number,y:number,w:number,h:number,radius?:number}} toRect   下一镜目标容器矩形
   * @param {number} elapsed 变形开始后的秒数
   * @param {{preset?:string, duration?:number, maxBlurPx?:number}} [opts]
   */
  function morphAnchor(fromRect, toRect, elapsed, opts) {
    const cfg = Object.assign({ preset: 'smooth', duration: 0.55, maxBlurPx: 5.0 }, opts || {});
    const p = spring(elapsed, cfg.preset);
    const linearU = clamp(elapsed / Math.max(0.05, cfg.duration), 0, 1);

    const x = lerp(fromRect.x, toRect.x, p);
    const y = lerp(fromRect.y, toRect.y, p);
    const w = Math.max(1, lerp(fromRect.w, toRect.w, p));
    const h = Math.max(1, lerp(fromRect.h, toRect.h, p));
    const radius = Math.max(0, lerp(fromRect.radius || 16, toRect.radius || 20, clamp(p, 0, 1)));

    // 速度峰值处给容器极轻微散焦，起止两端保持 0px 锐利
    const blurWave = Math.sin(linearU * Math.PI);
    const containerBlurPx = Number((blurWave * cfg.maxBlurPx).toFixed(2));

    // 旧内容前 30% 快速淡出，新内容 45% 后优雅落入，避免文字被拉扁
    const oldContentOpacity = Number(clamp(1 - linearU / 0.30, 0, 1).toFixed(3));
    const newContentOpacity = Number(clamp((linearU - 0.42) / 0.38, 0, 1).toFixed(3));

    return {
      rect: { x, y, w, h, radius },
      containerBlurPx,
      oldContentOpacity,
      newContentOpacity,
      progress: p,
    };
  }

  const api = {
    CANVAS_PRESETS,
    SPRING_PRESETS,
    clamp,
    lerp,
    canvasSpec,
    spring,
    springVelocity,
    morphAnchor,
  };

  if (global) {
    global.IPMotion = api;
  }
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
})(typeof window !== 'undefined' ? window : globalThis);
