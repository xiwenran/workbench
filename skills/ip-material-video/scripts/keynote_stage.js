/**
 * ip-material-video 自研高定动效舞台引擎（keynote_stage.js）
 * 100% 独立原创商用安全，原生支持 3:4（1080x1440）与 16:9（1920x1080），有/无旁白双模式通用。
 *
 * 核心能力：
 *   1. 双层瞬时交接：切拍过渡窗口内同时激活上一拍（底层）与下一拍（顶层）实现真实无缝叠合，过渡结束立刻 display:none 防字糊；
 *   2. 6 种肉眼完全不同的物理自然切页：ribbon-slide / iris-open / mask-wipe / morph-carry / camera-pan / zoom-through；
 *   3. 12 种无框高定拍型（原 8 种 + crop-callout / left-anchor / spotlight-list / before-after）+ custom 自由扩展槽位；
 *   4. 同舞台 PNGTuber 轻量挂件（avatar_rig.js）与运行态安全区/小人零碰撞自检。
 */
(function (global) {
  'use strict';

  const ASPECT_SPECS = {
    '3:4': {
      aspect: '3:4',
      width: 1080,
      height: 1440,
      safeX: 64,
      safeTop: 72,
      subtitleReserveBottom: 180,
      subtitleBottom: 84,
      subtitleFontSize: 35,
    },
    '16:9': {
      aspect: '16:9',
      width: 1920,
      height: 1080,
      safeX: 80,
      safeTop: 64,
      subtitleReserveBottom: 180,
      subtitleBottom: 88,
      subtitleFontSize: 42,
    },
  };

  const THEMES = {
    light: {
      name: 'light',
      ground: '#F5F6F8',
      surface: '#FFFFFF',
      surfaceSoft: '#EBEEF3',
      surfaceTint: '#EEF2FF',
      shadow: '0 32px 80px rgba(15, 23, 42, 0.08), 0 4px 16px rgba(15, 23, 42, 0.04)',
      ink: '#0B0D12',
      inkSub: '#525B6B',
      inkMute: '#7B8596',
      subBg: 'rgba(15, 17, 23, 0.86)',
      subText: '#FFFFFF',
    },
    dark: {
      name: 'dark',
      ground: '#07080B',
      surface: '#14171F',
      surfaceSoft: 'rgba(255, 255, 255, 0.08)',
      surfaceTint: 'rgba(255, 255, 255, 0.06)',
      shadow: '0 40px 100px rgba(0, 0, 0, 0.65)',
      ink: '#F8FAFC',
      inkSub: '#A1AAB8',
      inkMute: '#6E7889',
      subBg: 'rgba(24, 27, 36, 0.86)',
      subText: '#F8FAFC',
    },
  };

  const ACCENTS = {
    appleBlue: { hex: '#0071E3', soft: 'rgba(0, 113, 227, 0.14)', glow: 'rgba(0, 113, 227, 0.28)' },
    ink: { hex: '#111318', soft: 'rgba(17, 19, 24, 0.09)', glow: 'rgba(17, 19, 24, 0.18)' },
    silver: { hex: '#E2E8F0', soft: 'rgba(226, 232, 240, 0.14)', glow: 'rgba(226, 232, 240, 0.24)' },
    emerald: { hex: '#10B981', soft: 'rgba(16, 185, 129, 0.14)', glow: 'rgba(16, 185, 129, 0.24)' },
  };

  const VALID_TRANSITIONS = [
    'cut',
    'dissolve',
    'ribbon-slide',
    'iris-open',
    'mask-wipe',
    'morph-carry',
    'camera-pan',
    'zoom-through',
  ];

  function resolveTransitionType(beat) {
    return String((beat && (beat.transition || beat.carry)) || 'ribbon-slide');
  }

  function resolveTransitionDur(beat) {
    if (beat && beat.transitionDur != null && Number.isFinite(Number(beat.transitionDur))) {
      return Math.max(0, Number(beat.transitionDur));
    }
    const tr = resolveTransitionType(beat);
    if (tr === 'none' || tr === 'cut') return 0;
    if (tr === 'dissolve') return 0.20;
    return 0.50;
  }

  const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
  const lerp = (a, b, t) => a + (b - a) * t;
  const invLerp = (a, b, v) => (Math.abs(b - a) < 1e-9 ? (v >= b ? 1 : 0) : clamp((v - a) / (b - a), 0, 1));

  const EASE = {
    linear: t => clamp(t, 0, 1),
    sineInOut: t => 0.5 - 0.5 * Math.cos(Math.PI * clamp(t, 0, 1)),
    smootherstep: t => {
      const u = clamp(t, 0, 1);
      return u * u * u * (10 + u * (-15 + 6 * u));
    },
    expoOut: t => {
      const u = clamp(t, 0, 1);
      return u >= 1 ? 1 : 1 - Math.pow(2, -10 * u);
    },
    expoInOut: t => {
      const u = clamp(t, 0, 1);
      if (u <= 0) return 0;
      if (u >= 1) return 1;
      return u < 0.5 ? 0.5 * Math.pow(2, 20 * u - 10) : 1 - 0.5 * Math.pow(2, -20 * u + 10);
    },
    cubicOut: t => 1 - Math.pow(1 - clamp(t, 0, 1), 3),
  };

  // SwiftUI 原生阻尼弹簧解析解（duration + bounce）
  function swiftSpring(dt, duration, bounce) {
    if (dt <= 0) return 0;
    const d = Math.max(0.12, duration || 0.48);
    const b = clamp(bounce == null ? 0.12 : bounce, -0.5, 0.6);
    const w0 = (2 * Math.PI) / d;
    const zeta = Math.max(0.25, 1 - b);
    if (zeta < 1 - 1e-6) {
      const wd = w0 * Math.sqrt(1 - zeta * zeta);
      const decay = Math.exp(-zeta * w0 * dt);
      return 1 - decay * (Math.cos(wd * dt) + ((zeta * w0) / wd) * Math.sin(wd * dt));
    }
    if (Math.abs(zeta - 1) <= 1e-6) {
      return 1 - Math.exp(-w0 * dt) * (1 + w0 * dt);
    }
    const r = Math.sqrt(zeta * zeta - 1);
    const r1 = -w0 * (zeta - r);
    const r2 = -w0 * (zeta + r);
    return 1 - ((r2 / (r2 - r1)) * Math.exp(r1 * dt) + (-r1 / (r2 - r1)) * Math.exp(r2 * dt));
  }

  function spring(dt, preset) {
    if (preset === 'snappy') return swiftSpring(dt, 0.38, 0.14);
    if (preset === 'bouncy') return swiftSpring(dt, 0.44, 0.26);
    if (preset === 'settle') return swiftSpring(dt, 0.56, 0.04);
    return swiftSpring(dt, 0.48, 0.08);
  }

  function impactShake(dt, ampPx, freqHz, decayRate) {
    if (dt <= 0 || dt > 0.55) return { dx: 0, dy: 0 };
    const amp = (ampPx == null ? 5.0 : ampPx) * Math.exp(-(decayRate || 12) * dt);
    const w = 2 * Math.PI * (freqHz || 15);
    return { dx: amp * 0.4 * Math.sin(w * dt + 0.5), dy: amp * Math.sin(w * dt) };
  }

  function defocusWave(progress, maxBlurPx) {
    const u = clamp(progress, 0, 1);
    if (u <= 0.03 || u >= 0.97) return 0;
    return Number((Math.sin(u * Math.PI) * (maxBlurPx == null ? 5.5 : maxBlurPx)).toFixed(2));
  }

  function pressFill(elapsed, duration) {
    const u = clamp(elapsed / Math.max(0.08, duration || 0.36), 0, 1);
    const fill = EASE.expoOut(u);
    const pressScale = u < 0.25 ? lerp(1.0, 0.92, u / 0.25) : lerp(0.92, 1.0, EASE.expoOut((u - 0.25) / 0.75));
    return { fill, pressScale, progress: u };
  }

  function tickNumber(target, elapsed, opts) {
    const cfg = Object.assign({ startRatio: 0.86, duration: 0.56, decimals: 0 }, opts || {});
    const startVal = cfg.from != null ? cfg.from : target * cfg.startRatio;
    const u = clamp(elapsed / Math.max(0.08, cfg.duration), 0, 1);
    const val = lerp(startVal, target, EASE.expoOut(u));
    return cfg.decimals > 0 ? Number(val.toFixed(cfg.decimals)) : Math.round(val);
  }

  // 智能滚数文本格式化：识别带前缀/后缀/千分位/小数的首位数值（如 "$275"、"3.19"、"1,280 万"）并平滑滚动
  function animateNumericText(rawText, u) {
    const s = String(rawText == null ? '' : rawText);
    const m = s.match(/^([^\d\-+]*)([-+]?\d[\d,]*(?:\.\d+)?)(.*)$/);
    if (!m) return s;
    const [, prefix, numStr, suffix] = m;
    const hasComma = numStr.includes(',');
    const decPart = numStr.includes('.') ? numStr.split('.')[1] : '';
    const decimals = decPart.length;
    const target = parseFloat(numStr.replace(/,/g, ''));
    if (!Number.isFinite(target) || Math.abs(target) < 1e-6) return s;
    const easeU = EASE.expoOut(clamp(u, 0, 1));
    const cur = lerp(target * 0.42, target, easeU);
    let formatted = decimals > 0 ? cur.toFixed(decimals) : String(Math.round(cur));
    if (hasComma) {
      const parts = formatted.split('.');
      parts[0] = parts[0].replace(/\B(?=(\d{3})+(?!\d))/g, ',');
      formatted = parts.join('.');
    }
    return `${prefix}${formatted}${suffix}`;
  }

  // 计算双层瞬时交接的物理变换（完全独立实现，支持 cut / dissolve 电影无感切换与 6 种物理切页）
  function computeTransitionPair(type, elapsed, duration, spec, opts) {
    if (type === 'none' || type === 'cut' || (duration != null && Number(duration) <= 0)) {
      return {
        prev: { tx: 0, ty: 0, scale: 1, opacity: 0, blur: 0, clip: 'none', z: 1 },
        curr: { tx: 0, ty: 0, scale: 1, opacity: 1, blur: 0, clip: 'none', z: 2, lagY: 0, lagX: 0 },
        progress: 1,
      };
    }
    const dur = Math.max(0.12, duration || (type === 'dissolve' ? 0.20 : 0.48));
    const u = clamp(elapsed / dur, 0, 1);
    const sp = swiftSpring(elapsed, dur * 1.05, 0.10);
    const eIO = EASE.expoInOut(u);
    const eOut = EASE.expoOut(u);
    const W = spec.width;
    const H = spec.height;

    const prev = { tx: 0, ty: 0, scale: 1, opacity: 1, blur: 0, clip: 'none', z: 1 };
    const curr = { tx: 0, ty: 0, scale: 1, opacity: 1, blur: 0, clip: 'none', z: 2, lagY: 0, lagX: 0 };

    if (type === 'dissolve') {
      const sU = EASE.sineInOut(u);
      prev.opacity = clamp(1 - sU, 0, 1);
      curr.opacity = clamp(sU, 0, 1);
    } else if (type === 'ribbon-slide') {
      // 弹性横轨滑切：旧页被真实推出左侧略退深，新页带原生阻尼弹力滑入，内部副文微滞后
      const dir = (opts && opts.direction === 'left') ? -1 : 1;
      prev.tx = -dir * W * 0.86 * eIO;
      prev.scale = lerp(1.0, 0.93, eIO);
      prev.opacity = clamp(1 - u * 0.65, 0.35, 1);
      curr.tx = dir * W * (1 - sp);
      curr.lagX = dir * 48 * (1 - swiftSpring(Math.max(0, elapsed - 0.055), dur, 0.14));
    } else if (type === 'iris-open') {
      // 中心光圈揭幕：旧页稳留底层，新页从圆心用锐利圆形遮罩迅速掀开（零模糊，纯白↔纯黑极震撼）
      const ox = (opts && opts.originX != null) ? opts.originX : 50;
      const oy = (opts && opts.originY != null) ? opts.originY : 48;
      const rPct = lerp(0, 145, eIO);
      prev.scale = lerp(1.0, 1.04, eIO);
      curr.clip = `circle(${rPct.toFixed(2)}% at ${ox}% ${oy}%)`;
      curr.scale = lerp(1.06, 1.0, eOut);
    } else if (type === 'mask-wipe') {
      // 锐利硬边推幕 + 文字出线：零模糊硬边从右或底扫过，直接擦出新画面
      const dir = (opts && opts.direction) || 'bottom';
      if (dir === 'right') {
        const leftPct = lerp(100, 0, eIO);
        prev.tx = -80 * eIO;
        curr.clip = `inset(0 0 0 ${leftPct.toFixed(2)}%)`;
        curr.lagX = 42 * (1 - eOut);
      } else {
        const topPct = lerp(100, 0, eIO);
        prev.ty = -70 * eIO;
        curr.clip = `inset(${topPct.toFixed(2)}% 0 0 0)`;
        curr.lagY = 56 * (1 - swiftSpring(Math.max(0, elapsed - 0.04), dur, 0.10));
      }
    } else if (type === 'morph-carry') {
      // 实体容器原地弹簧变形接力：旧内容前段快收，新主体原地弹簧舒展落位（无重度糊脸）
      // 可选上推让位参数：opts.pushUp (boolean) 或 opts.yieldY (px)，默认 0 完全保持原效果
      const yieldPx = (opts && opts.yieldY != null)
        ? Number(opts.yieldY)
        : (opts && opts.pushUp ? Math.round(H * 0.12) : 0);
      const prevScale = (opts && opts.prevScale != null) ? Number(opts.prevScale) : 0.88;
      const currFromScale = (opts && opts.currFromScale != null) ? Number(opts.currFromScale) : 0.76;
      const exitU = EASE.cubicOut(clamp(u / 0.55, 0, 1));
      prev.scale = lerp(1.0, prevScale, exitU);
      prev.ty = yieldPx ? -yieldPx * exitU : 0;
      prev.opacity = clamp(1 - u / 0.42, 0, 1);
      curr.scale = lerp(currFromScale, 1.0, sp);
      curr.ty = yieldPx ? yieldPx * 0.55 * (1 - sp) : 0;
      curr.opacity = clamp((u - 0.18) / 0.34, 0, 1);
      curr.lagY = 26 * (1 - swiftSpring(Math.max(0, elapsed - 0.05), dur, 0.12));
    } else if (type === 'camera-pan') {
      // 同画布连续移镜漫游：上下/左右无缝紧贴滑过，零切页感
      const axis = (opts && opts.axis) || 'y';
      if (axis === 'x') {
        prev.tx = -W * eIO;
        curr.tx = W * (1 - eIO);
      } else {
        prev.ty = -H * eIO;
        curr.ty = H * (1 - eIO);
      }
    } else if (type === 'zoom-through') {
      // 高潮大跨度穿镜（全片限用 1 次）：旧拍猛推至 2.35x 穿入，新拍 0.56x 弹性冲出
      prev.scale = lerp(1.0, 2.35, eIO);
      prev.opacity = clamp(1 - u / 0.58, 0, 1);
      prev.blur = defocusWave(u, 6.0);
      curr.scale = lerp(0.56, 1.0, EASE.expoOut(clamp((u - 0.12) / 0.88, 0, 1)));
      curr.opacity = clamp((u - 0.10) / 0.32, 0, 1);
      curr.blur = defocusWave(u, 5.0);
    } else {
      // 干脆硬切兜底
      prev.opacity = 0;
    }

    return { prev, curr, progress: u };
  }

  const KIND_REGISTRY = new Map();

  function registerKind(pool, name, handler) {
    if (!name || !handler || typeof handler.build !== 'function') {
      throw new Error('registerKind 需要有效的 name 与 handler.build');
    }
    const poolCode = String(pool || 'C').toUpperCase();
    KIND_REGISTRY.set(name, {
      pool: poolCode,
      name,
      build: handler.build,
      update: typeof handler.update === 'function' ? handler.update : null,
      inspectSelector: handler.inspectSelector || '.ks-pool-root',
      exemptEmptyCheck: Boolean(handler.exemptEmptyCheck),
      fullBleed: Boolean(handler.fullBleed),
    });
  }

  function listRegisteredKinds() {
    const out = { A: [], B: [], C: [], D: [], E: [] };
    KIND_REGISTRY.forEach(entry => {
      if (!out[entry.pool]) out[entry.pool] = [];
      out[entry.pool].push(entry.name);
    });
    return out;
  }

  function resolveSkinObject(beatTheme, planSkin, gradientPreset) {
    const skinApi = global.IPVideoSkins;
    if (skinApi && typeof skinApi.resolveSkinForBeat === 'function') {
      const s = skinApi.resolveSkinForBeat(beatTheme, planSkin, gradientPreset);
      return Object.assign({}, s, { name: s.mode || 'light' });
    }
    if (beatTheme === 'dark' || beatTheme === 'light') return THEMES[beatTheme];
    return planSkin === 'cyber-bento' ? THEMES.dark : THEMES.light;
  }

  function resolveAccent(name, skinObj) {
    if (!name || name === 'skin') {
      if (skinObj && skinObj.solidAccent) {
        return {
          hex: skinObj.solidAccent,
          soft: skinObj.accentSoft || 'rgba(22, 93, 255, 0.14)',
          glow: skinObj.accentGlow || 'rgba(22, 93, 255, 0.26)',
          gradient: skinObj.videoGradient || null,
        };
      }
      return ACCENTS.appleBlue;
    }
    if (ACCENTS[name]) {
      return Object.assign({}, ACCENTS[name], {
        gradient: (skinObj && skinObj.videoGradient) || null,
      });
    }
    return {
      hex: name,
      soft: (skinObj && skinObj.accentSoft) || 'rgba(0, 113, 227, 0.14)',
      glow: (skinObj && skinObj.accentGlow) || 'rgba(0, 113, 227, 0.28)',
      gradient: (skinObj && skinObj.videoGradient) || null,
    };
  }

  function resolveTheme(beatTheme, planSkin, gradientPreset) {
    return resolveSkinObject(beatTheme, planSkin, gradientPreset);
  }

  function escapeHtml(str) {
    return String(str == null ? '' : str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  // 非线性物理硬加速错峰（越刷越快收束，拒绝匀速节拍器）
  function accelStagger(index, base, decay) {
    const idx = Math.max(0, Number(index) || 0);
    const b = base == null ? 0.16 : Number(base);
    const d = decay == null ? 0.80 : Number(decay);
    let sum = 0;
    for (let k = 0; k < idx; k++) {
      sum += b * Math.pow(d, k);
    }
    return Number(sum.toFixed(4));
  }

  function pickOnSolidInk(bgHex) {
    const m = /^#?([0-9a-f]{6})$/i.exec(String(bgHex || '').trim());
    if (!m) return '#FFFFFF';
    const n = parseInt(m[1], 16);
    const srgb = [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255].map(
      c => (c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4))
    );
    const lum = 0.2126 * srgb[0] + 0.7152 * srgb[1] + 0.0722 * srgb[2];
    const crWhite = (1.0 + 0.05) / (lum + 0.05);
    const crDark = (lum + 0.05) / (0.004 + 0.05);
    return crWhite >= crDark ? '#FFFFFF' : '#0B0D11';
  }

  // 在视频开头/正片中按皮肤 highlightStyle（solid-color / solid-tape / gradient / neon-glow）渲染重点词
  function renderGradientText(text, highlight, skinObj, accentObj) {
    const raw = String(text == null ? '' : text);
    const grad = (skinObj && skinObj.videoGradient) || (accentObj && accentObj.gradient);
    const solid = (accentObj && accentObj.hex) || (skinObj && skinObj.solidAccent) || '#165DFF';
    const glow = (accentObj && accentObj.glow) || (skinObj && skinObj.accentGlow) || 'rgba(22, 93, 255, 0.30)';
    const soft = (accentObj && accentObj.soft) || (skinObj && skinObj.accentSoft) || 'rgba(22, 93, 255, 0.14)';
    const hStyle = (skinObj && skinObj.highlightStyle) || 'solid-color';
    const isDark = Boolean(skinObj && (skinObj.mode === 'dark' || skinObj.name === 'dark'));
    const spanHtml = w => {
      if (hStyle === 'solid-color') {
        return `<span class="ks-solid-accent" style="display:inline-block; color:${solid};">${escapeHtml(w)}</span>`;
      }
      if (hStyle === 'solid-tape') {
        const tapeShadow = isDark ? 'rgba(0, 0, 0, 0.78)' : (skinObj && skinObj.ink) || '#141413';
        const tapeInk = pickOnSolidInk(solid);
        return `<span class="ks-solid-tape" style="display:inline-block; background:${solid}; color:${tapeInk}; padding:0.03em 0.22em; margin:0 0.06em; border-radius:4px; box-shadow:5px 5px 0px ${tapeShadow}; line-height:1.12; -webkit-text-fill-color:${tapeInk};">${escapeHtml(w)}</span>`;
      }
      if (hStyle === 'neon-glow') {
        return grad
          ? `<span class="ks-grad-text ks-neon-glow" style="display:inline-block; background:${grad}; background-size:185% 100%; background-position:0% 50%; -webkit-background-clip:text; background-clip:text; -webkit-text-fill-color:transparent; filter:drop-shadow(0 0 16px ${glow});">${escapeHtml(w)}</span>`
          : `<span class="ks-neon-glow" style="display:inline-block; color:${solid}; filter:drop-shadow(0 0 16px ${glow});">${escapeHtml(w)}</span>`;
      }
      return grad
        ? `<span class="ks-grad-text" style="display:inline-block; background:${grad}; background-size:185% 100%; background-position:0% 50%; -webkit-background-clip:text; background-clip:text; -webkit-text-fill-color:transparent; filter:drop-shadow(0 2px 8px ${soft});">${escapeHtml(w)}</span>`
        : `<span style="color:${solid};">${escapeHtml(w)}</span>`;
    };
    if (!highlight) return escapeHtml(raw);
    const keys = Array.isArray(highlight) ? highlight.filter(Boolean) : [String(highlight)];
    if (!keys.length) return escapeHtml(raw);
    let html = escapeHtml(raw);
    keys.forEach(k => {
      const ek = escapeHtml(k);
      if (ek && html.includes(ek)) {
        html = html.split(ek).join(spanHtml(k));
      }
    });
    return html;
  }

  function renderTitleLines(titleOrLines, highlight, skinObj, accentObj) {
    const mc = global && global.IPMotionChoreography;
    if (mc && typeof mc.renderChoreographedTitle === 'function') {
      return mc.renderChoreographedTitle(titleOrLines, highlight, skinObj, accentObj, renderGradientText);
    }
    const lines = Array.isArray(titleOrLines)
      ? titleOrLines.filter(Boolean)
      : String(titleOrLines || '').split('\n').filter(Boolean);
    return lines.map(line => `<div class="ks-title-line">${renderGradientText(line, highlight, skinObj, accentObj)}</div>`).join('');
  }

  // 笔直内嵌短圆角色条（彻底替代大圆角弯弧 border-left）
  function renderBarPill(color, heightPx) {
    const h = heightPx || 24;
    return `<span class="ks-bar-pill" style="background:${color}; height:${h}px;"></span>`;
  }

  function getSkinTitleFont(skinObj) {
    if (skinObj && skinObj.titleFont === 'EditorialSerif') {
      return "'Songti SC', 'STSong', 'Noto Serif CJK SC', 'PingFang SC', serif";
    }
    if (skinObj && skinObj.titleFont === 'DouyinSans') {
      return "'DouyinSans', 'PingFang SC', -apple-system, BlinkMacSystemFont, sans-serif";
    }
    return "'PingFang SC', -apple-system, BlinkMacSystemFont, 'Helvetica Neue', sans-serif";
  }

  // 可选纸艺柔影（cardElevation: "paper"），未启用时严格维持皮肤原 shadow / border 不变
  function resolveCardElevation(beat, plan) {
    if (beat && beat.cardElevation) return String(beat.cardElevation);
    if (plan && plan.cardElevation) return String(plan.cardElevation);
    return 'default';
  }

  function getCardStyle(skinObj, beat, plan, extra) {
    const elev = resolveCardElevation(beat, plan);
    const isDark = skinObj && skinObj.mode === 'dark';
    if (elev === 'paper') {
      const paperShadow = isDark
        ? '0 2px 6px rgba(0, 0, 0, 0.34), 0 18px 42px rgba(0, 0, 0, 0.46), inset 0 1px 0 rgba(255, 255, 255, 0.09)'
        : '0 2px 5px rgba(15, 23, 42, 0.045), 0 14px 32px rgba(15, 23, 42, 0.085), 0 1px 0 rgba(255, 255, 255, 0.85) inset';
      const paperBorder = isDark
        ? '1px solid rgba(255, 255, 255, 0.12)'
        : '1px solid rgba(15, 23, 42, 0.075)';
      return `background:${skinObj.surface}; box-shadow:${paperShadow}; border:${paperBorder}; ${extra || ''}`;
    }
    const border = skinObj && skinObj.cardBorder && skinObj.cardBorder !== 'none' ? `border:${skinObj.cardBorder};` : '';
    return `background:${skinObj.surface}; box-shadow:${skinObj.shadow}; ${border} ${extra || ''}`;
  }

  function applySkinRadiusScale(beatEl, skinObj, beat) {
    const scale = skinObj && typeof skinObj.radiusScale === 'number' ? Number(skinObj.radiusScale) : 1.0;
    if (!beatEl || !(scale > 0 && scale < 0.99)) return;
    const prevDisplay = beatEl.style.display;
    beatEl.style.display = 'flex';
    const hasPhoneFrame = !beat || beat.phoneFrame !== false;
    beatEl.querySelectorAll('*').forEach(node => {
      if (!node || !node.style) return;
      if (node.closest && node.closest('[data-role="pf-phone"], [data-role="ps-phone"]')) return;
      if (hasPhoneFrame && node.closest && node.closest('[data-role="ss-media"]')) return;
      const inlineR = String(node.style.borderRadius || '').trim();
      if (inlineR.includes('%')) return;
      const cs = typeof getComputedStyle === 'function' ? getComputedStyle(node) : null;
      const rawR = inlineR || (cs ? String(cs.borderTopLeftRadius || '').trim() : '');
      if (!rawR || rawR.includes('%')) return;
      const px = parseFloat(rawR);
      if (!Number.isFinite(px) || px < 14 || px > 80) return;
      node.style.borderRadius = `${Math.max(4, Math.round(px * scale))}px`;
    });
    beatEl.style.display = prevDisplay;
  }

  function applySkinCssVars(el, skinObj, accentObj) {
    if (!el || !skinObj) return;
    el.style.setProperty('--sk-ground', skinObj.ground || '#F6F8FC');
    el.style.setProperty('--sk-surface', skinObj.surface || '#FFFFFF');
    el.style.setProperty('--sk-surface-soft', skinObj.surfaceSoft || '#EDF1F8');
    el.style.setProperty('--sk-surface-tint', skinObj.surfaceTint || 'rgba(22, 93, 255, 0.08)');
    el.style.setProperty('--sk-ink', skinObj.ink || '#141824');
    el.style.setProperty('--sk-ink-sub', skinObj.inkSub || '#526075');
    el.style.setProperty('--sk-ink-mute', skinObj.inkMute || '#7C8AA0');
    el.style.setProperty('--sk-accent', (accentObj && accentObj.hex) || skinObj.solidAccent || '#165DFF');
    el.style.setProperty('--sk-accent-soft', (accentObj && accentObj.soft) || skinObj.accentSoft || 'rgba(22, 93, 255, 0.14)');
    el.style.setProperty('--sk-accent-glow', (accentObj && accentObj.glow) || skinObj.accentGlow || 'rgba(22, 93, 255, 0.26)');
    el.style.setProperty('--sk-grad', skinObj.videoGradient || (accentObj && accentObj.hex) || '#165DFF');
    el.style.setProperty('--sk-shadow', skinObj.shadow || '0 24px 60px rgba(15, 23, 42, 0.065)');
    el.style.setProperty('--sk-prop-dark', skinObj.propDarkSurface || '#161C29');
    el.style.setProperty('--sk-title-font', getSkinTitleFont(skinObj));
  }

  function mountStage(rootEl, plan) {
    const spec = ASPECT_SPECS[plan.aspect === '16:9' ? '16:9' : '3:4'];
    const planSkin = plan.skin || 'warm-cream';
    const planGradient = plan.gradientPreset || null;
    const defaultTheme = resolveTheme(null, planSkin, planGradient);
    const beats = Array.isArray(plan.beats) ? plan.beats : [];
    const subtitles = Array.isArray(plan.subtitles) ? plan.subtitles : [];
    const duration = Number(plan.duration || (beats.length ? beats[beats.length - 1].end : 15));
    const isPortrait = spec.aspect === '3:4';
    const hasSubtitles = subtitles.some(s => s && s.text && !s.hide_sub);
    const padBottom = hasSubtitles ? spec.subtitleReserveBottom : spec.safeTop;

    if (!document.getElementById('ip-keynote-stage-style')) {
      const style = document.createElement('style');
      style.id = 'ip-keynote-stage-style';
      style.textContent = `
        @font-face {
          font-family: "DouyinSans";
          src: url("../assets/fonts/DouyinSansBold.ttf") format("truetype");
          font-weight: 700;
          font-style: normal;
        }
        * { box-sizing: border-box; margin: 0; padding: 0; }
        body { overflow: hidden; background: ${defaultTheme.ground}; font-family: "PingFang SC", -apple-system, BlinkMacSystemFont, "Helvetica Neue", sans-serif; -webkit-font-smoothing: antialiased; }
        .ks-viewport { position: relative; overflow: hidden; }
        .ks-beat { position: absolute; inset: 0; display: none; flex-direction: column; justify-content: center; align-items: center; padding: ${spec.safeTop}px ${spec.safeX}px ${padBottom}px; overflow: hidden; will-change: transform, clip-path; }
        .ks-inner { width: 100%; display: flex; flex-direction: column; align-items: center; justify-content: center; position: relative; z-index: 4; }
        .ks-title-line { line-height: 1.24; }
        .ks-grad-text { display: inline-block; background-clip: text; -webkit-background-clip: text; -webkit-text-fill-color: transparent; }
        ${(global && global.IPMotionChoreography && global.IPMotionChoreography.CSS_RULES) || ''}
        .ks-bar-pill { display: inline-block; width: 6px; border-radius: 999px; flex-shrink: 0; }
        .ks-pool-root { width: 100%; position: relative; }
        .ks-bento-card { border-radius: 34px; position: relative; overflow: hidden; }
        .ks-anno-layer { position: absolute; inset: 0; pointer-events: none; z-index: 24; overflow: hidden; }
        .ks-mascot-bubble {
          position: absolute; pointer-events: none; z-index: 52;
          padding: 9px 20px; border-radius: 999px;
          font-family: "DouyinSans", "PingFang SC", sans-serif;
          font-size: ${isPortrait ? 22 : 24}px; font-weight: 700; white-space: nowrap;
          box-shadow: 0 10px 24px rgba(0, 0, 0, 0.16);
          display: none; transform-origin: right bottom;
        }
        .ks-hero-line { font-size: ${isPortrait ? 80 : 82}px; font-weight: 700; line-height: 1.2; letter-spacing: -0.025em; text-align: center; max-width: ${isPortrait ? 944 : 1480}px; }
        .ks-subline { font-size: ${isPortrait ? 30 : 32}px; font-weight: 500; line-height: 1.48; text-align: center; margin-top: 26px; max-width: ${isPortrait ? 840 : 1260}px; }
        .ks-inline-row { display: inline-flex; align-items: center; justify-content: center; flex-wrap: wrap; gap: 20px; margin: 18px 0; }
        .ks-toggle { position: relative; display: inline-flex; align-items: center; width: 132px; height: 70px; border-radius: 999px; padding: 7px; vertical-align: middle; }
        .ks-toggle-knob { width: 56px; height: 56px; border-radius: 999px; background: #FFFFFF; box-shadow: 0 6px 18px rgba(0, 0, 0, 0.22); }
        /* 无实线外框面板（3:4 竖屏纵向舒展，杜绝上下大白边） */
        .ks-panel { width: ${isPortrait ? 920 : 1140}px; ${isPortrait ? 'min-height: 660px; display: flex; flex-direction: column; justify-content: space-between;' : ''} border-radius: 34px; padding: ${isPortrait ? '56px 48px' : '42px 54px'}; position: relative; overflow: hidden; }
        .ks-ui-title { font-size: ${isPortrait ? 48 : 48}px; font-weight: 700; letter-spacing: -0.02em; margin-bottom: 18px; }
        .ks-ui-desc { font-size: ${isPortrait ? 28 : 26}px; line-height: 1.52; margin-bottom: 36px; }
        .ks-action-bar { display: flex; align-items: center; justify-content: space-between; gap: 20px; padding: 22px 26px; border-radius: 22px; }
        .ks-cmd { font-family: "SF Mono", Menlo, monospace; font-size: 25px; }
        .ks-btn { position: relative; overflow: hidden; display: inline-flex; align-items: center; justify-content: center; min-width: 210px; height: 72px; padding: 0 32px; border-radius: 18px; font-size: 26px; font-weight: 600; }
        .ks-btn-fill { position: absolute; left: 50%; top: 50%; width: 320px; height: 320px; border-radius: 999px; transform: translate(-50%, -50%) scale(0); pointer-events: none; }
        .ks-btn-label { position: relative; z-index: 2; }
        .ks-result-strip { margin-top: 28px; padding: 24px 28px; border-radius: 18px; display: flex; align-items: center; justify-content: space-between; font-size: 26px; font-weight: 600; }
        .ks-cursor { position: absolute; width: 36px; height: 36px; pointer-events: none; z-index: 20; }
        /* 大数字置顶，说明放正下方，零实线边框（3:4 纵向舒展至 75%+ 有效高度） */
        .ks-metrics { display: grid; grid-template-columns: ${isPortrait ? '1fr' : '1fr 1fr'}; gap: ${isPortrait ? 34 : 28}px; width: ${isPortrait ? 920 : 1260}px; }
        .ks-metric-card { border-radius: 34px; padding: ${isPortrait ? '54px 48px' : '42px 46px'}; ${isPortrait ? 'min-height: 326px; display: flex; flex-direction: column; justify-content: center;' : ''} position: relative; overflow: hidden; }
        .ks-metric-v { font-family: "SF Mono", Menlo, monospace; font-size: ${isPortrait ? 128 : 116}px; font-weight: 800; line-height: 1.02; letter-spacing: -0.04em; }
        .ks-metric-k { font-size: ${isPortrait ? 34 : 30}px; font-weight: 600; margin-top: 20px; }
        .ks-metric-note { font-size: ${isPortrait ? 26 : 24}px; margin-top: 12px; }
        .ks-metric-bar { margin-top: 30px; height: 10px; border-radius: 999px; overflow: hidden; }
        .ks-metric-bar-fill { height: 100%; border-radius: 999px; }
        /* 单图高清推镜 */
        .ks-media-stage { width: ${isPortrait ? 920 : 1280}px; display: flex; flex-direction: column; align-items: center; gap: ${isPortrait ? 38 : 34}px; }
        .ks-media-frame { width: 100%; height: ${isPortrait ? 780 : 580}px; border-radius: 34px; overflow: hidden; position: relative; }
        .ks-media-img { width: 100%; height: 100%; object-fit: cover; display: block; transform-origin: 50% 45%; }
        .ks-media-img.contain { object-fit: contain; padding: 24px; }
        .ks-media-caption { text-align: center; max-width: ${isPortrait ? 880 : 1120}px; }
        .ks-media-headline { font-size: ${isPortrait ? 56 : 58}px; font-weight: 700; letter-spacing: -0.02em; line-height: 1.22; }
        .ks-media-sub { font-size: ${isPortrait ? 28 : 26}px; font-weight: 500; margin-top: 16px; line-height: 1.48; }
        /* 多图错位扇形立体展示（3:4 舒展填满上中区） */
        .ks-fan-wrap { position: relative; width: ${isPortrait ? 940 : 1440}px; height: ${isPortrait ? 770 : 560}px; display: flex; align-items: center; justify-content: center; }
        .ks-fan-card { position: absolute; border-radius: 32px; overflow: hidden; background: #FFFFFF; }
        .ks-fan-card img { width: 100%; height: 100%; object-fit: cover; display: block; }
        /* 无框高反差双栏/上下对比（3:4 纵向舒展，不挤在中间） */
        .ks-compare { width: ${isPortrait ? 920 : 1420}px; display: grid; grid-template-columns: ${isPortrait ? '1fr' : '1fr 1fr'}; gap: ${isPortrait ? 36 : 26}px; }
        .ks-compare-col { border-radius: 34px; padding: ${isPortrait ? '56px 48px' : '52px 48px'}; ${isPortrait ? 'min-height: 318px; display: flex; flex-direction: column; justify-content: center;' : ''} position: relative; overflow: hidden; }
        .ks-shimmer { position: absolute; inset: 0; pointer-events: none; background: linear-gradient(112deg, transparent 26%, rgba(255,255,255,0.42) 48%, transparent 70%); transform: translateX(-130%); }
        .ks-shimmer-dark { position: absolute; inset: 0; pointer-events: none; background: linear-gradient(112deg, transparent 28%, rgba(255,255,255,0.12) 48%, transparent 68%); transform: translateX(-130%); }
        .ks-compare-head { font-size: ${isPortrait ? 52 : 52}px; font-weight: 800; letter-spacing: -0.02em; line-height: 1.18; }
        .ks-compare-body { font-size: ${isPortrait ? 30 : 26}px; line-height: 1.56; margin-top: 22px; }
        .ks-compare-tag { display: inline-block; margin-top: 24px; padding: 10px 22px; border-radius: 999px; font-size: 22px; font-weight: 600; }
        .ks-footer-bar { width: ${isPortrait ? 920 : 1240}px; margin-top: 32px; padding: 26px 34px; border-radius: 24px; text-align: center; font-size: 30px; font-weight: 700; }
        /* 满幅高清实景大图 */
        .ks-fullbleed-bg { position: absolute; inset: -40px; overflow: hidden; }
        .ks-fullbleed-img { width: 100%; height: 100%; object-fit: cover; display: block; }
        .ks-fullbleed-scrim { position: absolute; inset: 0; background: linear-gradient(180deg, rgba(5,6,9,0.28) 0%, rgba(5,6,9,0.62) 52%, rgba(5,6,9,0.88) 100%); }
        .ks-fullbleed-content { position: relative; z-index: 5; text-align: center; max-width: ${isPortrait ? 880 : 1320}px; }
        .ks-tag-line { display: flex; flex-wrap: wrap; justify-content: center; align-items: center; gap: 18px; margin-top: 34px; }
        .ks-tag-chip { padding: 12px 26px; border-radius: 999px; font-size: 24px; font-weight: 600; }
        /* 三步接力（3:4 竖屏拉高舒展） */
        .ks-steps { width: ${isPortrait ? 920 : 1240}px; display: flex; flex-direction: column; gap: ${isPortrait ? 30 : 22}px; }
        .ks-step { display: flex; align-items: center; gap: 28px; padding: ${isPortrait ? '40px 38px' : '30px 34px'}; ${isPortrait ? 'min-height: 196px;' : ''} border-radius: 28px; }
        .ks-step-num { width: 64px; height: 64px; border-radius: 18px; display: flex; align-items: center; justify-content: center; font-family: "SF Mono", Menlo, monospace; font-size: 28px; font-weight: 700; flex-shrink: 0; }
        .ks-step-title { font-size: ${isPortrait ? 36 : 32}px; font-weight: 700; margin-bottom: 10px; }
        .ks-step-desc { font-size: ${isPortrait ? 26 : 24}px; line-height: 1.45; }
        /* 短字幕（classic 默认；可选 soft 轻灰半透明模式） */
        .ks-sub-wrap { position: absolute; left: 0; right: 0; bottom: ${spec.subtitleBottom}px; display: none; justify-content: center; pointer-events: none; z-index: 50; }
        .ks-sub-pill { max-width: ${spec.width - spec.safeX * 2}px; padding: 14px 36px; border-radius: 999px; font-size: ${spec.subtitleFontSize}px; font-weight: 600; line-height: 1.25; white-space: nowrap; box-shadow: 0 12px 32px rgba(0, 0, 0, 0.24); }
        .ks-sub-pill.ks-sub-soft { padding: 12px 32px; font-weight: 500; backdrop-filter: blur(12px); -webkit-backdrop-filter: blur(12px); }
        /* 可选纸艺柔影开关（仅显式 cardElevation: "paper" 时生效，绝不改动默认样式） */
        .ks-beat.ks-elev-paper .ks-panel,
        .ks-beat.ks-elev-paper .ks-metric-card,
        .ks-beat.ks-elev-paper .ks-compare-col,
        .ks-beat.ks-elev-paper .ks-step,
        .ks-beat.ks-elev-paper .ks-left-point,
        .ks-beat.ks-elev-paper .ks-spot-row,
        .ks-beat.ks-elev-paper .ks-ba-card,
        .ks-beat.ks-elev-paper .ks-bento-card {
          box-shadow: 0 2px 5px rgba(15, 23, 42, 0.045), 0 14px 32px rgba(15, 23, 42, 0.085), inset 0 1px 0 rgba(255, 255, 255, 0.85) !important;
          border: 1px solid rgba(15, 23, 42, 0.075) !important;
        }
        .ks-beat.ks-elev-paper.ks-mode-dark .ks-panel,
        .ks-beat.ks-elev-paper.ks-mode-dark .ks-metric-card,
        .ks-beat.ks-elev-paper.ks-mode-dark .ks-compare-col,
        .ks-beat.ks-elev-paper.ks-mode-dark .ks-step,
        .ks-beat.ks-elev-paper.ks-mode-dark .ks-left-point,
        .ks-beat.ks-elev-paper.ks-mode-dark .ks-spot-row,
        .ks-beat.ks-elev-paper.ks-mode-dark .ks-ba-card,
        .ks-beat.ks-elev-paper.ks-mode-dark .ks-bento-card {
          box-shadow: 0 2px 6px rgba(0, 0, 0, 0.34), 0 18px 42px rgba(0, 0, 0, 0.46), inset 0 1px 0 rgba(255, 255, 255, 0.09) !important;
          border: 1px solid rgba(255, 255, 255, 0.12) !important;
        }
        /* 3:4 竖屏带小人拍自动底部让位，确保主内容（含五池新积木）与右下角小人零碰撞 */
        .ks-beat.has-avatar-portrait { padding-top: ${Math.max(52, spec.safeTop - 16)}px; padding-bottom: ${Math.max(padBottom, 344)}px; }
        .ks-beat.ks-full-stage, .ks-beat.ks-full-stage.has-avatar-portrait { padding: 0 !important; }
        .ks-beat.has-avatar-portrait .ks-pool-root { max-height: ${spec.height - Math.max(52, spec.safeTop - 16) - Math.max(padBottom, 344)}px; }
        .ks-beat.has-avatar-portrait .sn-rc-wrap { gap: 18px !important; }
        .ks-beat.has-avatar-portrait .sn-rc-body { padding: 22px 30px !important; gap: 16px !important; }
        .ks-beat.has-avatar-portrait .sn-rc-stage { padding-top: 28px !important; padding-bottom: 6px !important; }
        .ks-beat.has-avatar-portrait .ks-media-frame { height: 610px; }
        .ks-beat.has-avatar-portrait .ks-crop-frame { height: 600px; }
        .ks-beat.has-avatar-portrait .ks-panel { min-height: 600px; padding: 48px 44px; }
        .ks-beat.has-avatar-portrait .ks-metric-card { min-height: 266px; padding: 38px 40px; }
        .ks-beat.has-avatar-portrait .ks-compare-col { min-height: 256px; padding: 38px 40px; }
        .ks-beat.has-avatar-portrait .ks-step { min-height: 158px; padding: 28px 32px; }
        /* 新拍型 1：crop-callout（横图聚焦裁剪撑满 + 局部高光框，根治 3:4 邮票病） */
        .ks-crop-stage { width: ${isPortrait ? 944 : 1380}px; display: flex; flex-direction: column; align-items: stretch; gap: ${isPortrait ? 30 : 26}px; }
        .ks-crop-frame { width: 100%; height: ${isPortrait ? 740 : 540}px; border-radius: 32px; overflow: hidden; position: relative; }
        .ks-crop-canvas { position: absolute; left: 0; top: 0; transform-origin: 0 0; will-change: transform; }
        .ks-crop-img { width: 100%; height: 100%; display: block; }
        .ks-crop-focus { position: absolute; border-radius: 18px; pointer-events: none; box-shadow: 0 0 0 9999px rgba(7, 8, 11, 0.42); opacity: 0; }
        .ks-crop-badge { position: absolute; bottom: 100%; left: 0; padding: 7px 16px; border-radius: 999px; font-size: 21px; font-weight: 700; color: #FFFFFF; white-space: nowrap; box-shadow: 0 6px 18px rgba(0, 0, 0, 0.22); }
        .ks-crop-caption { text-align: left; padding: 0 8px; }
        .ks-crop-title { font-size: ${isPortrait ? 52 : 54}px; font-weight: 700; letter-spacing: -0.02em; line-height: 1.2; }
        .ks-crop-sub { font-size: ${isPortrait ? 27 : 25}px; font-weight: 500; margin-top: 12px; line-height: 1.46; }
        /* 新拍型 2：left-anchor（左对齐非对称杂志版式，打破全篇居中堆叠） */
        .ks-left-stage { width: ${isPortrait ? 920 : 1360}px; display: flex; flex-direction: column; align-items: flex-start; text-align: left; }
        .ks-left-anchor-row { display: flex; align-items: baseline; gap: 24px; margin-bottom: 18px; }
        .ks-left-big { font-family: "SF Mono", Menlo, monospace; font-size: ${isPortrait ? 124 : 118}px; font-weight: 800; line-height: 0.98; letter-spacing: -0.04em; }
        .ks-left-kicker { font-size: ${isPortrait ? 30 : 28}px; font-weight: 600; }
        .ks-left-title { font-size: ${isPortrait ? 58 : 64}px; font-weight: 800; line-height: 1.18; letter-spacing: -0.025em; max-width: 100%; }
        .ks-left-lead { font-size: ${isPortrait ? 28 : 26}px; line-height: 1.5; margin-top: 18px; max-width: 96%; }
        .ks-left-points { width: 100%; margin-top: ${isPortrait ? 34 : 28}px; display: flex; flex-direction: column; gap: 18px; }
        .ks-left-point { display: flex; align-items: flex-start; gap: 20px; padding: ${isPortrait ? '26px 30px' : '22px 28px'}; border-radius: 24px; }
        .ks-left-bar { width: 8px; align-self: stretch; border-radius: 999px; flex-shrink: 0; }
        .ks-left-pt-label { font-size: ${isPortrait ? 32 : 28}px; font-weight: 700; margin-bottom: 6px; }
        .ks-left-pt-text { font-size: ${isPortrait ? 25 : 23}px; line-height: 1.46; }
        /* 新拍型 3：spotlight-list（同屏 3-5 条逐项点亮聚焦，讲哪条亮哪条） */
        .ks-spot-stage { width: ${isPortrait ? 920 : 1360}px; display: flex; flex-direction: column; align-items: stretch; gap: ${isPortrait ? 30 : 18}px; }
        .ks-spot-head { text-align: left; font-size: ${isPortrait ? 52 : 56}px; font-weight: 800; letter-spacing: -0.02em; margin-bottom: 12px; }
        .ks-spot-row { display: flex; align-items: center; justify-content: space-between; gap: 22px; padding: ${isPortrait ? '36px 32px' : '22px 28px'}; border-radius: 24px; will-change: transform, opacity; }
        .ks-spot-left { display: flex; align-items: center; gap: 20px; min-width: 0; flex: 1; }
        .ks-spot-idx { font-family: "SF Mono", Menlo, monospace; font-size: 26px; font-weight: 800; width: 52px; height: 52px; border-radius: 16px; display: flex; align-items: center; justify-content: center; flex-shrink: 0; }
        .ks-spot-text { min-width: 0; }
        .ks-spot-title { font-size: ${isPortrait ? 32 : 28}px; font-weight: 700; line-height: 1.25; }
        .ks-spot-desc { font-size: ${isPortrait ? 24 : 22}px; line-height: 1.4; margin-top: 6px; }
        .ks-spot-chip { font-family: "SF Mono", Menlo, monospace; font-size: 22px; font-weight: 700; padding: 10px 18px; border-radius: 14px; white-space: nowrap; flex-shrink: 0; }
        /* 新拍型 4：before-after（真实旧做法 × -> 新做法 √ 紧凑实景对照） */
        .ks-ba-stage { width: ${isPortrait ? 920 : 1380}px; display: flex; flex-direction: column; align-items: stretch; gap: ${isPortrait ? 22 : 20}px; }
        .ks-ba-head { text-align: left; font-size: ${isPortrait ? 52 : 56}px; font-weight: 800; letter-spacing: -0.02em; margin-bottom: 6px; }
        .ks-ba-grid { display: grid; grid-template-columns: ${isPortrait ? '1fr' : '1fr 64px 1fr'}; gap: ${isPortrait ? 18 : 16}px; align-items: stretch; }
        .ks-ba-card { border-radius: 30px; padding: ${isPortrait ? '36px 38px' : '38px 36px'}; position: relative; overflow: hidden; display: flex; flex-direction: column; justify-content: space-between; gap: 18px; }
        .ks-ba-label { font-size: 24px; font-weight: 700; letter-spacing: 0.01em; }
        .ks-ba-quote { font-size: ${isPortrait ? 32 : 28}px; font-weight: 600; line-height: 1.45; }
        .ks-ba-result { font-size: ${isPortrait ? 26 : 24}px; font-weight: 700; padding-top: 16px; }
        .ks-ba-arrow { display: flex; align-items: center; justify-content: center; font-size: 40px; font-weight: 800; height: ${isPortrait ? '42px' : 'auto'}; }
      `;
      document.head.appendChild(style);
    }

    rootEl.innerHTML = '';
    rootEl.className = 'ks-viewport';
    rootEl.style.width = spec.width + 'px';
    rootEl.style.height = spec.height + 'px';
    rootEl.style.background = defaultTheme.ground;

    const beatNodes = beats.map((beat, idx) => {
      const el = document.createElement('section');
      el.className = 'ks-beat';
      el.dataset.beatId = beat.id || ('beat-' + (idx + 1));
      const th = resolveTheme(beat.theme, beat.skin || planSkin, beat.gradientPreset || planGradient);
      const rawAccentName = beat.accent || 'skin';
      const ac = resolveAccent(rawAccentName, th);
      el.style.backgroundColor = beat.ground || th.ground;
      if (!beat.ground) {
        const bgLayers = [];
        const bgSizes = [];
        if (th.ambientGlow && th.ambientGlow !== 'none') {
          bgLayers.push(th.ambientGlow);
          bgSizes.push('100% 100%');
        }
        if (th.groundPattern && th.groundPattern !== 'none') {
          bgLayers.push(th.groundPattern);
          bgSizes.push(th.groundPatternSize || '22px 22px');
        }
        if (bgLayers.length) {
          el.style.backgroundImage = bgLayers.join(', ');
          el.style.backgroundSize = bgSizes.join(', ');
        }
      }
      el.style.color = th.ink;
      if (th.mode === 'dark') el.classList.add('ks-mode-dark');
      if (resolveCardElevation(beat, plan) === 'paper') el.classList.add('ks-elev-paper');
      applySkinCssVars(el, th, ac);

      const inner = document.createElement('div');
      inner.className = 'ks-inner';
      inner.dataset.role = 'inner';
      const plugin = KIND_REGISTRY.get(beat.kind);
      const createCameraFn = (global.IPContinuousStage && global.IPContinuousStage.createCamera) || null;
      const pluginCtx = {
        beat, idx, el, inner, spec, isPortrait, padBottom,
        theme: th, skin: th, accent: ac, plan,
        helpers: {
          escapeHtml, renderGradientText, renderTitleLines, renderBarPill, getSkinTitleFont,
          resolveCardElevation, getCardStyle, animateNumericText, accelStagger, createCamera: createCameraFn,
          clamp, lerp, invLerp, EASE, spring, swiftSpring, tickNumber, pressFill, impactShake,
        },
      };

      if (plugin) {
        plugin.build(pluginCtx);
      } else if (beat.kind === 'inline-switch') {
        inner.innerHTML = `
          <div class="ks-hero-line" style="color:${th.ink};">${escapeHtml(beat.prefix || '')}</div>
          <div class="ks-hero-line ks-inline-row" style="color:${th.ink};">
            <span data-role="before-word">${escapeHtml(beat.beforeWord || '旧方式')}</span>
            <span class="ks-toggle" data-role="toggle" style="background:${th.surfaceSoft};"><span class="ks-toggle-knob" data-role="knob"></span></span>
            <span data-role="after-word" style="color:${ac.hex};">${escapeHtml(beat.afterWord || '新方式')}</span>
          </div>
          ${beat.subline ? `<div class="ks-subline" data-role="lag" style="color:${th.inkSub};">${escapeHtml(beat.subline)}</div>` : ''}
        `;
      } else if (beat.kind === 'media-zoom') {
        const fitCls = beat.imageFit === 'contain' ? 'ks-media-img contain' : 'ks-media-img';
        const frameBg = beat.imageBg || th.surface;
        const baseCard = getCardStyle(th, beat, plan, '');
        const frameStyle = beat.frameWidth
          ? `${baseCard} width:${beat.frameWidth}px; height:${beat.frameHeight || (isPortrait ? 720 : 580)}px; background:${frameBg};`
          : `${baseCard} background:${frameBg};`;
        inner.innerHTML = `
          <div class="ks-media-stage">
            <div class="ks-media-frame" style="${frameStyle}">
              <img class="${fitCls}" data-role="media-img" src="${escapeHtml(beat.image || '')}" alt="" />
            </div>
            <div class="ks-media-caption" data-role="lag">
              <div class="ks-media-headline" style="color:${th.ink};">${renderGradientText(beat.title || '', beat.highlight, th, ac)}</div>
              ${beat.subline ? `<div class="ks-media-sub" style="color:${th.inkSub};">${escapeHtml(beat.subline)}</div>` : ''}
            </div>
          </div>
        `;
      } else if (beat.kind === 'multi-media') {
        const imgs = Array.isArray(beat.images) ? beat.images.slice(0, 3) : [];
        const cw = isPortrait ? 360 : 380;
        const ch = isPortrait ? 650 : 500;
        const cwMain = isPortrait ? 430 : 450;
        const chMain = isPortrait ? 720 : 540;
        inner.innerHTML = `
          <div class="ks-fan-wrap">
            ${imgs.map((src, i) => {
              const isMid = imgs.length === 3 ? i === 1 : i === 0;
              const w = isMid ? cwMain : cw;
              const h = isMid ? chMain : ch;
              const z = isMid ? 4 : 2;
              return `<div class="ks-fan-card" data-role="fan-${i}" style="${getCardStyle(th, beat, plan, `width:${w}px; height:${h}px; z-index:${z};`)}"><img src="${escapeHtml(src)}" alt="" /></div>`;
            }).join('')}
          </div>
          <div class="ks-media-caption" data-role="lag" style="margin-top:34px;">
            <div class="ks-media-headline" style="color:${th.ink};">${renderGradientText(beat.title || '', beat.highlight, th, ac)}</div>
            ${beat.subline ? `<div class="ks-media-sub" style="color:${th.inkSub};">${escapeHtml(beat.subline)}</div>` : ''}
          </div>
        `;
      } else if (beat.kind === 'split-compare') {
        const left = beat.left || {};
        const right = beat.right || {};
        const borderOnly = th.cardBorder && th.cardBorder !== 'none' ? `border:${th.cardBorder};` : '';
        inner.innerHTML = `
          ${beat.title ? `<div class="ks-hero-line" style="font-size:${isPortrait ? 58 : 62}px; color:${th.ink}; margin-bottom:36px;">${renderGradientText(beat.title, beat.highlight, th, ac)}</div>` : ''}
          <div class="ks-compare">
            <div class="ks-compare-col" data-role="cmp-left" style="background:${th.surfaceSoft}; ${borderOnly} opacity:0.88;">
              <div class="ks-compare-head" style="color:${th.inkSub};">${escapeHtml(left.title || '')}</div>
              <div class="ks-compare-body" data-role="cmp-left-body" style="color:${th.inkMute}; text-decoration:line-through;">${escapeHtml(left.desc || '')}</div>
              ${left.tag ? `<span class="ks-compare-tag" data-role="cmp-left-tag" style="background:${th.surface}; color:${th.inkSub};">${escapeHtml(left.tag)}</span>` : ''}
            </div>
            <div class="ks-compare-col" data-role="cmp-right" style="${getCardStyle(th, beat, plan, '')}">
              <div class="ks-shimmer" data-role="cmp-shimmer"></div>
              <div class="ks-compare-head" style="color:${ac.hex}; font-size:${isPortrait ? 38 : 36}px;">${escapeHtml(right.title || '')}</div>
              <div class="ks-compare-body" data-role="cmp-right-body" style="color:${th.ink}; font-weight:600;">${escapeHtml(right.desc || '')}</div>
              ${right.tag ? `<span class="ks-compare-tag" data-role="cmp-right-tag" style="background:${ac.hex}; color:#FFFFFF;">${escapeHtml(right.tag)}</span>` : ''}
            </div>
          </div>
        `;
      } else if (beat.kind === 'media-hero') {
        const pills = Array.isArray(beat.pills) ? beat.pills : [];
        el.innerHTML = `
          <div class="ks-fullbleed-bg" data-bleed-media="1">
            <img class="ks-fullbleed-img" data-role="hero-img" src="${escapeHtml(beat.image || '')}" alt="" />
            <div class="ks-fullbleed-scrim"></div>
          </div>
        `;
        inner.innerHTML = `
          <div class="ks-fullbleed-content" data-role="lag" data-bleed-caption="1">
            <div class="ks-hero-line" style="color:#FFFFFF; font-size:${isPortrait ? 76 : 80}px;">${escapeHtml(beat.title || '')}</div>
            ${beat.subline ? `<div class="ks-subline" style="color:rgba(255,255,255,0.86);">${escapeHtml(beat.subline)}</div>` : ''}
            ${pills.length ? `<div class="ks-tag-line">${pills.map((pl, pi) => `<span class="ks-tag-chip" data-role="hero-pill-${pi}" style="background:${pi === 0 ? ac.hex : 'rgba(255,255,255,0.15)'}; color:#FFFFFF;">${escapeHtml(pl)}</span>`).join('')}</div>` : ''}
          </div>
        `;
      } else if (beat.kind === 'ui-press') {
        inner.innerHTML = `
          <div class="ks-panel" data-role="panel" style="${getCardStyle(th, beat, plan, '')}">
            <div class="ks-ui-title" style="color:${th.ink};">${escapeHtml(beat.title || '')}</div>
            <div class="ks-ui-desc" style="color:${th.inkSub};">${escapeHtml(beat.desc || '')}</div>
            <div class="ks-action-bar" style="background:${th.surfaceSoft};">
              <div class="ks-cmd" style="color:${th.ink};">${escapeHtml(beat.command || '')}</div>
              <div class="ks-btn" data-role="btn" style="background:${th.surface}; color:${th.ink}; box-shadow:0 8px 24px rgba(0,0,0,0.08);">
                <div class="ks-btn-fill" data-role="btn-fill" style="background:${ac.hex};"></div>
                <span class="ks-btn-label" data-role="btn-label">${escapeHtml(beat.buttonIdle || '开始执行')}</span>
              </div>
            </div>
            <div class="ks-result-strip" data-role="result" style="background:${ac.soft}; color:${th.ink};">
              <span>${escapeHtml(beat.resultLeft || '已完成校验')}</span>
              <span style="color:${ac.hex}; font-family:'SF Mono',Menlo,monospace;">${escapeHtml(beat.resultRight || '0 误差')}</span>
            </div>
            <svg class="ks-cursor" data-role="cursor" viewBox="0 0 32 32" fill="none">
              <path d="M5 3L26 14.5L16.5 17.5L13.5 27L5 3Z" fill="#FFFFFF" stroke="#0B0D12" stroke-width="2.2" stroke-linejoin="round"/>
            </svg>
          </div>
        `;
      } else if (beat.kind === 'metric-tick') {
        const items = Array.isArray(beat.metrics) ? beat.metrics.slice(0, 2) : [];
        inner.innerHTML = `
          ${(beat.titleLines || beat.title) ? `<div class="ks-hero-line" style="font-size:${isPortrait ? 60 : 64}px; color:${th.ink}; margin-bottom:40px;">${renderTitleLines(beat.titleLines || beat.title, beat.highlight, th, ac)}</div>` : ''}
          <div class="ks-metrics" data-role="lag">
            ${items.map((m, mi) => `
              <div class="ks-metric-card" data-role="mcard-${mi}" style="${getCardStyle(th, beat, plan, '')}">
                <div class="${th.name === 'dark' ? 'ks-shimmer-dark' : 'ks-shimmer'}" data-role="mshimmer-${mi}"></div>
                <div class="ks-metric-v" data-role="mval-${mi}" style="color:${mi === 0 ? ac.hex : th.ink}; font-size:${isPortrait ? 138 : 124}px;">${escapeHtml(m.prefix || '')}${escapeHtml(m.value)}${escapeHtml(m.suffix || '')}</div>
                <div class="ks-metric-k" data-role="mkey-${mi}" style="color:${th.ink};">${escapeHtml(m.label || '')}</div>
                <div class="ks-metric-note" data-role="mnote-${mi}" style="color:${th.inkSub};">${escapeHtml(m.note || '')}</div>
                <div class="ks-metric-bar" style="background:${th.surfaceSoft};"><div class="ks-metric-bar-fill" data-role="mbar-${mi}" style="background:${mi === 0 ? ac.hex : th.ink}; width:0%;"></div></div>
              </div>
            `).join('')}
          </div>
        `;
      } else if (beat.kind === 'flow-relay') {
        const steps = Array.isArray(beat.steps) ? beat.steps.slice(0, 3) : [];
        inner.innerHTML = `
          ${beat.title ? `<div class="ks-hero-line" style="font-size:${isPortrait ? 58 : 62}px; color:${th.ink}; margin-bottom:38px;">${renderGradientText(beat.title, beat.highlight, th, ac)}</div>` : ''}
          <div class="ks-steps" data-role="lag">
            ${steps.map((st, si) => `
              <div class="ks-step" data-role="step-${si}" style="${getCardStyle(th, beat, plan, '')}">
                <div class="ks-step-num" data-role="step-num-${si}" style="background:${th.surfaceSoft}; color:${th.inkSub};">0${si + 1}</div>
                <div>
                  <div class="ks-step-title" style="color:${th.ink};">${escapeHtml(st.title || '')}</div>
                  <div class="ks-step-desc" style="color:${th.inkSub};">${escapeHtml(st.desc || '')}</div>
                </div>
              </div>
            `).join('')}
          </div>
        `;
      } else if (beat.kind === 'crop-callout') {
        const initStep = Array.isArray(beat.focusSteps) && beat.focusSteps.length ? beat.focusSteps[0] : null;
        const fr = (initStep && initStep.focusRect) || beat.focusRect || null;
        const hasAnyBox = Boolean(fr || (Array.isArray(beat.focusSteps) && beat.focusSteps.some(s => s && s.focusRect)));
        const initLabel = (initStep && initStep.calloutLabel != null ? initStep.calloutLabel : beat.calloutLabel) || '';
        const boxHtml = hasAnyBox
          ? `<div class="ks-crop-focus" data-role="crop-focus" style="left:${((fr ? fr.x : 0.1) * 100).toFixed(2)}%; top:${((fr ? fr.y : 0.1) * 100).toFixed(2)}%; width:${((fr ? fr.w : 0.8) * 100).toFixed(2)}%; height:${((fr ? fr.h : 0.8) * 100).toFixed(2)}%; border:4px solid ${ac.hex};"><div class="ks-crop-badge" data-role="crop-badge" style="background:${ac.hex};${initLabel ? '' : ' display:none;'}">${escapeHtml(initLabel)}</div></div>`
          : '';
        const isBleed = Boolean(beat.bleed);
        const dockMode = beat.titleDock || (isBleed ? 'overlay-bottom' : 'bottom');
        const hasCap = dockMode !== 'none' && Boolean(beat.title || beat.titleLines || beat.subline);
        if (isBleed) {
          el.style.padding = '0';
          const bleedH = spec.height;
          inner.style.width = '100%';
          inner.style.height = '100%';
          inner.innerHTML = `
            <div class="ks-crop-stage" style="width:${spec.width}px; height:${spec.height}px; position:relative; gap:0; background:#0B0D12;">
              <div class="ks-crop-frame" data-bleed-media="1" style="width:${spec.width}px; height:${bleedH}px; border-radius:0; background:#0B0D12; box-shadow:none; border:none;">
                <div class="ks-crop-canvas">
                  <img class="ks-crop-img" data-role="crop-img" src="${escapeHtml(beat.image || '')}" alt="" />
                  ${boxHtml}
                </div>
                <div style="position:absolute; inset:0; pointer-events:none; background:linear-gradient(180deg, rgba(11,13,18,0.12) 0%, rgba(11,13,18,0) 42%, rgba(11,13,18,0.88) 80%, rgba(11,13,18,0.98) 100%);"></div>
              </div>
              ${hasCap ? `<div class="ks-crop-caption" data-role="lag" data-bleed-caption="1" style="position:absolute; left:${spec.safeX}px; right:${spec.safeX}px; bottom:${padBottom + 26}px; text-align:left; max-width:none;">
                <div class="ks-crop-title" style="color:#FFFFFF; font-family:${getSkinTitleFont(th)}; font-size:${isPortrait ? 72 : 68}px; text-shadow:0 4px 22px rgba(0,0,0,0.75);">${renderTitleLines(beat.titleLines || beat.title || '', beat.highlight, Object.assign({}, th, { mode: 'dark' }), ac)}</div>
                ${beat.subline ? `<div class="ks-crop-sub" style="color:rgba(248,250,252,0.88); font-size:${isPortrait ? 30 : 28}px;">${escapeHtml(beat.subline)}</div>` : ''}
              </div>` : ''}
            </div>
          `;
        } else {
          const capHtml = hasCap ? `
            <div class="ks-crop-caption" data-role="lag" style="${dockMode === 'top' ? 'text-align:left; width:100%; max-width:none;' : ''}">
              <div class="ks-crop-title" style="color:${th.ink}; font-family:${getSkinTitleFont(th)}; font-size:${dockMode === 'top' ? (isPortrait ? 72 : 66) : (isPortrait ? 56 : 58)}px;">${dockMode === 'top' ? renderTitleLines(beat.titleLines || beat.title || '', beat.highlight, th, ac) : renderGradientText(beat.title || '', beat.highlight, th, ac)}</div>
              ${beat.subline ? `<div class="ks-crop-sub" style="color:${th.inkSub};">${escapeHtml(beat.subline)}</div>` : ''}
            </div>` : '';
          const frameHtml = `
            <div class="ks-crop-frame" style="${getCardStyle(th, beat, plan, `background:${beat.imageBg || th.surface};`)}">
              <div class="ks-crop-canvas">
                <img class="ks-crop-img" data-role="crop-img" src="${escapeHtml(beat.image || '')}" alt="" />
                ${boxHtml}
              </div>
            </div>`;
          inner.innerHTML = `
            <div class="ks-crop-stage">
              ${dockMode === 'top' ? (capHtml + frameHtml) : (frameHtml + capHtml)}
            </div>
          `;
        }
      } else if (beat.kind === 'left-anchor') {
        const pts = Array.isArray(beat.points) ? beat.points.slice(0, 3) : [];
        inner.innerHTML = `
          <div class="ks-left-stage">
            <div class="ks-left-anchor-row" data-role="la-anchor">
              <div class="ks-left-big" style="color:${ac.hex};">${escapeHtml(beat.anchor || '01')}</div>
              ${beat.kicker ? `<div class="ks-left-kicker" style="color:${th.inkSub};">${escapeHtml(beat.kicker)}</div>` : ''}
            </div>
            <div class="ks-left-title" data-role="la-title" style="color:${th.ink};">${renderGradientText(beat.title || '', beat.highlight, th, ac)}</div>
            ${beat.lead ? `<div class="ks-left-lead" data-role="lag" style="color:${th.inkSub};">${escapeHtml(beat.lead)}</div>` : ''}
            ${pts.length ? `<div class="ks-left-points">${pts.map((pt, pi) => `
              <div class="ks-left-point" data-role="la-pt-${pi}" style="${getCardStyle(th, beat, plan, '')}">
                <div class="ks-left-bar" data-role="la-bar-${pi}" style="background:${pi === 0 ? ac.hex : th.inkMute};"></div>
                <div>
                  <div class="ks-left-pt-label" style="color:${th.ink};">${escapeHtml(pt.label || pt.title || '')}</div>
                  ${pt.text || pt.desc ? `<div class="ks-left-pt-text" style="color:${th.inkSub};">${escapeHtml(pt.text || pt.desc || '')}</div>` : ''}
                </div>
              </div>
            `).join('')}</div>` : ''}
          </div>
        `;
      } else if (beat.kind === 'spotlight-list') {
        const items = Array.isArray(beat.items) ? beat.items.slice(0, 5) : [];
        inner.innerHTML = `
          <div class="ks-spot-stage">
            ${beat.title ? `<div class="ks-spot-head" style="color:${th.ink};">${renderGradientText(beat.title, beat.highlight, th, ac)}</div>` : ''}
            ${items.map((it, ii) => `
              <div class="ks-spot-row" data-role="spot-${ii}" style="${getCardStyle(th, beat, plan, '')}">
                <div class="ks-spot-left">
                  <div class="ks-spot-idx" data-role="spot-idx-${ii}" style="background:${th.surfaceSoft}; color:${th.inkSub};">${escapeHtml(it.num || ('0' + (ii + 1)))}</div>
                  <div class="ks-spot-text">
                    <div class="ks-spot-title" style="color:${th.ink};">${escapeHtml(it.title || '')}</div>
                    ${it.desc ? `<div class="ks-spot-desc" style="color:${th.inkSub};">${escapeHtml(it.desc)}</div>` : ''}
                  </div>
                </div>
                ${it.chip ? `<div class="ks-spot-chip" data-role="spot-chip-${ii}" style="background:${th.surfaceSoft}; color:${th.inkSub};">${escapeHtml(it.chip)}</div>` : ''}
              </div>
            `).join('')}
          </div>
        `;
      } else if (beat.kind === 'before-after') {
        const bef = beat.before || {};
        const aft = beat.after || {};
        const isDark = th.name === 'dark';
        const badBg = isDark ? 'rgba(244, 63, 94, 0.13)' : '#FFF1F2';
        const badInk = isDark ? '#FDA4AF' : '#BE123C';
        const goodBg = isDark ? 'rgba(16, 185, 129, 0.14)' : '#FFFFFF';
        const goodInk = isDark ? '#34D399' : '#047857';
        const borderOnly = th.cardBorder && th.cardBorder !== 'none' ? `border:${th.cardBorder};` : '';
        inner.innerHTML = `
          <div class="ks-ba-stage">
            ${beat.title ? `<div class="ks-ba-head" style="color:${th.ink};">${renderGradientText(beat.title, beat.highlight, th, ac)}</div>` : ''}
            <div class="ks-ba-grid">
              <div class="ks-ba-card" data-role="ba-before" style="background:${badBg}; ${borderOnly}">
                <div class="ks-ba-label" style="color:${badInk};">× ${escapeHtml(bef.label || '直接问的写法')}</div>
                <div class="ks-ba-quote" style="color:${th.ink};">${escapeHtml(bef.quote || bef.text || '')}</div>
                ${bef.result ? `<div class="ks-ba-result" style="color:${badInk};">${escapeHtml(bef.result)}</div>` : ''}
              </div>
              <div class="ks-ba-arrow" data-role="ba-arrow" style="color:${ac.hex};">${isPortrait ? '↓' : '→'}</div>
              <div class="ks-ba-card" data-role="ba-after" style="${getCardStyle(th, beat, plan, `background:${goodBg};`)}">
                <div class="${isDark ? 'ks-shimmer-dark' : 'ks-shimmer'}" data-role="ba-shimmer"></div>
                <div class="ks-ba-label" style="color:${goodInk};">✓ ${escapeHtml(aft.label || '钉死锚点后')}</div>
                <div class="ks-ba-quote" style="color:${th.ink};">${escapeHtml(aft.quote || aft.text || '')}</div>
                ${aft.result ? `<div class="ks-ba-result" style="color:${goodInk};">${escapeHtml(aft.result)}</div>` : ''}
              </div>
            </div>
          </div>
        `;
      } else if (beat.kind === 'custom') {
        // 自由扩展槽位：支持 fullStage 全画幅无框空间舞台、无限画布航拍、custom-snippets 隐喻道具或任意定制 HTML/SVG 片段
        if (beat.fullStage) {
          el.classList.add('ks-full-stage');
          el.style.padding = '0';
          inner.style.width = spec.width + 'px';
          inner.style.height = spec.height + 'px';
          inner.style.position = 'relative';
          inner.style.overflow = 'hidden';
        }
        if (beat.css) {
          const styleKey = beat.pageFile
            ? ('beat-' + (beat.id || idx))
            : (beat.snippet || ('beat-' + (beat.id || idx)));
          const styleId = 'ks-custom-css-' + styleKey;
          if (!document.getElementById(styleId)) {
            const st = document.createElement('style');
            st.id = styleId;
            st.textContent = String(beat.css);
            document.head.appendChild(st);
          }
        }
        inner.innerHTML = beat.html || '';
      } else {
        const pills = Array.isArray(beat.pills) ? beat.pills : [];
        inner.innerHTML = `
          <div class="ks-fullbleed-content" data-role="lag">
            <div class="ks-hero-line" style="font-size:${isPortrait ? 64 : 74}px; color:${th.ink};">${renderGradientText(beat.title || '', beat.highlight, th, ac)}</div>
            ${beat.subline ? `<div class="ks-subline" style="color:${th.inkSub};">${escapeHtml(beat.subline)}</div>` : ''}
            ${pills.length ? `<div class="ks-tag-line">${pills.map((pl, pi) => `<span class="ks-tag-chip" style="background:${pi === 0 ? ac.hex : th.surfaceSoft}; color:${pi === 0 ? '#FFFFFF' : th.ink};">${escapeHtml(pl)}</span>`).join('')}</div>` : ''}
          </div>
        `;
      }

      el.appendChild(inner);
      let customUpdateFn = null;
      if (beat.kind === 'custom' && typeof beat.snippetScript === 'string' && beat.snippetScript.trim()) {
        try {
          customUpdateFn = new Function('inner', 'stageT', 'beat', 'ctx', beat.snippetScript);
        } catch (err) {
          console.error('[keynote_stage] custom snippetScript 编译失败:', beat.id, err);
        }
      }
      let annoInstance = null;
      if (Array.isArray(beat.annotations) && beat.annotations.length && global.IPStageAnnotations) {
        annoInstance = global.IPStageAnnotations.mount(el, beat.annotations, {
          spec, isPortrait, theme: th, skin: th, accent: ac, beat,
        });
      }
      rootEl.appendChild(el);
      applySkinRadiusScale(el, th, beat);
      return { beat, el, inner, accent: ac, theme: th, plugin: plugin || null, customUpdateFn, annoInstance };
    });

    const subWrap = document.createElement('div');
    subWrap.className = 'ks-sub-wrap';
    subWrap.innerHTML = '<div class="ks-sub-pill" data-role="sub-pill"></div>';
    rootEl.appendChild(subWrap);
    const subPill = subWrap.querySelector('[data-role="sub-pill"]');

    const mascotBubbleEl = document.createElement('div');
    mascotBubbleEl.className = 'ks-mascot-bubble';
    rootEl.appendChild(mascotBubbleEl);

    // 同舞台挂载 PNGTuber 小人，并为 3:4 下出现小人的拍自动预留底部避让空间（bleed/fullBleed 硬锁排除）
    const avatarRig = (plan.avatar && plan.avatar.enabled && global.IPAvatarRig)
      ? global.IPAvatarRig.mountAvatar(rootEl, plan.avatar, spec)
      : null;

    if (avatarRig && isPortrait) {
      beatNodes.forEach(node => {
        const forceNoAvatar = Boolean(node.beat.bleed || (node.plugin && node.plugin.fullBleed));
        if (forceNoAvatar) return;
        const s = Number(node.beat.start || 0);
        const e = Number(node.beat.end || 0);
        const probes = [s + (e - s) * 0.25, s + (e - s) * 0.55, s + (e - s) * 0.85];
        if (probes.some(pt => avatarRig.isVisibleAt(pt))) {
          node.el.classList.add('has-avatar-portrait');
        }
      });
    }

    function applySectionTransform(el, cfg, shake) {
      const dx = (cfg.tx || 0) + (shake ? shake.dx : 0);
      const dy = (cfg.ty || 0) + (shake ? shake.dy : 0);
      const sc = cfg.scale == null ? 1 : cfg.scale;
      el.style.zIndex = String(cfg.z || 1);
      el.style.opacity = String(Number((cfg.opacity == null ? 1 : cfg.opacity).toFixed(3)));
      el.style.transform = `translate3d(${dx.toFixed(2)}px, ${dy.toFixed(2)}px, 0) scale(${sc.toFixed(4)})`;
      el.style.clipPath = cfg.clip || 'none';
      el.style.filter = (cfg.blur || 0) > 0.15 ? `blur(${cfg.blur.toFixed(2)}px)` : 'none';
    }

    function updateBeatInternals(node, t, lagX, lagY, isFirstBeat) {
      const { beat, el, accent, theme } = node;
      const local = Math.max(0, t - beat.start);
      const beatDur = Math.max(0.2, beat.end - beat.start);
      const trType = resolveTransitionType(beat);
      const transDur = resolveTransitionDur(beat);
      // 顺句硬切/微叠化零拖慢；物理遮罩切页在 65% 完成处起演防遮挡抢跑
      const isDirectTr = trType === 'none' || trType === 'cut' || trType === 'dissolve';
      const stageDelay = isFirstBeat ? 0.08 : (isDirectTr ? 0.0 : transDur * 0.65);
      const stageT = Math.max(0, local - stageDelay);
      el.__mediaBox = null;

      const lagEl = el.querySelector('[data-role="lag"]');
      if (lagEl) {
        lagEl.style.transform = (Math.abs(lagX) > 0.1 || Math.abs(lagY) > 0.1)
          ? `translate3d(${lagX.toFixed(1)}px, ${lagY.toFixed(1)}px, 0)`
          : 'none';
      }

      const mc = global && global.IPMotionChoreography;
      const createCameraFn = (global.IPContinuousStage && global.IPContinuousStage.createCamera) || null;
      const stageHelpers = {
        escapeHtml, renderGradientText, renderTitleLines, renderBarPill, getSkinTitleFont,
        resolveCardElevation, getCardStyle, animateNumericText, accelStagger, createCamera: createCameraFn,
        clamp, lerp, invLerp, EASE, spring, swiftSpring, tickNumber, pressFill, impactShake,
        springPos: (dt, preset) => (mc ? mc.springPos(dt, preset, { swiftSpring }) : spring(dt, preset)),
        springAlpha: (dt, preset) => (mc ? mc.springAlpha(dt, preset, { swiftSpring }) : clamp(spring(dt, preset), 0, 1)),
        applyEnterMotion: (targetEl, dt, kind, opts) => {
          if (mc && typeof mc.applyEnterMotion === 'function') {
            mc.applyEnterMotion(targetEl, dt, kind, Object.assign({ helpers: { swiftSpring, impactShake } }, opts || {}));
          }
        },
        computeItemDt: (item, defaultStageAt) => (
          mc && typeof mc.computeItemDt === 'function'
            ? mc.computeItemDt(item, local, stageT, defaultStageAt)
            : Number((stageT - Number(defaultStageAt || 0)).toFixed(4))
        ),
      };

      if (node.plugin) {
        if (typeof node.plugin.update === 'function') {
          node.plugin.update({
            beat, el, inner: node.inner, accent, theme, skin: theme,
            t, local, stageT, stageDelay, beatDur, transDur, spec, isPortrait, lagX, lagY,
            helpers: stageHelpers,
          });
        }
      } else if (beat.kind === 'inline-switch') {
        const flipAt = Number(beat.flipAt != null ? beat.flipAt : Math.min(0.95, beatDur * 0.34));
        const on = clamp(spring(Math.max(0, local - flipAt), 'snappy'), 0, 1);
        const toggle = el.querySelector('[data-role="toggle"]');
        const knob = el.querySelector('[data-role="knob"]');
        const beforeW = el.querySelector('[data-role="before-word"]');
        const afterW = el.querySelector('[data-role="after-word"]');
        const subEl = el.querySelector('.ks-subline');
        if (toggle && knob) {
          toggle.style.background = on > 0.35 ? accent.hex : theme.surfaceSoft;
          knob.style.transform = `translateX(${(on * 62).toFixed(1)}px)`;
        }
        if (beforeW && afterW) {
          beforeW.style.opacity = String(lerp(1.0, 0.28, on).toFixed(3));
          beforeW.style.textDecoration = on > 0.65 ? 'line-through' : 'none';
          afterW.style.opacity = String(lerp(0.28, 1.0, on).toFixed(3));
          afterW.style.transform = `scale(${lerp(0.92, 1.06, on).toFixed(3)})`;
        }
        if (subEl) {
          const spSub = clamp(spring(Math.max(0, local - (flipAt + 0.25)), 'smooth'), 0, 1);
          subEl.style.opacity = String(spSub.toFixed(3));
          subEl.style.transform = `translate3d(0, ${lerp(24, 0, spSub).toFixed(1)}px, 0)`;
        }
      } else if (beat.kind === 'media-zoom') {
        const img = el.querySelector('[data-role="media-img"]');
        if (img) {
          const isLongZoom = beatDur > 4.5 && beat.pushDur == null;
          let pushE;
          let zFrom = Number(beat.imgZoomFrom != null ? beat.imgZoomFrom : 1.0);
          let zTo = Number(beat.imgZoomTo != null ? beat.imgZoomTo : (isLongZoom ? 1.12 : 1.56));
          let panX = Number(beat.imgPanX || 0);
          let panY = beat.imgPanY != null ? Number(beat.imgPanY) : (isLongZoom ? -16 : -32);
          if (isLongZoom) {
            const pushStart = Number(beat.pushStart != null ? beat.pushStart : 0.0);
            const pushDur = Math.max(1.2, beatDur - stageDelay - pushStart);
            const u = invLerp(pushStart, pushStart + pushDur, stageT);
            pushE = 0.35 * EASE.cubicOut(u) + 0.65 * u;
            if (Math.abs(zTo - zFrom) < 0.06) zTo = zFrom + 0.08;
            if (panX === 0 && panY === 0) panY = -16;
          } else {
            const pushStart = Number(beat.pushStart != null ? beat.pushStart : 0.45);
            const pushDur = Number(beat.pushDur != null ? beat.pushDur : 0.85);
            pushE = EASE.expoInOut(invLerp(pushStart, pushStart + pushDur, stageT));
          }
          const imgScale = lerp(zFrom, zTo, pushE);
          const imgX = lerp(0, panX, pushE);
          const imgY = lerp(0, panY, pushE);
          img.style.transform = `translate3d(${imgX.toFixed(1)}px, ${imgY.toFixed(1)}px, 0) scale(${imgScale.toFixed(4)})`;
        }
      } else if (beat.kind === 'multi-media') {
        // 渐进三段演出：先中图托起 → 左右图依次扇形展开 → 1.15s 后中图推近聚焦、左右图轻退让
        const imgs = Array.isArray(beat.images) ? beat.images.slice(0, 3) : [];
        const spreadX = isPortrait ? 275 : 410;
        const focusE = EASE.expoInOut(invLerp(1.05, 1.85, stageT));
        imgs.forEach((_, i) => {
          const card = el.querySelector(`[data-role="fan-${i}"]`);
          if (!card) return;
          if (imgs.length === 3) {
            if (i === 1) {
              const pMid = spring(Math.max(0, stageT - 0.02), 'snappy');
              const sc = lerp(0.84, 1.0, pMid) * lerp(1.0, 1.12, focusE);
              const ty = lerp(110, -10, pMid) + lerp(0, -14, focusE);
              card.style.transform = `translate3d(0, ${ty.toFixed(1)}px, 0) scale(${sc.toFixed(3)})`;
              card.style.opacity = String(clamp(pMid * 1.6, 0, 1).toFixed(3));
            } else if (i === 0) {
              const pL = spring(Math.max(0, stageT - 0.34), 'snappy');
              const tx = lerp(-120, -spreadX, pL) - lerp(0, 26, focusE);
              const ty = lerp(60, 28, pL);
              const rot = lerp(-3, -8.5, pL);
              const sc = lerp(0.84, 0.94, pL) * lerp(1.0, 0.95, focusE);
              card.style.transform = `translate3d(${tx.toFixed(1)}px, ${ty.toFixed(1)}px, 0) rotate(${rot.toFixed(2)}deg) scale(${sc.toFixed(3)})`;
              card.style.opacity = String((clamp(pL * 1.5, 0, 1) * lerp(1.0, 0.72, focusE)).toFixed(3));
            } else {
              const pR = spring(Math.max(0, stageT - 0.56), 'snappy');
              const tx = lerp(120, spreadX, pR) + lerp(0, 26, focusE);
              const ty = lerp(60, 28, pR);
              const rot = lerp(3, 8.5, pR);
              const sc = lerp(0.84, 0.94, pR) * lerp(1.0, 0.95, focusE);
              card.style.transform = `translate3d(${tx.toFixed(1)}px, ${ty.toFixed(1)}px, 0) rotate(${rot.toFixed(2)}deg) scale(${sc.toFixed(3)})`;
              card.style.opacity = String((clamp(pR * 1.5, 0, 1) * lerp(1.0, 0.72, focusE)).toFixed(3));
            }
          } else {
            const side = i === 0 ? -1 : 1;
            const p = spring(Math.max(0, stageT - i * 0.32), 'snappy');
            card.style.transform = `translate3d(${lerp(side * 340, side * 195, p).toFixed(1)}px, ${lerp(80, 0, p).toFixed(1)}px, 0) rotate(${(side * 4.5).toFixed(1)}deg)`;
            card.style.opacity = String(clamp(p * 1.5, 0, 1).toFixed(3));
          }
        });
        const cap = el.querySelector('.ks-media-caption');
        if (cap) {
          const pCap = clamp(spring(Math.max(0, stageT - 0.48), 'smooth'), 0, 1);
          cap.style.opacity = String(pCap.toFixed(3));
          cap.style.transform = `translate3d(0, ${lerp(28, 0, pCap).toFixed(1)}px, 0)`;
        }
      } else if (beat.kind === 'split-compare') {
        // 四段式逐渐对比演出：先显旧做法卡 → 0.75s 后旧卡退暗、新做法主卡弹簧浮起 → 1.15s 斜向扫光掠过 → 1.38s 蓝色焦点标签弹起
        const leftEl = el.querySelector('[data-role="cmp-left"]');
        const rightEl = el.querySelector('[data-role="cmp-right"]');
        const rBody = el.querySelector('[data-role="cmp-right-body"]');
        const rTag = el.querySelector('[data-role="cmp-right-tag"]');
        const shimmer = el.querySelector('[data-role="cmp-shimmer"]');

        const pL = clamp(spring(Math.max(0, stageT - 0.04), 'snappy'), 0, 1);
        const dimL = EASE.expoOut(invLerp(0.72, 1.15, stageT));
        const pR = spring(Math.max(0, stageT - 0.72), 'bouncy');
        const pRBody = clamp(spring(Math.max(0, stageT - 0.98), 'smooth'), 0, 1);
        const pRTag = spring(Math.max(0, stageT - 1.28), 'bouncy');
        const shimU = invLerp(1.12, 1.78, stageT);

        if (leftEl) {
          const op = clamp(pL * 1.6, 0, 1) * lerp(1.0, 0.56, dimL);
          const sc = lerp(0.95, 1.0, pL) * lerp(1.0, 0.97, dimL);
          leftEl.style.opacity = String(op.toFixed(3));
          leftEl.style.transform = `translate3d(0, ${lerp(36, 0, pL).toFixed(1)}px, 0) scale(${sc.toFixed(3)})`;
        }
        if (rightEl) {
          const op = clamp(pR * 1.8, 0, 1);
          rightEl.style.opacity = String(op.toFixed(3));
          rightEl.style.transform = `translate3d(0, ${lerp(72, 0, pR).toFixed(1)}px, 0) scale(${lerp(0.90, 1.0, pR).toFixed(3)})`;
        }
        if (rBody) {
          rBody.style.opacity = String(pRBody.toFixed(3));
          rBody.style.transform = `translate3d(0, ${lerp(18, 0, pRBody).toFixed(1)}px, 0)`;
        }
        if (rTag) {
          const tOp = clamp(pRTag * 1.8, 0, 1);
          rTag.style.opacity = String(tOp.toFixed(3));
          rTag.style.transform = `scale(${lerp(0.68, 1.0, pRTag).toFixed(3)})`;
        }
        if (shimmer) {
          shimmer.style.transform = `translateX(${lerp(-130, 150, EASE.cubicOut(shimU)).toFixed(1)}%)`;
          shimmer.style.opacity = (shimU > 0.01 && shimU < 0.99) ? '1' : '0';
        }
      } else if (beat.kind === 'media-hero') {
        const img = el.querySelector('[data-role="hero-img"]');
        if (img) {
          const zE = EASE.expoOut(invLerp(0.0, Math.min(1.4, beatDur * 0.85), local));
          const s = lerp(beat.imgZoomFrom || 1.26, beat.imgZoomTo || 1.03, zE);
          img.style.transform = `scale(${s.toFixed(4)})`;
        }
        const subEl = el.querySelector('.ks-subline');
        if (subEl) {
          const pSub = clamp(spring(Math.max(0, stageT - 0.18), 'smooth'), 0, 1);
          subEl.style.opacity = String(pSub.toFixed(3));
          subEl.style.transform = `translate3d(0, ${lerp(24, 0, pSub).toFixed(1)}px, 0)`;
        }
        const pills = Array.isArray(beat.pills) ? beat.pills : [];
        pills.forEach((_, pi) => {
          const pEl = el.querySelector(`[data-role="hero-pill-${pi}"]`);
          if (!pEl) return;
          const pp = spring(Math.max(0, stageT - (0.36 + pi * 0.14)), 'bouncy');
          pEl.style.opacity = String(clamp(pp * 1.8, 0, 1).toFixed(3));
          pEl.style.transform = `translate3d(0, ${lerp(28, 0, pp).toFixed(1)}px, 0) scale(${lerp(0.82, 1.0, pp).toFixed(3)})`;
        });
      } else if (beat.kind === 'ui-press') {
        const clickAt = Number(beat.clickAt != null ? beat.clickAt : Math.min(0.95, beatDur * 0.30));
        const pf = pressFill(Math.max(0, stageT - clickAt), 0.38);
        const btn = el.querySelector('[data-role="btn"]');
        const btnFill = el.querySelector('[data-role="btn-fill"]');
        const btnLabel = el.querySelector('[data-role="btn-label"]');
        const res = el.querySelector('[data-role="result"]');
        const cur = el.querySelector('[data-role="cursor"]');
        if (btn && btnFill) {
          btn.style.transform = `scale(${pf.pressScale.toFixed(4)})`;
          btnFill.style.transform = `translate(-50%, -50%) scale(${pf.fill.toFixed(3)})`;
          if (btnLabel) {
            btnLabel.textContent = pf.fill > 0.55 ? (beat.buttonDone || '已就绪') : (beat.buttonIdle || '开始执行');
            btnLabel.style.color = pf.fill > 0.45 ? '#FFFFFF' : theme.ink;
          }
        }
        if (cur) {
          const approach = EASE.expoOut(invLerp(0.10, clickAt, stageT));
          const cxPos = lerp(180, isPortrait ? 690 : 910, approach);
          const cyPos = lerp(360, 236, approach);
          const curOpacity = stageT > clickAt + 0.55 ? clamp(1 - (stageT - clickAt - 0.55) / 0.25, 0, 1) : clamp(stageT / 0.16, 0, 1);
          cur.style.transform = `translate(${cxPos.toFixed(1)}px, ${cyPos.toFixed(1)}px) scale(${pf.pressScale.toFixed(3)})`;
          cur.style.opacity = String(curOpacity.toFixed(3));
        }
        if (res) {
          const rp = spring(Math.max(0, stageT - (clickAt + 0.24)), 'snappy');
          res.style.opacity = String(clamp(rp, 0, 1).toFixed(3));
          res.style.transform = `translateY(${lerp(24, 0, rp).toFixed(1)}px)`;
        }
      } else if (beat.kind === 'metric-tick') {
        // 阶梯式数据渐进：支持词级 triggerWord（绕开 stageDelay），未声明时按 0.08 + mi * 0.62 错峰
        const items = Array.isArray(beat.metrics) ? beat.metrics.slice(0, 2) : [];
        items.forEach((m, mi) => {
          const dt = stageHelpers.computeItemDt(m, 0.08 + mi * 0.62);
          const cardEl = el.querySelector(`[data-role="mcard-${mi}"]`);
          const valEl = el.querySelector(`[data-role="mval-${mi}"]`);
          const keyEl = el.querySelector(`[data-role="mkey-${mi}"]`);
          const noteEl = el.querySelector(`[data-role="mnote-${mi}"]`);
          const barEl = el.querySelector(`[data-role="mbar-${mi}"]`);
          const shimEl = el.querySelector(`[data-role="mshimmer-${mi}"]`);

          const pCard = stageHelpers.springPos(dt, 'snappy');
          const pText = stageHelpers.springAlpha(dt - 0.10, 'snappy');
          if (cardEl) {
            cardEl.style.opacity = String(stageHelpers.springAlpha(dt, 'snappy').toFixed(3));
            cardEl.style.transform = `translate3d(0, ${lerp(48, 0, pCard).toFixed(1)}px, 0) scale(${lerp(0.92, 1.0, pCard).toFixed(3)})`;
          }
          const rawVal = m.value;
          const isPureNum = typeof rawVal === 'number'
            || (typeof rawVal === 'string' && rawVal.trim() !== '' && /^[-+]?\d+(?:\.\d+)?$/.test(rawVal.trim()));
          if (valEl) {
            if (isPureNum) {
              const val = tickNumber(Number(rawVal), Math.max(0, dt - 0.04), {
                startRatio: m.startRatio != null ? m.startRatio : 0.82,
                duration: 0.48,
                decimals: m.decimals || 0,
              });
              valEl.textContent = `${m.prefix || ''}${val}${m.suffix || ''}`;
            } else {
              const fullRaw = `${m.prefix || ''}${rawVal == null ? '' : rawVal}${m.suffix || ''}`;
              valEl.textContent = animateNumericText(fullRaw, invLerp(0.04, 0.52, dt));
            }
          }
          if (keyEl) keyEl.style.opacity = String(pText.toFixed(3));
          if (noteEl) noteEl.style.opacity = String(pText.toFixed(3));
          if (barEl) {
            const fillPct = Number(m.barPct != null ? m.barPct : 82) * EASE.expoOut(invLerp(0.06, 0.56, dt));
            barEl.style.width = `${fillPct.toFixed(1)}%`;
          }
          if (shimEl) {
            const su = invLerp(0.24, 0.72, dt);
            shimEl.style.transform = `translateX(${lerp(-130, 150, EASE.cubicOut(su)).toFixed(1)}%)`;
            shimEl.style.opacity = (su > 0.01 && su < 0.99) ? '1' : '0';
          }
        });
      } else if (beat.kind === 'flow-relay') {
        const steps = Array.isArray(beat.steps) ? beat.steps.slice(0, 3) : [];
        const hasExplicitAt = steps.some(st => st && (st._resolvedLocalAt != null || st.at != null));
        const stepGap = Math.min(0.45, ((beatDur - transDur * 0.65) * 0.55) / Math.max(1, steps.length));
        const triggers = steps.map((st, si) => {
          if (st && st._resolvedLocalAt != null && Number.isFinite(Number(st._resolvedLocalAt))) {
            return Number(st._resolvedLocalAt);
          }
          if (hasExplicitAt && st && st.at != null) {
            return Math.max(stageDelay, Number(st.at));
          }
          return stageDelay + 0.06 + si * stepGap;
        });
        let activeIdx = -1;
        if (hasExplicitAt) {
          triggers.forEach((trAt, si) => {
            if (local >= trAt) activeIdx = si;
          });
        }
        steps.forEach((_, si) => {
          const on = hasExplicitAt
            ? clamp(spring(Math.max(0, local - triggers[si]), 'snappy'), 0, 1)
            : clamp(spring(Math.max(0, stageT - (0.06 + si * stepGap)), 'snappy'), 0, 1);
          const row = el.querySelector(`[data-role="step-${si}"]`);
          const num = el.querySelector(`[data-role="step-num-${si}"]`);
          if (row && num) {
            if (hasExplicitAt) {
              const isActive = si === activeIdx;
              const isPast = activeIdx > si;
              const targetOp = isActive ? 1.0 : (isPast ? 0.78 : 0.20);
              row.style.opacity = String(lerp(0.20, targetOp, on).toFixed(3));
              row.style.transform = `translateX(${lerp(44, isActive ? 8 : 0, on).toFixed(1)}px) scale(${isActive ? 1.015 : 1.0})`;
              num.style.background = isActive ? accent.hex : (isPast ? accent.soft : theme.surfaceSoft);
              num.style.color = isActive ? '#FFFFFF' : (isPast ? accent.hex : theme.inkSub);
            } else {
              row.style.opacity = String(lerp(0.20, 1.0, on).toFixed(3));
              row.style.transform = `translateX(${lerp(44, 0, on).toFixed(1)}px)`;
              num.style.background = on > 0.5 ? accent.hex : theme.surfaceSoft;
              num.style.color = on > 0.5 ? '#FFFFFF' : theme.inkSub;
            }
          }
        });
      } else if (beat.kind === 'crop-callout') {
        const img = el.querySelector('[data-role="crop-img"]');
        const box = el.querySelector('[data-role="crop-focus"]');
        const badge = box ? (box.querySelector('[data-role="crop-badge"]') || box.querySelector('.ks-crop-badge')) : null;
        const zoomFrom = Number(beat.zoomFrom != null ? beat.zoomFrom : 1.0);
        const canvas = img.parentElement;
        const frame = canvas.parentElement;
        const fw = frame.clientWidth, fh = frame.clientHeight;
        const nw = img.naturalWidth || fw, nh = img.naturalHeight || fh;
        const cover = Math.max(fw / nw, fh / nh);
        const rw = nw * cover, rh = nh * cover;
        const offset = (size, scaled, center) => scaled < size
          ? (size - scaled) / 2 : clamp(size / 2 - center * scaled, size - scaled, 0);
        const rawSteps = Array.isArray(beat.focusSteps) ? beat.focusSteps.filter(Boolean) : [];
        if (rawSteps.length > 0) {
          const stepStates = rawSteps
            .map((st, idx) => {
              const fr = st.focusRect || beat.focusRect || null;
              const maxZoom = fr ? Math.min(fw * 0.9 / Math.max(1, fr.w * rw), fh * 0.9 / Math.max(1, fr.h * rh)) : Infinity;
              const autoZoom = fr ? Math.min(fw * 0.78 / Math.max(1, fr.w * rw), fh * 0.78 / Math.max(1, fr.h * rh)) : 1.24;
              const wantedZoom = st.zoomTo != null
                ? Number(st.zoomTo)
                : (st.zoom != null ? Number(st.zoom) : Math.max(Number(beat.zoomTo != null ? beat.zoomTo : 1.24), Math.min(autoZoom, 2.0)));
              const zoom = Math.min(wantedZoom, maxZoom);
              const hasWordAt = st._resolvedLocalAt != null && Number.isFinite(Number(st._resolvedLocalAt));
              const rawAt = hasWordAt ? Number(st._resolvedLocalAt) : Number(st.at != null ? st.at : idx * 2.5);
              return {
                at: hasWordAt ? rawAt : Math.max(stageDelay, rawAt),
                origAt: rawAt,
                fr,
                maxZoom,
                zoom,
                cx: fr ? fr.x + fr.w / 2 : (st.focusX ?? beat.focusX ?? 50) / 100,
                cy: fr ? fr.y + fr.h / 2 : (st.focusY ?? beat.focusY ?? 45) / 100,
                label: st.calloutLabel != null ? String(st.calloutLabel) : '',
                order: idx,
              };
            })
            .sort((a, b) => (a.origAt - b.origAt) || (a.order - b.order));

          let currIdx = 0;
          for (let i = 1; i < stepStates.length; i++) {
            if (local >= stepStates[i].at) currIdx = i;
          }
          const curr = stepStates[currIdx];
          const segEnd = currIdx + 1 < stepStates.length ? stepStates[currIdx + 1].at : beatDur;
          const moveDur = Number(beat.stepMoveDur != null ? beat.stepMoveDur : 0.68);
          let curZoom;
          let curCx;
          let curCy;
          let curFr;
          let curLabel = curr.label;
          let labelOp = 1;

          // 统一接入 IPContinuousStage 对数空间五次平滑相机（0..1 归一化焦点中心 + log-zoom，零初末速度折角）
          if (typeof createCameraFn === 'function') {
            const camKfs = [];
            const pushKf = (tm, xVal, yVal, zVal) => {
              const safeT = Math.max(0, Number(tm));
              if (!camKfs.length || safeT > camKfs[camKfs.length - 1].time + 1e-4) {
                camKfs.push({ time: safeT, x: xVal, y: yVal, zoom: Math.max(0.5, zVal) });
              }
            };
            const first = stepStates[0];
            pushKf(0, first.cx, first.cy, zoomFrom);
            pushKf(Math.max(0.05, first.at + 0.72), first.cx, first.cy, first.zoom);
            for (let si = 1; si < stepStates.length; si++) {
              const prevS = stepStates[si - 1];
              const curS = stepStates[si];
              const holdEndT = Math.max(camKfs[camKfs.length - 1].time + 0.02, curS.at);
              const prevDriftZ = Math.min(prevS.zoom + 0.025, prevS.maxZoom);
              pushKf(holdEndT, prevS.cx, prevS.cy, prevDriftZ);
              pushKf(holdEndT + moveDur, curS.cx, curS.cy, curS.zoom);
            }
            const lastS = stepStates[stepStates.length - 1];
            if (beatDur > camKfs[camKfs.length - 1].time + 0.08) {
              pushKf(beatDur, lastS.cx, lastS.cy, Math.min(lastS.zoom + 0.03, lastS.maxZoom));
            }
            const camState = createCameraFn(camKfs)(Math.max(0, local));
            curCx = camState.x;
            curCy = camState.y;
            if (currIdx === 0) {
              curZoom = Math.min(camState.zoom, curr.maxZoom);
              curFr = curr.fr;
              labelOp = clamp(spring(Math.max(0, local - (curr.at + 0.24)), 'snappy'), 0, 1);
            } else {
              const prev = stepStates[currIdx - 1];
              const u = EASE.smootherstep(invLerp(curr.at, curr.at + moveDur, local));
              const limitZoom = u >= 0.99 ? curr.maxZoom : Math.max(prev.maxZoom, curr.maxZoom);
              curZoom = Math.min(camState.zoom, limitZoom);
              curFr = (prev.fr && curr.fr)
                ? {
                  x: lerp(prev.fr.x, curr.fr.x, u),
                  y: lerp(prev.fr.y, curr.fr.y, u),
                  w: lerp(prev.fr.w, curr.fr.w, u),
                  h: lerp(prev.fr.h, curr.fr.h, u),
                }
                : (curr.fr || prev.fr);
              if (u < 0.35) {
                curLabel = prev.label;
                labelOp = clamp(1 - u / 0.35, 0, 1);
              } else {
                curLabel = curr.label;
                labelOp = clamp((u - 0.35) / 0.45, 0, 1);
              }
            }
          } else if (currIdx === 0) {
            const e0 = EASE.expoInOut(invLerp(curr.at, curr.at + 0.72, local));
            const holdU = invLerp(curr.at + 0.72, segEnd, local);
            curZoom = Math.min(lerp(zoomFrom, curr.zoom, e0) + 0.035 * holdU, curr.maxZoom);
            curCx = curr.cx;
            curCy = curr.cy;
            curFr = curr.fr;
            labelOp = clamp(spring(Math.max(0, local - (curr.at + 0.24)), 'snappy'), 0, 1);
          } else {
            const prev = stepStates[currIdx - 1];
            const u = EASE.expoInOut(invLerp(curr.at, curr.at + moveDur, local));
            const holdU = invLerp(curr.at + moveDur, segEnd, local);
            const prevEndZoom = Math.min(prev.zoom + 0.035, prev.maxZoom);
            const limitZoom = u >= 0.99 ? curr.maxZoom : Math.max(prev.maxZoom, curr.maxZoom);
            curZoom = Math.min(lerp(prevEndZoom, curr.zoom, u) + 0.035 * holdU, limitZoom);
            curCx = lerp(prev.cx, curr.cx, u);
            curCy = lerp(prev.cy, curr.cy, u);
            if (prev.fr && curr.fr) {
              curFr = {
                x: lerp(prev.fr.x, curr.fr.x, u),
                y: lerp(prev.fr.y, curr.fr.y, u),
                w: lerp(prev.fr.w, curr.fr.w, u),
                h: lerp(prev.fr.h, curr.fr.h, u),
              };
            } else {
              curFr = curr.fr || prev.fr;
            }
            if (u < 0.35) {
              curLabel = prev.label;
              labelOp = clamp(1 - u / 0.35, 0, 1);
            } else {
              curLabel = curr.label;
              labelOp = clamp((u - 0.35) / 0.45, 0, 1);
            }
          }

          const tx = offset(fw, rw * curZoom, curCx);
          const ty = offset(fh, rh * curZoom, curCy);
          canvas.style.width = `${rw}px`;
          canvas.style.height = `${rh}px`;
          canvas.style.transform = `translate3d(${tx}px, ${ty}px, 0) scale(${curZoom})`;
          const fLeft = frame.offsetLeft + (frame.offsetParent && frame.offsetParent !== el ? frame.offsetParent.offsetLeft : 0);
          const fTop = frame.offsetTop + (frame.offsetParent && frame.offsetParent !== el ? frame.offsetParent.offsetTop : 0);
          el.__mediaBox = {
            left: fLeft + tx,
            top: fTop + ty,
            w: rw * curZoom,
            h: rh * curZoom,
            zoom: curZoom,
            clip: { left: fLeft, top: fTop, right: fLeft + fw, bottom: fTop + fh },
          };
          if (box) {
            if (curFr) {
              box.style.left = `${(curFr.x * 100).toFixed(2)}%`;
              box.style.top = `${(curFr.y * 100).toFixed(2)}%`;
              box.style.width = `${(curFr.w * 100).toFixed(2)}%`;
              box.style.height = `${(curFr.h * 100).toFixed(2)}%`;
              const pBox = clamp(spring(Math.max(0, local - (stepStates[0].at + 0.20)), 'snappy'), 0, 1);
              box.style.opacity = String(pBox.toFixed(3));
              box.style.borderWidth = `${4 / curZoom}px`;
              if (badge) {
                if (curLabel) {
                  badge.style.display = '';
                  badge.textContent = curLabel;
                  badge.style.opacity = String(labelOp.toFixed(3));
                  const boxTopInFrame = ty + curFr.y * rh * curZoom;
                  const boxBottomInFrame = ty + (curFr.y + curFr.h) * rh * curZoom;
                  if (boxTopInFrame >= 52) {
                    badge.style.top = 'auto';
                    badge.style.bottom = '100%';
                    badge.style.left = '0';
                    badge.style.right = 'auto';
                    badge.style.transformOrigin = '0 100%';
                    badge.style.transform = `translateY(${(-10 / curZoom).toFixed(2)}px) scale(${1 / curZoom})`;
                  } else if (fh - boxBottomInFrame >= 52) {
                    badge.style.top = '100%';
                    badge.style.bottom = 'auto';
                    badge.style.left = '0';
                    badge.style.right = 'auto';
                    badge.style.transformOrigin = '0 0';
                    badge.style.transform = `translateY(${(10 / curZoom).toFixed(2)}px) scale(${1 / curZoom})`;
                  } else {
                    badge.style.top = `${(10 / curZoom).toFixed(2)}px`;
                    badge.style.bottom = 'auto';
                    badge.style.left = 'auto';
                    badge.style.right = `${(10 / curZoom).toFixed(2)}px`;
                    badge.style.transformOrigin = '100% 0';
                    badge.style.transform = `scale(${1 / curZoom})`;
                  }
                } else {
                  badge.style.display = 'none';
                }
              }
            } else {
              box.style.opacity = '0';
            }
          }
        } else {
          const zoomTo = Number(beat.zoomTo != null ? beat.zoomTo : (beat.focusRect ? 1.24 : 1.32));
          const pushE = EASE.expoInOut(invLerp(0.28, 1.15, stageT));
          const fr = beat.focusRect;
          const maxZoom = fr ? Math.min(fw * 0.9 / Math.max(1, fr.w * rw), fh * 0.9 / Math.max(1, fr.h * rh)) : Infinity;
          const drift = beatDur > 4.5 ? 0.035 * invLerp(1.15, Math.max(1.5, beatDur - stageDelay), stageT) : 0;
          const zoom = Math.min(lerp(zoomFrom, zoomTo, pushE) + drift, maxZoom);
          const cx = fr ? fr.x + fr.w / 2 : (beat.focusX ?? 50) / 100;
          const cy = fr ? fr.y + fr.h / 2 : (beat.focusY ?? 45) / 100;
          const tx = offset(fw, rw * zoom, cx);
          const ty = offset(fh, rh * zoom, cy);
          canvas.style.width = `${rw}px`;
          canvas.style.height = `${rh}px`;
          canvas.style.transform = `translate3d(${tx}px, ${ty}px, 0) scale(${zoom})`;
          const fLeft = frame.offsetLeft + (frame.offsetParent && frame.offsetParent !== el ? frame.offsetParent.offsetLeft : 0);
          const fTop = frame.offsetTop + (frame.offsetParent && frame.offsetParent !== el ? frame.offsetParent.offsetTop : 0);
          el.__mediaBox = {
            left: fLeft + tx,
            top: fTop + ty,
            w: rw * zoom,
            h: rh * zoom,
            zoom,
            clip: { left: fLeft, top: fTop, right: fLeft + fw, bottom: fTop + fh },
          };
          if (box) {
            const pBox = clamp(spring(Math.max(0, stageT - 0.52), 'snappy'), 0, 1);
            box.style.opacity = String(pBox.toFixed(3));
            box.style.borderWidth = `${4 / zoom}px`;
            if (badge && fr) {
              const boxTopInFrame = ty + fr.y * rh * zoom;
              const boxBottomInFrame = ty + (fr.y + fr.h) * rh * zoom;
              if (boxTopInFrame >= 52) {
                badge.style.top = 'auto';
                badge.style.bottom = '100%';
                badge.style.left = '0';
                badge.style.right = 'auto';
                badge.style.transformOrigin = '0 100%';
                badge.style.transform = `translateY(${(-10 / zoom).toFixed(2)}px) scale(${1 / zoom})`;
              } else if (fh - boxBottomInFrame >= 52) {
                badge.style.top = '100%';
                badge.style.bottom = 'auto';
                badge.style.left = '0';
                badge.style.right = 'auto';
                badge.style.transformOrigin = '0 0';
                badge.style.transform = `translateY(${(10 / zoom).toFixed(2)}px) scale(${1 / zoom})`;
              } else {
                badge.style.top = `${(10 / zoom).toFixed(2)}px`;
                badge.style.bottom = 'auto';
                badge.style.left = 'auto';
                badge.style.right = `${(10 / zoom).toFixed(2)}px`;
                badge.style.transformOrigin = '100% 0';
                badge.style.transform = `scale(${1 / zoom})`;
              }
            }
          }
        }
      } else if (beat.kind === 'left-anchor') {
        const anc = el.querySelector('[data-role="la-anchor"]');
        const ttl = el.querySelector('[data-role="la-title"]');
        const pA = clamp(spring(Math.max(0, stageT - 0.02), 'snappy'), 0, 1);
        const pT = clamp(spring(Math.max(0, stageT - 0.14), 'smooth'), 0, 1);
        if (anc) {
          anc.style.opacity = String(pA.toFixed(3));
          anc.style.transform = `translate3d(${lerp(-34, 0, pA).toFixed(1)}px, 0, 0)`;
        }
        if (ttl) {
          ttl.style.opacity = String(pT.toFixed(3));
          ttl.style.transform = `translate3d(0, ${lerp(22, 0, pT).toFixed(1)}px, 0)`;
        }
        const pts = Array.isArray(beat.points) ? beat.points.slice(0, 3) : [];
        const hasExplicitAt = pts.some(pt => pt && (pt._resolvedLocalAt != null || pt.at != null));
        const triggers = pts.map((pt, pi) => {
          if (pt && pt._resolvedLocalAt != null && Number.isFinite(Number(pt._resolvedLocalAt))) {
            return Number(pt._resolvedLocalAt);
          }
          if (hasExplicitAt && pt && pt.at != null) {
            return Math.max(stageDelay, Number(pt.at));
          }
          return stageDelay + 0.30 + pi * 0.24;
        });
        let activeIdx = -1;
        if (hasExplicitAt) {
          triggers.forEach((trAt, pi) => {
            if (local >= trAt) activeIdx = pi;
          });
        }
        pts.forEach((_, pi) => {
          const row = el.querySelector(`[data-role="la-pt-${pi}"]`);
          const bar = el.querySelector(`[data-role="la-bar-${pi}"]`);
          if (!row) return;
          if (hasExplicitAt) {
            const p = clamp(spring(Math.max(0, local - triggers[pi]), 'snappy'), 0, 1);
            const isActive = pi === activeIdx;
            const op = p * (isActive || activeIdx < 0 ? 1.0 : 0.76);
            row.style.opacity = String(op.toFixed(3));
            row.style.transform = `translate3d(${lerp(42, isActive ? 8 : 0, p).toFixed(1)}px, 0, 0) scale(${isActive ? 1.015 : 1.0})`;
            if (bar) bar.style.background = isActive ? accent.hex : theme.inkMute;
          } else {
            const p = clamp(spring(Math.max(0, stageT - (0.30 + pi * 0.24)), 'snappy'), 0, 1);
            row.style.opacity = String(p.toFixed(3));
            row.style.transform = `translate3d(${lerp(42, 0, p).toFixed(1)}px, 0, 0)`;
          }
        });
      } else if (beat.kind === 'spotlight-list') {
        const items = Array.isArray(beat.items) ? beat.items.slice(0, 5) : [];
        const resolveSpotAt = it => (
          it && it._resolvedLocalAt != null && Number.isFinite(Number(it._resolvedLocalAt))
            ? Number(it._resolvedLocalAt)
            : (it && it.at != null && Number.isFinite(Number(it.at)) ? Number(it.at) : null)
        );
        const hasExplicitAt = items.some(it => resolveSpotAt(it) != null);
        let activeSlot = 0;
        if (hasExplicitAt) {
          items.forEach((it, ii) => {
            const trAt = resolveSpotAt(it);
            if (trAt != null && local >= trAt) activeSlot = ii;
          });
        } else {
          const usable = Math.max(0.6, beatDur - transDur * 0.65 - 0.35);
          activeSlot = items.length ? Math.min(items.length - 1, Math.floor((stageT / usable) * items.length)) : 0;
        }
        items.forEach((_, ii) => {
          const row = el.querySelector(`[data-role="spot-${ii}"]`);
          const idxEl = el.querySelector(`[data-role="spot-idx-${ii}"]`);
          const chipEl = el.querySelector(`[data-role="spot-chip-${ii}"]`);
          if (!row) return;
          const enter = clamp(spring(Math.max(0, stageT - ii * 0.10), 'snappy'), 0, 1);
          const isActive = ii === activeSlot;
          row.style.opacity = String((enter * (isActive ? 1.0 : 0.46)).toFixed(3));
          row.style.transform = `translate3d(${lerp(28, isActive ? 10 : 0, enter).toFixed(1)}px, 0, 0) scale(${isActive ? 1.02 : 0.99})`;
          if (idxEl) {
            idxEl.style.background = isActive ? accent.hex : theme.surfaceSoft;
            idxEl.style.color = isActive ? '#FFFFFF' : theme.inkSub;
          }
          if (chipEl) {
            chipEl.style.background = isActive ? accent.soft : theme.surfaceSoft;
            chipEl.style.color = isActive ? accent.hex : theme.inkSub;
          }
        });
      } else if (beat.kind === 'before-after') {
        const befEl = el.querySelector('[data-role="ba-before"]');
        const arrEl = el.querySelector('[data-role="ba-arrow"]');
        const aftEl = el.querySelector('[data-role="ba-after"]');
        const shim = el.querySelector('[data-role="ba-shimmer"]');
        const pB = clamp(spring(Math.max(0, stageT - 0.04), 'snappy'), 0, 1);
        const dimB = EASE.expoOut(invLerp(0.65, 1.05, stageT));
        const pArr = clamp(spring(Math.max(0, stageT - 0.48), 'snappy'), 0, 1);
        const pA = spring(Math.max(0, stageT - 0.65), 'bouncy');
        const shimU = invLerp(1.05, 1.70, stageT);
        if (befEl) {
          befEl.style.opacity = String((pB * lerp(1.0, 0.64, dimB)).toFixed(3));
          befEl.style.transform = `translate3d(0, ${lerp(26, 0, pB).toFixed(1)}px, 0)`;
        }
        if (arrEl) {
          arrEl.style.opacity = String(pArr.toFixed(3));
          arrEl.style.transform = `scale(${lerp(0.6, 1.0, pArr).toFixed(3)})`;
        }
        if (aftEl) {
          aftEl.style.opacity = String(clamp(pA * 1.7, 0, 1).toFixed(3));
          aftEl.style.transform = `translate3d(0, ${lerp(48, 0, pA).toFixed(1)}px, 0) scale(${lerp(0.93, 1.0, pA).toFixed(3)})`;
        }
        if (shim) {
          shim.style.transform = `translateX(${lerp(-130, 150, EASE.cubicOut(shimU)).toFixed(1)}%)`;
          shim.style.opacity = (shimU > 0.01 && shimU < 0.99) ? '1' : '0';
        }
      } else if (beat.kind === 'custom') {
        const hooks = global.__CUSTOM_BEATS__ || {};
        const fn = hooks[beat.id] || node.customUpdateFn;
        if (typeof fn === 'function') {
          const wtList = Array.isArray(beat._wordTimeline) ? beat._wordTimeline : [];
          const normKey = s => String(s == null ? '' : s).replace(/[\s，。！？：；、,.!?:;"'“”‘’（）()\[\]【】《》—…\-]+/g, '').toLowerCase();
          const wordAt = (keyword, fallbackSec) => {
            const fb = Number(fallbackSec != null ? fallbackSec : 0);
            const nk = normKey(keyword);
            if (!nk || !wtList.length) return fb;
            let acc = '';
            const starts = [];
            for (let wi = 0; wi < wtList.length; wi++) {
              const item = wtList[wi];
              const nm = item && item.norm ? String(item.norm) : normKey(item && item.text);
              if (!nm) continue;
              for (let ci = 0; ci < nm.length; ci++) starts.push(Number(item.startLocal || 0));
              acc += nm;
            }
            const pos = acc.indexOf(nk);
            return pos >= 0 && pos < starts.length ? starts[pos] : fb;
          };
          const wordProgress = (keyword, durSec, fallbackSec) => {
            const stAt = wordAt(keyword, fallbackSec);
            const d = Math.max(0.08, Number(durSec != null ? durSec : 0.42));
            return clamp((local - stAt) / d, 0, 1);
          };
          // 物理兜底的无限画布安全航拍原语：自动锁死黄金安全视窗（避开字幕与右下说话小人）、字号缩放护栏与五阶对数平滑飞行
          const focusWorld = (worldEl, waypoints, opts) => {
            if (!worldEl || !Array.isArray(waypoints) || !waypoints.length) return null;
            const o = opts || {};
            const hasAvNow = Boolean(avatarRig && !beat.bleed && !beat.hideAvatar && el.classList.contains('has-avatar-portrait'));
            const sLeft = Number(o.safeLeft != null ? o.safeLeft : spec.safeX);
            const sRight = Number(o.safeRight != null ? o.safeRight : (spec.width - spec.safeX));
            const sTop = Number(o.safeTop != null ? o.safeTop : spec.safeTop);
            const sBottom = Number(o.safeBottom != null ? o.safeBottom : (spec.height - (hasAvNow ? Math.max(padBottom, 344) : padBottom)));
            const safeW = Math.max(240, sRight - sLeft);
            const safeH = Math.max(240, sBottom - sTop);
            const safeCx = sLeft + safeW * 0.5;
            const safeCy = sTop + safeH * 0.5;
            const minZ = Number(o.minZoom != null ? o.minZoom : 0.50);
            const maxZ = Number(o.maxZoom != null ? o.maxZoom : 1.16);
            const defaultMoveDur = Math.max(0.18, Number(o.moveDur != null ? o.moveDur : 0.78));

            const allNodes = Array.from(worldEl.querySelectorAll('[data-node]'));
            const nodeMap = new Map();
            allNodes.forEach(nd => nodeMap.set(String(nd.getAttribute('data-node') || ''), nd));

            const measureWaypoint = (wp, wIdx) => {
              const rawTime = wp.word
                ? (wordAt(wp.word, wp.at != null ? wp.at : wIdx * 1.2) + Number(wp.offset || 0))
                : Number(wp.at != null ? wp.at : wIdx * 1.2);
              const ids = Array.isArray(wp.nodes) ? wp.nodes.map(String) : (wp.node ? [String(wp.node)] : []);
              let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
              if (wp.rect && typeof wp.rect === 'object') {
                x0 = Number(wp.rect.x || 0);
                y0 = Number(wp.rect.y || 0);
                x1 = x0 + Math.max(40, Number(wp.rect.w || 400));
                y1 = y0 + Math.max(40, Number(wp.rect.h || 300));
              } else {
                ids.forEach(id => {
                  const nd = nodeMap.get(id);
                  if (!nd) return;
                  const nl = nd.offsetLeft;
                  const nt = nd.offsetTop;
                  const nw = Math.max(20, nd.offsetWidth || 200);
                  const nh = Math.max(20, nd.offsetHeight || 120);
                  x0 = Math.min(x0, nl);
                  y0 = Math.min(y0, nt);
                  x1 = Math.max(x1, nl + nw);
                  y1 = Math.max(y1, nt + nh);
                });
              }
              if (!Number.isFinite(x0)) { x0 = 0; y0 = 0; x1 = safeW; y1 = safeH; }
              const bw = Math.max(40, x1 - x0);
              const bh = Math.max(40, y1 - y0);
              const fit = clamp(Number(wp.fit != null ? wp.fit : 0.88), 0.42, 0.95);
              // 硬上限 fitMaxZ 确保聚焦目标包围盒无论多大都 100% 装入安全视窗，绝不越界或撞小人
              const fitMaxZ = Math.min((safeW * 0.95) / bw, (safeH * 0.95) / bh);
              const desiredZ = clamp(Math.min((safeW * fit) / bw, (safeH * fit) / bh), minZ, maxZ);
              const zoom = Math.max(0.20, Math.min(fitMaxZ, desiredZ));
              return {
                time: Math.max(0, rawTime),
                moveDur: Math.max(0.16, Number(wp.moveDur != null ? wp.moveDur : defaultMoveDur)),
                cx: x0 + bw * 0.5,
                cy: y0 + bh * 0.5,
                zoom,
                ids,
              };
            };

            const resolved = waypoints.map(measureWaypoint).sort((a, b) => a.time - b.time);
            let activeIdx = 0;
            for (let i = 0; i < resolved.length; i++) {
              if (local >= resolved[i].time) activeIdx = i;
            }
            const curr = resolved[activeIdx];
            const prev = activeIdx > 0 ? resolved[activeIdx - 1] : curr;
            const u = activeIdx === 0 ? 1 : clamp((local - curr.time) / curr.moveDur, 0, 1);
            const s = u * u * u * (u * (u * 6 - 15) + 10);
            const curZoom = Math.exp(lerp(Math.log(Math.max(0.05, prev.zoom)), Math.log(Math.max(0.05, curr.zoom)), s));
            const curCx = lerp(prev.cx, curr.cx, s);
            const curCy = lerp(prev.cy, curr.cy, s);
            const tx = safeCx - curCx * curZoom;
            const ty = safeCy - curCy * curZoom;

            worldEl.style.transformOrigin = '0 0';
            worldEl.style.transform = `translate3d(${tx.toFixed(2)}px, ${ty.toFixed(2)}px, 0) scale(${curZoom.toFixed(4)})`;

            const activeSet = new Set(curr.ids);
            const prevSet = new Set(prev.ids);
            const isSettled = u >= 0.92;
            const dimOpacity = Number(o.dimOpacity != null ? o.dimOpacity : 0.34);
            const cullOut = o.cullOutOfSafe !== false;
            allNodes.forEach(nd => {
              const id = String(nd.getAttribute('data-node') || '');
              const inCurr = activeSet.size === 0 || activeSet.has(id);
              const inPrev = prevSet.size === 0 || prevSet.has(id);
              const inBoth = inCurr && inPrev;
              if (isSettled ? inCurr : inBoth) {
                nd.setAttribute('data-active-focus', '1');
                nd.removeAttribute('data-camera-transit');
              } else if (inCurr || inPrev) {
                nd.removeAttribute('data-active-focus');
                nd.setAttribute('data-camera-transit', '1');
              } else {
                nd.removeAttribute('data-active-focus');
                nd.removeAttribute('data-camera-transit');
              }
              let baseOp = 1.0;
              if (o.dimOthers !== false) {
                const targetOp = inCurr ? 1.0 : dimOpacity;
                const startOp = inPrev ? 1.0 : dimOpacity;
                baseOp = lerp(startOp, targetOp, s);
              }
              // 物理下限锁：凡当前投影越出安全视窗（会造成左右半截切字或下探压住字幕/小人）的节点，自动消隐不画出
              let edgeVis = 1.0;
              if (cullOut) {
                const nl = nd.offsetLeft;
                const nt = nd.offsetTop;
                const nw = Math.max(20, nd.offsetWidth || 200);
                const nh = Math.max(20, nd.offsetHeight || 120);
                const pLeft = tx + nl * curZoom;
                const pRight = tx + (nl + nw) * curZoom;
                const pTop = ty + nt * curZoom;
                const pBottom = ty + (nt + nh) * curZoom;
                const ovL = Math.max(0, (sLeft - 4) - pLeft);
                const ovR = Math.max(0, pRight - (sRight + 4));
                const ovT = Math.max(0, (sTop - 16) - pTop);
                const ovB = Math.max(0, pBottom - (sBottom + 4));
                const maxOv = Math.max(ovL, ovR, ovT, ovB);
                if (maxOv > 0) {
                  edgeVis = clamp(1 - maxOv / 10, 0, 1);
                }
              }
              const finalOp = baseOp * edgeVis;
              nd.style.opacity = finalOp.toFixed(3);
              nd.style.visibility = finalOp < 0.04 ? 'hidden' : 'visible';
            });
            return { tx, ty, zoom: curZoom, activeIdx, activeIds: curr.ids, safeBox: { left: sLeft, top: sTop, width: safeW, height: safeH } };
          };
          fn(node.inner, stageT, beat, {
            t, local, stageT, beatDur, spec, isPortrait, theme, skin: theme, accent, plan,
            EASE, spring, swiftSpring, clamp, lerp, invLerp, tickNumber,
            wordAt, wordProgress, focusWorld,
            mg: global.IPMotionGraphics || null,
            helpers: stageHelpers,
          });
        }
      }
      if (mc && typeof mc.updateBeatTitle === 'function') {
        mc.updateBeatTitle(el, { beat, local, stageT, stageDelay, beatDur, accent, helpers: stageHelpers });
      }
      if (node.annoInstance && typeof node.annoInstance.update === 'function') {
        node.annoInstance.update(stageT, local, beatDur, el.__mediaBox || null);
      }
      // 舞台级持续微动（默认关闭全局画布/图片持续放大，让卡片入场后稳重落位；仅保留重点字克制渐变流光，显式 ambientPush:true 才启用单层微推）
      if (!beat.staticLock && beatDur > 0.6) {
        const lifeU = clamp(local / Math.max(0.8, beatDur), 0, 1);
        const gradPos = (lifeU * 100).toFixed(1);
        node.el.querySelectorAll('.ks-grad-text').forEach(gt => {
          gt.style.backgroundPosition = `${gradPos}% 50%`;
        });
        const selfZoomKind = beat.kind === 'crop-callout' || beat.kind === 'media-zoom' || beat.kind === 'media-hero';
        if (beat.ambientPush === true && !selfZoomKind) {
          const camScale = lerp(1.0, 1.015, lifeU);
          node.inner.style.transform = `translate3d(0, 0, 0) scale(${camScale.toFixed(4)})`;
          node.inner.style.transformOrigin = '50% 48%';
        } else if (!selfZoomKind) {
          node.inner.style.transform = 'none';
        }
      }
    }

    function findActiveIndex(t) {
      for (let i = 0; i < beats.length; i++) {
        const b = beats[i];
        const isLast = i === beats.length - 1;
        if (t >= b.start && (isLast ? t <= b.end : t < b.end)) return i;
      }
      return Math.max(0, beats.length - 1);
    }

    function seek(seconds) {
      const t = clamp(Number(seconds) || 0, 0, duration);
      const currIdx = findActiveIndex(t);
      const currNode = beatNodes[currIdx];
      if (!currNode) return;

      const transDur = resolveTransitionDur(currNode.beat);
      const local = Math.max(0, t - currNode.beat.start);
      const inTransition = currIdx > 0 && transDur > 0 && local < transDur;
      const prevNode = inTransition ? beatNodes[currIdx - 1] : null;

      // 除当前拍与过渡期上一拍外，全部严格 display:none（0 鬼图层防字糊）
      for (let i = 0; i < beatNodes.length; i++) {
        if (i !== currIdx && (!prevNode || i !== currIdx - 1)) {
          beatNodes[i].el.style.display = 'none';
        }
      }

      if (inTransition && prevNode) {
        prevNode.el.style.display = 'flex';
        currNode.el.style.display = 'flex';
        const trType = currNode.beat.transition || currNode.beat.carry || 'ribbon-slide';
        const pair = computeTransitionPair(trType, local, transDur, spec, currNode.beat.transitionOpts || {});
        applySectionTransform(prevNode.el, pair.prev, null);
        applySectionTransform(currNode.el, pair.curr, null);
        updateBeatInternals(prevNode, prevNode.beat.end - 0.001, 0, 0, currIdx - 1 === 0);
        updateBeatInternals(currNode, t, pair.curr.lagX || 0, pair.curr.lagY || 0, false);
      } else {
        currNode.el.style.display = 'flex';
        // 第 1 拍入场给一个干净利落的大字弹簧落位；其他拍过渡完即 1.0x 满幅锐利稳态
        let entryCfg = { tx: 0, ty: 0, scale: 1, opacity: 1, blur: 0, clip: 'none', z: 2 };
        if (currIdx === 0 && local < 0.45) {
          const p = swiftSpring(local, 0.44, 0.10);
          entryCfg.scale = lerp(1.16, 1.0, p);
          entryCfg.opacity = clamp(local / 0.16, 0, 1);
        }
        const shake = currNode.beat.shake ? impactShake(local - transDur, currNode.beat.shake) : null;
        applySectionTransform(currNode.el, entryCfg, shake);
        updateBeatInternals(currNode, t, 0, 0, currIdx === 0);
      }

      rootEl.style.backgroundColor = currNode.theme.ground;
      rootEl.style.backgroundImage = (currNode.theme.groundPattern && currNode.theme.groundPattern !== 'none') ? currNode.theme.groundPattern : 'none';
      if (currNode.theme.groundPatternSize) rootEl.style.backgroundSize = currNode.theme.groundPatternSize;
      const activeSubStyle = currNode.beat.subtitleStyle || plan.subtitleStyle || currNode.theme.defaultSubtitleStyle || 'classic';
      if (activeSubStyle === 'cinema') {
        subPill.classList.remove('ks-sub-soft');
        subPill.classList.add('ks-sub-cinema');
        const isLightPlain = currNode.theme.mode === 'light'
          && !currNode.beat.bleed
          && !(currNode.plugin && currNode.plugin.fullBleed);
        subPill.style.background = 'transparent';
        subPill.style.color = isLightPlain ? currNode.theme.ink : '#FFFFFF';
        subPill.style.border = 'none';
        subPill.style.boxShadow = 'none';
        subPill.style.fontWeight = '800';
        subPill.style.textShadow = isLightPlain
          ? '0 1px 0 rgba(255, 255, 255, 0.96), 0 4px 18px rgba(255, 255, 255, 0.92)'
          : '0 2px 6px rgba(0, 0, 0, 0.94), 0 0 22px rgba(0, 0, 0, 0.82), 0 1px 0 #000000';
      } else if (activeSubStyle === 'soft') {
        subPill.classList.remove('ks-sub-cinema');
        subPill.classList.add('ks-sub-soft');
        const isDarkSkin = currNode.theme.mode === 'dark';
        subPill.style.background = isDarkSkin ? 'rgba(24, 31, 42, 0.72)' : 'rgba(255, 255, 255, 0.78)';
        subPill.style.color = currNode.theme.ink;
        subPill.style.border = isDarkSkin ? '1px solid rgba(255, 255, 255, 0.14)' : '1px solid rgba(15, 23, 42, 0.10)';
        subPill.style.boxShadow = isDarkSkin ? '0 8px 24px rgba(0, 0, 0, 0.28)' : '0 8px 24px rgba(15, 23, 42, 0.08)';
        subPill.style.fontWeight = '';
        subPill.style.textShadow = 'none';
      } else {
        subPill.classList.remove('ks-sub-soft', 'ks-sub-cinema');
        subPill.style.background = currNode.theme.subBg;
        subPill.style.color = currNode.theme.subText;
        subPill.style.border = currNode.theme.subBorder || 'none';
        subPill.style.boxShadow = '0 12px 32px rgba(0, 0, 0, 0.24)';
        subPill.style.fontWeight = '';
        subPill.style.textShadow = 'none';
      }

      const sub = subtitles.find(s => t >= s.start && t < s.end && !s.hide_sub);
      if (sub && sub.text && !plan.hideSubtitleBar) {
        subPill.textContent = sub.text;
        subWrap.style.display = 'flex';
      } else {
        subWrap.style.display = 'none';
      }

      const forceHideAvatar = Boolean(currNode.beat.bleed || (currNode.plugin && currNode.plugin.fullBleed));
      if (avatarRig && !forceHideAvatar) {
        avatarRig.seek(t);
        const bubbleText = currNode.beat.mascotBubble;
        if (bubbleText && avatarRig.isVisible()) {
          const avR = avatarRig.getDockRect();
          const bDelay = Number(currNode.beat.mascotBubbleAt != null ? currNode.beat.mascotBubbleAt : 0.32);
          const bp = clamp(spring(Math.max(0, local - bDelay), 'bouncy'), 0, 1);
          mascotBubbleEl.textContent = String(bubbleText);
          mascotBubbleEl.style.background = currNode.theme.mascotBubbleBg || currNode.accent.hex;
          mascotBubbleEl.style.color = currNode.theme.mascotBubbleText || '#FFFFFF';
          if (avR.left < spec.width * 0.5) {
            mascotBubbleEl.style.left = `${Math.max(18, avR.left + 4)}px`;
            mascotBubbleEl.style.right = 'auto';
          } else {
            mascotBubbleEl.style.right = `${Math.max(18, spec.width - avR.right + 4)}px`;
            mascotBubbleEl.style.left = 'auto';
          }
          mascotBubbleEl.style.bottom = `${Math.max(120, spec.height - avR.top + 8)}px`;
          mascotBubbleEl.style.display = bp > 0.02 ? 'block' : 'none';
          mascotBubbleEl.style.opacity = String(clamp(bp * 1.4, 0, 1).toFixed(3));
          mascotBubbleEl.style.transform = `scale(${lerp(0.62, 1.0, bp).toFixed(3)})`;
        } else {
          mascotBubbleEl.style.display = 'none';
        }
      } else {
        if (avatarRig) {
          const avDock = rootEl.querySelector('#avatar-dock');
          if (avDock) avDock.style.display = 'none';
        }
        mascotBubbleEl.style.display = 'none';
      }
    }

    function rectsOverlap(a, b, pad) {
      const p = pad || 0;
      const ox = Math.min(a.right, b.right) - Math.max(a.left, b.left);
      const oy = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
      return ox > p && oy > p ? { ox: Math.round(ox), oy: Math.round(oy) } : null;
    }

    // 切页只有平移、等比缩放与三种凸遮罩。用同一块屏幕交区判断露出和完全遮挡。
    function intersect(a, b) {
      const left = Math.max(a.left, b.left), right = Math.min(a.right, b.right);
      const top = Math.max(a.top, b.top), bottom = Math.min(a.bottom, b.bottom);
      return right > left && bottom > top ? { left, right, top, bottom } : null;
    }

    function layerRegion(el) {
      const rect = el.getBoundingClientRect();
      const clip = el.style.clipPath;
      if (clip.startsWith('circle(')) {
        const [radius, x, y] = clip.match(/[+-]?[\d.]+/g).map(Number);
        return {rect, circle: {x: rect.left + rect.width * x / 100, y: rect.top + rect.height * y / 100,
          r: Math.hypot(rect.width, rect.height) / Math.SQRT2 * radius / 100}};
      }
      if (clip.startsWith('inset(')) {
        const [top, right = top, bottom = top, left = right] = clip.match(/[+-]?[\d.]+/g).map(Number);
        return {rect: {left: rect.left + rect.width * left / 100, top: rect.top + rect.height * top / 100,
          right: rect.right - rect.width * right / 100, bottom: rect.bottom - rect.height * bottom / 100}};
      }
      return {rect};
    }

    function visiblePart(rect, region, cover) {
      const area = intersect(rect, region.rect);
      if (!area) return null;
      const c = region.circle;
      if (c && Math.hypot(clamp(c.x, area.left, area.right) - c.x, clamp(c.y, area.top, area.bottom) - c.y) >= c.r) return null;
      if (cover) {
        const r = cover.rect, k = cover.circle;
        const within = area.left >= r.left && area.right <= r.right && area.top >= r.top && area.bottom <= r.bottom;
        if (within && (!k || Math.hypot(Math.max(k.x - area.left, area.right - k.x),
          Math.max(k.y - area.top, area.bottom - k.y)) <= k.r)) return null;
      }
      return area;
    }

    function inspect(seconds) {
      seek(seconds);
      const warnings = [];
      const currIdx = findActiveIndex(clamp(Number(seconds) || 0, 0, duration));
      const activeNode = beatNodes[currIdx];
      if (!activeNode) {
        return { time: seconds, beatId: null, checkedNodes: 0, avatarVisible: false, warnings: ['当前时间无激活镜头'] };
      }

      const transDur = resolveTransitionDur(activeNode.beat);
      const local = Math.max(0, Number(seconds) - activeNode.beat.start);
      const forceNoAv = Boolean(activeNode.beat.bleed || activeNode.beat.hideAvatar || (activeNode.plugin && activeNode.plugin.fullBleed));
      const avatarVisible = Boolean(avatarRig && !forceNoAv && avatarRig.isVisible());
      const avRect = avatarVisible ? avatarRig.getDockRect() : null;
      let checkedNodes = 0;

      const transition = currIdx > 0 && transDur > 0 && local < transDur;
      const screen = {left: 0, top: 0, right: spec.width, bottom: spec.height};
      const front = layerRegion(activeNode.el);
      const bg = getComputedStyle(activeNode.el).backgroundColor;
      const opaque = Number(activeNode.el.style.opacity) === 1 && bg.startsWith('rgb(');
      for (const layer of transition ? [beatNodes[currIdx - 1], activeNode] : [activeNode]) {
        if (Number(layer.el.style.opacity) < 0.15) continue;
        const old = layer !== activeNode;
        const region = old ? layerRegion(layer.el) : front;
        const cover = old && opaque ? front : null;
        if (!visiblePart(screen, region, cover)) continue;
        for (const img of layer.el.querySelectorAll('img[src]')) {
          if (!img.getAttribute('src') || !img.checkVisibility({opacityProperty: true, visibilityProperty: true})) continue;
          if (!img.complete || img.naturalWidth === 0) {
            const bounds = img.getBoundingClientRect();
            const area = bounds.width && bounds.height ? intersect(bounds, screen) : screen;
            if (area && visiblePart(area, region, cover)) warnings.push(`素材解码失败或空白：${img.getAttribute('src')}`);
          }
        }
        const beatPadBottom = activeNode.el.classList.contains('has-avatar-portrait')
          ? Math.max(padBottom, 344)
          : padBottom;
        const safeBottomY = spec.height - beatPadBottom;
        const usableH = safeBottomY - spec.safeTop;
        let minTop = Infinity;
        let maxBottom = -Infinity;
        const pluginSel = layer.plugin && layer.plugin.inspectSelector ? `, ${layer.plugin.inspectSelector}` : '';
        let targets;
        if (layer.beat.kind === 'custom') {
          if (layer.beat.fullStage) {
            // 严查所有标记了 data-safe-check 的前景块，以及无限画布中所有当前仍可见的 [data-node]（含非焦点余光节点，杜绝压小人/切边免检盲区）
            const explicitTargets = Array.from(layer.inner.querySelectorAll('[data-safe-check="1"], [data-node]'));
            targets = explicitTargets.length
              ? explicitTargets
              : Array.from(layer.inner.children).filter(ch => ch.getAttribute('data-bg-layer') !== '1');
          } else {
            targets = Array.from(layer.inner.children);
          }
        } else {
          targets = Array.from(layer.el.querySelectorAll(
            `.ks-hero-line, .ks-panel, .ks-metrics, .ks-steps, .ks-media-stage, .ks-compare, .ks-fan-wrap, .ks-media-caption, .ks-fullbleed-content, .ks-crop-stage, .ks-left-stage, .ks-spot-stage, .ks-ba-stage, .ks-pool-root${pluginSel}`
          ));
        }
        targets.forEach(node => {
          const rect = node.getBoundingClientRect();
          if (rect.width < 1 || rect.height < 1) return;
          if (!node.checkVisibility({opacityProperty: true, visibilityProperty: true})) return;
          const compOp = parseFloat(getComputedStyle(node).opacity || '1');
          if (Number.isFinite(compOp) && compOp < 0.05) return;
          const onscreen = intersect(rect, screen);
          if (transition && !(onscreen && visiblePart(onscreen, region, cover))) return;
          checkedNodes += 1;
          const overlap = avRect && onscreen && intersect(onscreen, avRect);
          if (overlap && visiblePart(overlap, region, cover)) {
            const ov = rectsOverlap(overlap, avRect, 8);
            if (ov) warnings.push(`小人挂件压住主内容(重叠 ${ov.ox}x${ov.oy}px)`);
          }
          if (!transition && subWrap.style.display !== 'none') {
            const hitSub = rectsOverlap(rect, subPill.getBoundingClientRect(), 6);
            if (hitSub) warnings.push(`主内容压住底部字幕(重叠 ${hitSub.ox}x${hitSub.oy}px)`);
          }
          if (transition) return;
          minTop = Math.min(minTop, rect.top);
          maxBottom = Math.max(maxBottom, rect.bottom);
          const isFullBleed = Boolean((layer.plugin && layer.plugin.fullBleed) || layer.beat.bleed);
          if (!isFullBleed && rect.left < spec.safeX - 8) warnings.push(`左越安全区(${Math.round(rect.left)}px < ${spec.safeX}px)`);
          if (!isFullBleed && rect.right > spec.width - spec.safeX + 8) warnings.push(`右越安全区(${Math.round(rect.right)}px > ${spec.width - spec.safeX}px)`);
          if (!isFullBleed && rect.top < spec.safeTop - 22) warnings.push(`上越安全区(${Math.round(rect.top)}px < ${spec.safeTop}px)`);
          if (!isFullBleed && rect.bottom > safeBottomY + 10) warnings.push(`下探安全底线(${Math.round(rect.bottom)}px > ${safeBottomY}px)`);
        });
        // bleed: true / cinemaStage / fullStage 前景叠字单独校验安全区与字幕碰撞（仅豁免背景媒体四边出血）
        if (!transition && Boolean(layer.beat.bleed || layer.beat.cinemaStage || layer.beat.fullStage || (layer.plugin && layer.plugin.fullBleed))) {
          layer.el.querySelectorAll('[data-bleed-caption="1"]').forEach(capNode => {
            if (!capNode.checkVisibility({opacityProperty: true, visibilityProperty: true})) return;
            const cRect = capNode.getBoundingClientRect();
            if (cRect.width < 2 || cRect.height < 2) return;
            if (cRect.left < spec.safeX - 8) warnings.push(`出血拍前景字左越安全区(${Math.round(cRect.left)}px < ${spec.safeX}px)`);
            if (cRect.right > spec.width - spec.safeX + 8) warnings.push(`出血拍前景字右越安全区(${Math.round(cRect.right)}px > ${spec.width - spec.safeX}px)`);
            if (cRect.top < spec.safeTop - 22) warnings.push(`出血拍前景字上越安全区(${Math.round(cRect.top)}px < ${spec.safeTop}px)`);
            if (subWrap.style.display !== 'none') {
              const hitSub = rectsOverlap(cRect, subPill.getBoundingClientRect(), 6);
              if (hitSub) warnings.push(`出血拍前景字压住底部字幕(重叠 ${hitSub.ox}x${hitSub.oy}px)`);
            }
          });
        }
        // 动态标注层与小人气泡运行态越界/碰撞检测（排除全屏透明 SVG 容器，消灭假绿灯）
        if (!transition) {
          const overlays = Array.from(layer.el.querySelectorAll('.ks-anno-layer > div, .ks-mascot-bubble'));
          overlays.forEach(ovNode => {
            if (!ovNode.checkVisibility({opacityProperty: true, visibilityProperty: true})) return;
            const oRect = ovNode.getBoundingClientRect();
            if (oRect.width < 2 || oRect.height < 2) return;
            if (oRect.left < 16 || oRect.right > spec.width - 16 || oRect.top < 16 || oRect.bottom > spec.height - 16) {
              warnings.push(`标注/气泡越出画幅(${Math.round(oRect.left)},${Math.round(oRect.top)}-${Math.round(oRect.right)},${Math.round(oRect.bottom)})`);
            }
            if (avRect && !ovNode.classList.contains('ks-mascot-bubble')) {
              const hitAv = rectsOverlap(oRect, avRect, 8);
              if (hitAv) warnings.push(`动态标注压住小人挂件(重叠 ${hitAv.ox}x${hitAv.oy}px)`);
            }
            if (subWrap.style.display !== 'none') {
              const hitSub = rectsOverlap(oRect, subPill.getBoundingClientRect(), 6);
              if (hitSub) warnings.push(`标注/气泡压住底部字幕(重叠 ${hitSub.ox}x${hitSub.oy}px)`);
            }
          });
        }
        // 3:4 竖屏上下空洞与过满检测（排除纯大字呼吸镜、满幅大图、bleed:true 与插件显式豁免的发布会留白章）
        const exemptKinds = new Set(['inline-switch', 'media-hero', 'seal', 'custom']);
        const pluginExempt = Boolean((activeNode.plugin && activeNode.plugin.exemptEmptyCheck) || activeNode.beat.bleed || activeNode.beat.cinemaStage || activeNode.beat.fullStage);
        if (!transition && isPortrait && !exemptKinds.has(activeNode.beat.kind) && !pluginExempt && minTop < maxBottom && usableH > 0) {
          const fillRatio = (maxBottom - minTop) / usableH;
          const topGap = Math.round(minTop - spec.safeTop);
          const bottomGap = Math.round(safeBottomY - maxBottom);
          const minFill = Number((global.IPVideoSkins && global.IPVideoSkins.CRAFT_TOKENS && global.IPVideoSkins.CRAFT_TOKENS.minFillRatioPortrait) || 0.62);
          const maxFill = Number((global.IPVideoSkins && global.IPVideoSkins.CRAFT_TOKENS && global.IPVideoSkins.CRAFT_TOKENS.maxFillRatioPortrait) || 0.94);
          if (fillRatio < minFill && (topGap > 220 || bottomGap > 220)) {
            warnings.push(`3:4 上下空洞过大(纵向填充仅 ${Math.round(fillRatio * 100)}% < ${Math.round(minFill * 100)}%, 上空 ${topGap}px / 下空 ${bottomGap}px)`);
          } else if (fillRatio > Math.max(0.95, maxFill + 0.09)) {
            warnings.push(`3:4 纵向过满无呼吸感(纵向填充 ${Math.round(fillRatio * 100)}%)`);
          }
        }
      }

      if (avRect && subWrap.style.display !== 'none') {
        const ov = rectsOverlap(subPill.getBoundingClientRect(), avRect, 6);
        if (ov) warnings.push(`小人挂件压住底部字幕(重叠 ${ov.ox}x${ov.oy}px)`);
      }
      const texts = activeNode.el.querySelectorAll('.ks-hero-line, .ks-ui-title, .ks-ui-desc, .ks-step-title, .ks-step-desc, .ks-metric-k, .ks-media-headline, .ks-compare-head, .ks-crop-title, .ks-left-title, .ks-spot-title, .ks-ba-quote');
      texts.forEach(node => {
        const fs = parseFloat(getComputedStyle(node).fontSize || '0');
        if (fs > 0 && fs < 22) warnings.push(`字号低于底线(${fs.toFixed(1)}px)`);
      });
      // 五池与 custom 内部所有可读文本防蚂蚁字校验（< 17px 拦截）
      activeNode.el.querySelectorAll('.ks-pool-root div, .ks-pool-root span, .ks-pool-root p, .ks-pool-root li').forEach(node => {
        if (node.children.length > 0) return;
        const txt = (node.textContent || '').trim();
        if (txt.length < 2) return;
        if (!node.checkVisibility({opacityProperty: true, visibilityProperty: true})) return;
        const fs = parseFloat(getComputedStyle(node).fontSize || '0');
        if (fs > 0 && fs < 17) warnings.push(`五池/组件出现蚂蚁字(${fs.toFixed(1)}px: "${txt.slice(0, 12)}")`);
      });

      // 全舞台可见文本脏词（独立 NaN / undefined / [object Object]）硬阻断（含 .ks-metric-v、标题、卡片、五池、custom、标注、字幕与小人气泡）
      const dirtyTokenRe = /(?:^|[^A-Za-z])(NaN|undefined)(?:$|[^A-Za-z])|\[object Object\]/;
      const checkDirtyNode = node => {
        if (!node || (node.children && node.children.length > 0)) return;
        const txt = (node.textContent || '').trim();
        if (!txt) return;
        const m = txt.match(dirtyTokenRe);
        if (!m) return;
        if (typeof node.checkVisibility === 'function' && !node.checkVisibility({ opacityProperty: true, visibilityProperty: true })) {
          return;
        }
        const cs = getComputedStyle(node);
        if (cs.display === 'none' || cs.visibility === 'hidden' || parseFloat(cs.opacity || '1') <= 0.01) return;
        const badWord = m[1] || '[object Object]';
        warnings.push(`画面出现异常渲染脏词 ${badWord}("${txt.slice(0, 24)}")`);
      };
      activeNode.el.querySelectorAll('*').forEach(checkDirtyNode);
      if (subWrap.style.display !== 'none') checkDirtyNode(subPill);
      if (mascotBubbleEl.style.display !== 'none') checkDirtyNode(mascotBubbleEl);

      return {
        time: Number(seconds),
        beatId: activeNode.beat.id || null,
        checkedNodes,
        avatarVisible,
        warnings: Array.from(new Set(warnings)),
      };
    }

    function motion(t0, t1) {
      let maxPx = 0;
      for (let i = 0; i < beats.length; i++) {
        const b = beats[i];
        const transDur = resolveTransitionDur(b);
        const trType = resolveTransitionType(b);
        if (i > 0 && transDur > 0 && trType !== 'dissolve' && trType !== 'cut' && trType !== 'none' && t0 <= b.start + transDur && t1 >= b.start) {
          maxPx = Math.max(maxPx, 62);
        }
        if (b.kind === 'media-zoom' || b.kind === 'multi-media' || b.kind === 'crop-callout') {
          if (t0 <= b.start + 1.4 && t1 >= b.start + 0.1) maxPx = Math.max(maxPx, 28);
          if (b.kind === 'media-zoom' && (b.end - b.start) > 4.5 && t0 <= b.end && t1 >= b.start) {
            maxPx = Math.max(maxPx, 8);
          }
          if (b.kind === 'crop-callout' && Array.isArray(b.focusSteps)) {
            b.focusSteps.forEach((st, idx) => {
              if (!st || idx === 0) return;
              const rawStAt = st._resolvedLocalAt != null ? st._resolvedLocalAt : st.at;
              const stAt = b.start + Number(rawStAt || 0);
              if (t0 <= stAt + 0.72 && t1 >= stAt) maxPx = Math.max(maxPx, 24);
            });
          }
        } else if (b.kind === 'video-clip') {
          if (t0 <= b.end && t1 >= b.start) {
            maxPx = Math.max(maxPx, 18);
          }
        } else if (KIND_REGISTRY.has(b.kind) || b.kind === 'custom') {
          // 补齐 A/B/C/D/E 五池与 custom-snippets 入场段及 1.25s 后子项卡点位移感知（激活 180° 快门动态模糊）
          if (t0 <= b.start + 1.25 && t1 >= b.start + 0.05) {
            maxPx = Math.max(maxPx, 26);
          }
        }
        // 遍历拍内分步触发子项与相机推镜关键帧，恢复 1.25s 后的 180° 快门模糊
        const subCollections = [b.steps, b.cards, b.items, b.points, b.annotations, b.camera, b.focusSteps, b.switches];
        for (let ci = 0; ci < subCollections.length; ci++) {
          const arr = subCollections[ci];
          if (!Array.isArray(arr)) continue;
          for (let si = 0; si < arr.length; si++) {
            const it = arr[si];
            if (!it || typeof it !== 'object') continue;
            const rawAt = it._resolvedLocalAt != null ? it._resolvedLocalAt : it.at;
            if (rawAt == null || !Number.isFinite(Number(rawAt))) continue;
            const absAt = b.start + Number(rawAt);
            if (t0 <= absAt + 0.34 && t1 >= absAt) {
              maxPx = Math.max(maxPx, 24);
            }
          }
        }
      }
      return Number(maxPx.toFixed(2));
    }

    global.__seek = seek;
    global.__motion = motion;
    global.__inspect = inspect;
    seek(0);

    return { seek, motion, inspect, duration, spec };
  }

  const api = {
    ASPECT_SPECS,
    THEMES,
    ACCENTS,
    VALID_TRANSITIONS,
    EASE,
    swiftSpring,
    spring,
    impactShake,
    defocusWave,
    pressFill,
    tickNumber,
    computeTransitionPair,
    registerKind,
    listRegisteredKinds,
    renderGradientText,
    renderTitleLines,
    renderBarPill,
    getSkinTitleFont,
    resolveCardElevation,
    getCardStyle,
    accelStagger,
    mountStage,
  };

  if (global) global.IPKeynoteStage = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
