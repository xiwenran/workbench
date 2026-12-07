/**
 * ip-material-video 独立原创：数据驱动一镜到底高定 UI 舞台引擎（onetake_stage.js v2）
 * 100% 自有数学与前端实现（商用安全），原生支持 3:4（1080x1440）与 16:9（1920x1080）。
 *
 * 视觉铁律（v2 精修）：
 *   1. 清透极净 Apple Keynote 高反差配色（极净冷白 #F5F6F8 / 纯粹曜石黑 #07080B），零大面积绿/蓝/橙浑沉底光；
 *   2. 零实线外框、零顶部横条、零每镜小角标眉标，靠无框排印、明暗面差与柔和弥散投影拉开层次；
 *   3. 重点大字/大数字永远在最上方 C 位，解释说明文字放重点下方；
 *   4. 大跨度穿镜缩放（0.55x ↔ 2.45x）与实景/界面高清图片大比例推镜（1.0x → 1.65x）。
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

  // 清透极净苹果双色系：支持整片按拍在「极净纯白」与「曜石纯黑」之间高反差切换
  const THEMES = {
    light: {
      ground: '#F5F6F8',
      surface: '#FFFFFF',
      surfaceSoft: '#EBEEF3',
      shadow: '0 32px 80px rgba(15, 23, 42, 0.08), 0 4px 16px rgba(15, 23, 42, 0.04)',
      ink: '#0B0D12',
      inkSub: '#525B6B',
      inkMute: '#7B8596',
      subBg: 'rgba(15, 17, 23, 0.86)',
      subText: '#FFFFFF',
    },
    dark: {
      ground: '#07080B',
      surface: '#13151C',
      surfaceSoft: 'rgba(255, 255, 255, 0.08)',
      shadow: '0 40px 100px rgba(0, 0, 0, 0.65)',
      ink: '#F8FAFC',
      inkSub: '#A1AAB8',
      inkMute: '#6E7889',
      subBg: 'rgba(24, 27, 36, 0.86)',
      subText: '#F8FAFC',
    },
  };

  // 克制高质感点缀色（只作小面积高光，绝不铺满背景）
  const ACCENTS = {
    appleBlue: { hex: '#0071E3', soft: 'rgba(0, 113, 227, 0.14)', glow: 'rgba(0, 113, 227, 0.28)' },
    ink: { hex: '#111318', soft: 'rgba(17, 19, 24, 0.09)', glow: 'rgba(17, 19, 24, 0.18)' },
    silver: { hex: '#E2E8F0', soft: 'rgba(226, 232, 240, 0.14)', glow: 'rgba(226, 232, 240, 0.24)' },
    emerald: { hex: '#10B981', soft: 'rgba(16, 185, 129, 0.14)', glow: 'rgba(16, 185, 129, 0.24)' },
  };

  const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
  const lerp = (a, b, t) => a + (b - a) * t;
  const invLerp = (a, b, v) => (Math.abs(b - a) < 1e-9 ? (v >= b ? 1 : 0) : clamp((v - a) / (b - a), 0, 1));

  const EASE = {
    linear: t => clamp(t, 0, 1),
    sineInOut: t => {
      const u = clamp(t, 0, 1);
      return 0.5 - 0.5 * Math.cos(Math.PI * u);
    },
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
    cubicOut: t => {
      const u = clamp(t, 0, 1);
      return 1 - Math.pow(1 - u, 3);
    },
  };

  const SPRING_PRESETS = {
    snappy: { k: 340, c: 27, m: 1.0 },
    smooth: { k: 200, c: 25, m: 1.0 },
    bouncy: { k: 280, c: 19, m: 1.0 },
    settle: { k: 160, c: 24, m: 1.0 },
  };

  function spring(dt, preset) {
    if (dt <= 0) return 0;
    const cfg = typeof preset === 'string' ? (SPRING_PRESETS[preset] || SPRING_PRESETS.smooth) : Object.assign({}, SPRING_PRESETS.smooth, preset || {});
    const w0 = Math.sqrt(cfg.k / cfg.m);
    const zeta = cfg.c / (2 * Math.sqrt(cfg.k * cfg.m));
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

  function impactShake(dt, ampPx, freqHz, decayRate) {
    if (dt <= 0 || dt > 0.55) return { dx: 0, dy: 0 };
    const amp = (ampPx == null ? 5.0 : ampPx) * Math.exp(-(decayRate || 12) * dt);
    const w = 2 * Math.PI * (freqHz || 15);
    return {
      dx: amp * 0.4 * Math.sin(w * dt + 0.5),
      dy: amp * Math.sin(w * dt),
    };
  }

  function defocusWave(progress, maxBlurPx) {
    const u = clamp(progress, 0, 1);
    if (u <= 0.02 || u >= 0.98) return 0;
    return Number((Math.sin(u * Math.PI) * (maxBlurPx == null ? 6.5 : maxBlurPx)).toFixed(2));
  }

  // 4 种大跨度一镜到底承接原语（视觉冲击力显著加强）
  function morphRect(fromRect, toRect, elapsed, opts) {
    const cfg = Object.assign({ preset: 'smooth', duration: 0.50, maxBlurPx: 5.5 }, opts || {});
    const p = spring(elapsed, cfg.preset);
    const u = clamp(elapsed / Math.max(0.08, cfg.duration), 0, 1);
    return {
      rect: {
        x: lerp(fromRect.x, toRect.x, p),
        y: lerp(fromRect.y, toRect.y, p),
        w: Math.max(1, lerp(fromRect.w, toRect.w, p)),
        h: Math.max(1, lerp(fromRect.h, toRect.h, p)),
        radius: Math.max(0, lerp(fromRect.radius || 24, toRect.radius || 28, clamp(p, 0, 1))),
      },
      blurPx: defocusWave(u, cfg.maxBlurPx),
      oldOpacity: Number(clamp(1 - u / 0.28, 0, 1).toFixed(3)),
      newOpacity: Number(clamp((u - 0.42) / 0.36, 0, 1).toFixed(3)),
      progress: u,
    };
  }

  function zoomThrough(elapsed, duration, maxScale) {
    const u = clamp(elapsed / Math.max(0.1, duration || 0.48), 0, 1);
    const e = EASE.expoInOut(u);
    return {
      outScale: lerp(1, maxScale || 2.45, e),
      outOpacity: Number(clamp(1 - u / 0.55, 0, 1).toFixed(3)),
      inScale: lerp(0.56, 1.0, EASE.expoOut(clamp((u - 0.14) / 0.86, 0, 1))),
      inOpacity: Number(clamp((u - 0.12) / 0.36, 0, 1).toFixed(3)),
      blurPx: defocusWave(u, 6.5),
      progress: u,
    };
  }

  function irisReveal(elapsed, duration) {
    const u = clamp(elapsed / Math.max(0.1, duration || 0.52), 0, 1);
    const e = EASE.expoOut(u);
    return {
      scale: lerp(0.42, 1.0, e),
      radiusPct: lerp(46, 0, clamp(u * 1.45, 0, 1)),
      opacity: Number(clamp(u / 0.30, 0, 1).toFixed(3)),
      blurPx: defocusWave(u, 5.5),
      progress: u,
    };
  }

  function gatherSeal(elapsed, duration) {
    const u = clamp(elapsed / Math.max(0.1, duration || 0.56), 0, 1);
    const e = EASE.expoOut(u);
    return {
      offsetY: lerp(64, 0, e),
      spread: lerp(1.42, 1.0, e),
      opacity: Number(clamp(u / 0.38, 0, 1).toFixed(3)),
      blurPx: defocusWave(u, 5.0),
      progress: u,
    };
  }

  function pressFill(elapsed, duration) {
    const u = clamp(elapsed / Math.max(0.08, duration || 0.36), 0, 1);
    const fill = EASE.expoOut(u);
    const pressScale = u < 0.25 ? lerp(1.0, 0.92, u / 0.25) : lerp(0.92, 1.0, EASE.expoOut((u - 0.25) / 0.75));
    const rippleScale = lerp(0.6, 1.9, EASE.cubicOut(u));
    const rippleOpacity = Number((Math.sin(u * Math.PI) * 0.45).toFixed(3));
    return { fill, pressScale, rippleScale, rippleOpacity, progress: u };
  }

  function tickNumber(target, elapsed, opts) {
    const cfg = Object.assign({ startRatio: 0.86, duration: 0.56, decimals: 0 }, opts || {});
    const startVal = cfg.from != null ? cfg.from : target * cfg.startRatio;
    const u = clamp(elapsed / Math.max(0.08, cfg.duration), 0, 1);
    const val = lerp(startVal, target, EASE.expoOut(u));
    return cfg.decimals > 0 ? Number(val.toFixed(cfg.decimals)) : Math.round(val);
  }

  function createDirectorCamera(keyframes, opts) {
    if (!Array.isArray(keyframes) || !keyframes.length) {
      throw new TypeError('createDirectorCamera 需要至少 1 个关键帧');
    }
    const cfg = Object.assign({ floatAmpPx: 0, floatHz: 0.25 }, opts || {});
    const frames = keyframes.map((k, idx) => {
      if (idx > 0 && k.time <= keyframes[idx - 1].time) {
        throw new RangeError('关键帧 time 必须严格递增');
      }
      return {
        time: Number(k.time),
        x: Number(k.x),
        y: Number(k.y),
        zoom: Number(k.zoom || 1),
        ease: k.ease || 'expoInOut',
        shake: Number(k.shake || 0),
      };
    });

    function at(t) {
      const sec = Math.max(0, Number(t) || 0);
      let base;
      const right = frames.findIndex(f => f.time >= sec);
      if (right === -1) {
        base = Object.assign({}, frames[frames.length - 1]);
      } else if (right === 0 || Math.abs(frames[right].time - sec) < 1e-9) {
        base = Object.assign({}, frames[right]);
      } else {
        const from = frames[right - 1];
        const to = frames[right];
        const u = invLerp(from.time, to.time, sec);
        const fn = EASE[to.ease] || EASE.expoInOut;
        const e = fn(u);
        base = {
          time: sec,
          x: lerp(from.x, to.x, e),
          y: lerp(from.y, to.y, e),
          zoom: Math.exp(lerp(Math.log(from.zoom), Math.log(to.zoom), e)),
        };
      }

      let sx = 0;
      let sy = 0;
      for (let i = 0; i < frames.length; i++) {
        if (frames[i].shake > 0 && sec >= frames[i].time) {
          const sh = impactShake(sec - frames[i].time, frames[i].shake);
          sx += sh.dx;
          sy += sh.dy;
        }
      }

      let fx = 0;
      let fy = 0;
      if (cfg.floatAmpPx > 0) {
        fx = Math.sin(sec * Math.PI * 2 * cfg.floatHz) * cfg.floatAmpPx;
        fy = Math.cos(sec * Math.PI * 2 * cfg.floatHz * 0.7) * cfg.floatAmpPx * 0.7;
      }

      return { time: sec, x: base.x + sx + fx, y: base.y + sy + fy, zoom: base.zoom };
    }

    function motionPx(t0, t1, viewportW) {
      const a = at(t0);
      const b = at(t1);
      const dx = (b.x - a.x) * a.zoom;
      const dy = (b.y - a.y) * a.zoom;
      const dz = Math.abs(b.zoom - a.zoom) * (viewportW || 1080) * 0.42;
      return Math.hypot(dx, dy) + dz;
    }

    return { at, motionPx, frames };
  }

  function resolveAccent(name) {
    if (!name) return ACCENTS.appleBlue;
    if (ACCENTS[name]) return ACCENTS[name];
    return { hex: name, soft: 'rgba(0, 113, 227, 0.14)', glow: 'rgba(0, 113, 227, 0.28)' };
  }

  function resolveTheme(beatTheme, planSkin) {
    if (beatTheme === 'dark' || beatTheme === 'light') return THEMES[beatTheme];
    return planSkin === 'apple-dark' ? THEMES.dark : THEMES.light;
  }

  function escapeHtml(str) {
    return String(str == null ? '' : str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function mountStage(rootEl, plan) {
    const spec = ASPECT_SPECS[plan.aspect === '16:9' ? '16:9' : '3:4'];
    const planSkin = plan.skin || 'apple-light';
    const defaultTheme = resolveTheme(null, planSkin);
    const beats = Array.isArray(plan.beats) ? plan.beats : [];
    const subtitles = Array.isArray(plan.subtitles) ? plan.subtitles : [];
    const duration = Number(plan.duration || (beats.length ? beats[beats.length - 1].end : 15));
    const isPortrait = spec.aspect === '3:4';

    if (!document.getElementById('ip-onetake-style-v2')) {
      const style = document.createElement('style');
      style.id = 'ip-onetake-style-v2';
      style.textContent = `
        * { box-sizing: border-box; margin: 0; padding: 0; }
        body { overflow: hidden; background: ${defaultTheme.ground}; font-family: "PingFang SC", -apple-system, BlinkMacSystemFont, "Helvetica Neue", sans-serif; -webkit-font-smoothing: antialiased; }
        .ot-viewport { position: relative; overflow: hidden; }
        .ot-world { position: absolute; inset: 0; transform-origin: 50% 50%; }
        .ot-beat { position: absolute; inset: 0; display: none; flex-direction: column; justify-content: center; align-items: center; padding: ${spec.safeTop}px ${spec.safeX}px ${spec.subtitleReserveBottom}px; }
        .ot-hero-line { font-size: ${isPortrait ? 68 : 78}px; font-weight: 700; line-height: 1.2; letter-spacing: -0.025em; text-align: center; max-width: ${isPortrait ? 920 : 1480}px; }
        .ot-subline { font-size: ${isPortrait ? 30 : 32}px; font-weight: 500; line-height: 1.48; text-align: center; margin-top: 26px; max-width: ${isPortrait ? 840 : 1260}px; }
        .ot-inline-row { display: inline-flex; align-items: center; justify-content: center; flex-wrap: wrap; gap: 20px; margin: 18px 0; }
        .ot-toggle { position: relative; display: inline-flex; align-items: center; width: 132px; height: 70px; border-radius: 999px; padding: 7px; vertical-align: middle; }
        .ot-toggle-knob { width: 56px; height: 56px; border-radius: 999px; background: #FFFFFF; box-shadow: 0 6px 18px rgba(0, 0, 0, 0.22); }
        /* 无实线外框面板：纯靠明暗面差与柔和投影浮起 */
        .ot-panel { width: ${isPortrait ? 900 : 1140}px; border-radius: 34px; padding: ${isPortrait ? '44px 46px' : '42px 54px'}; position: relative; overflow: hidden; }
        .ot-ui-title { font-size: ${isPortrait ? 44 : 48}px; font-weight: 700; letter-spacing: -0.02em; margin-bottom: 14px; }
        .ot-ui-desc { font-size: 26px; line-height: 1.48; margin-bottom: 32px; }
        .ot-action-bar { display: flex; align-items: center; justify-content: space-between; gap: 20px; padding: 18px 24px; border-radius: 22px; }
        .ot-cmd { font-family: "SF Mono", Menlo, monospace; font-size: 24px; }
        .ot-btn { position: relative; overflow: hidden; display: inline-flex; align-items: center; justify-content: center; min-width: 210px; height: 68px; padding: 0 32px; border-radius: 18px; font-size: 26px; font-weight: 600; }
        .ot-btn-fill { position: absolute; left: 50%; top: 50%; width: 320px; height: 320px; border-radius: 999px; transform: translate(-50%, -50%) scale(0); pointer-events: none; }
        .ot-btn-label { position: relative; z-index: 2; }
        .ot-result-strip { margin-top: 24px; padding: 20px 26px; border-radius: 18px; display: flex; align-items: center; justify-content: space-between; font-size: 25px; font-weight: 600; }
        .ot-cursor { position: absolute; width: 36px; height: 36px; pointer-events: none; z-index: 20; }
        /* 数据跳步：超大重点数字永远在上，解释说明文字放数字正下方，零实线边框 */
        .ot-metrics { display: grid; grid-template-columns: ${isPortrait ? '1fr' : '1fr 1fr'}; gap: 28px; width: ${isPortrait ? 880 : 1260}px; }
        .ot-metric-card { border-radius: 32px; padding: 42px 46px; position: relative; overflow: hidden; }
        .ot-metric-v { font-family: "SF Mono", Menlo, monospace; font-size: ${isPortrait ? 112 : 116}px; font-weight: 800; line-height: 1.02; letter-spacing: -0.04em; }
        .ot-metric-k { font-size: 30px; font-weight: 600; margin-top: 18px; }
        .ot-metric-note { font-size: 24px; margin-top: 10px; }
        .ot-metric-bar { margin-top: 26px; height: 8px; border-radius: 999px; overflow: hidden; }
        .ot-metric-bar-fill { height: 100%; border-radius: 999px; }
        /* 高清实拍/界面图片展示拍（无框大投影 + 大比例推近聚焦） */
        .ot-media-stage { width: ${isPortrait ? 900 : 1280}px; display: flex; flex-direction: column; align-items: center; gap: 34px; }
        .ot-media-frame { width: 100%; height: ${isPortrait ? 700 : 580}px; border-radius: 34px; overflow: hidden; position: relative; }
        .ot-media-img { width: 100%; height: 100%; object-fit: cover; display: block; transform-origin: 50% 45%; }
        .ot-media-img.contain { object-fit: contain; padding: 24px; }
        .ot-media-caption { text-align: center; max-width: ${isPortrait ? 860 : 1120}px; }
        .ot-media-headline { font-size: ${isPortrait ? 52 : 58}px; font-weight: 700; letter-spacing: -0.02em; line-height: 1.22; }
        .ot-media-sub { font-size: 26px; font-weight: 500; margin-top: 14px; line-height: 1.45; }
        /* 满幅高清实景大图收官/立意镜（无矩形框、无描边胶囊） */
        .ot-fullbleed-bg { position: absolute; inset: -40px; overflow: hidden; }
        .ot-fullbleed-img { width: 100%; height: 100%; object-fit: cover; display: block; }
        .ot-fullbleed-scrim { position: absolute; inset: 0; background: linear-gradient(180deg, rgba(5,6,9,0.28) 0%, rgba(5,6,9,0.62) 52%, rgba(5,6,9,0.88) 100%); }
        .ot-fullbleed-content { position: relative; z-index: 5; text-align: center; max-width: ${isPortrait ? 880 : 1320}px; }
        .ot-tag-line { display: flex; flex-wrap: wrap; justify-content: center; align-items: center; gap: 18px; margin-top: 34px; }
        .ot-tag-chip { padding: 12px 26px; border-radius: 999px; font-size: 24px; font-weight: 600; }
        /* 三步接力（无实线框） */
        .ot-steps { width: ${isPortrait ? 900 : 1240}px; display: flex; flex-direction: column; gap: 22px; }
        .ot-step { display: flex; align-items: center; gap: 26px; padding: 30px 34px; border-radius: 26px; }
        .ot-step-num { width: 58px; height: 58px; border-radius: 18px; display: flex; align-items: center; justify-content: center; font-family: "SF Mono", Menlo, monospace; font-size: 26px; font-weight: 700; flex-shrink: 0; }
        .ot-step-title { font-size: 32px; font-weight: 700; margin-bottom: 6px; }
        .ot-step-desc { font-size: 24px; }
        /* 底部短字幕：清爽无硬描边毛玻璃胶囊 */
        .ot-sub-wrap { position: absolute; left: 0; right: 0; bottom: ${spec.subtitleBottom}px; display: none; justify-content: center; pointer-events: none; z-index: 40; }
        .ot-sub-pill { max-width: ${spec.width - spec.safeX * 2}px; padding: 14px 36px; border-radius: 999px; font-size: ${spec.subtitleFontSize}px; font-weight: 600; line-height: 1.25; white-space: nowrap; box-shadow: 0 12px 32px rgba(0, 0, 0, 0.24); }
      `;
      document.head.appendChild(style);
    }

    rootEl.innerHTML = '';
    rootEl.className = 'ot-viewport';
    rootEl.style.width = spec.width + 'px';
    rootEl.style.height = spec.height + 'px';
    rootEl.style.background = defaultTheme.ground;

    const world = document.createElement('div');
    world.className = 'ot-world';

    const beatNodes = beats.map((beat, idx) => {
      const el = document.createElement('section');
      el.className = 'ot-beat';
      el.dataset.beatId = beat.id || ('beat-' + (idx + 1));
      const th = resolveTheme(beat.theme, planSkin);
      const ac = resolveAccent(beat.accent || plan.accent || 'appleBlue');
      el.style.color = th.ink;

      if (beat.kind === 'inline-switch') {
        el.innerHTML = `
          <div class="ot-hero-line" style="color:${th.ink};">${escapeHtml(beat.prefix || '')}</div>
          <div class="ot-hero-line ot-inline-row" style="color:${th.ink};">
            <span data-role="before-word">${escapeHtml(beat.beforeWord || '手动切屏')}</span>
            <span class="ot-toggle" data-role="toggle" style="background:${th.surfaceSoft};"><span class="ot-toggle-knob" data-role="knob"></span></span>
            <span data-role="after-word" style="color:${ac.hex};">${escapeHtml(beat.afterWord || '一镜跑通')}</span>
          </div>
          <div class="ot-subline" style="color:${th.inkSub};">${escapeHtml(beat.subline || '')}</div>
        `;
      } else if (beat.kind === 'media-zoom') {
        const fitCls = beat.imageFit === 'contain' ? 'ot-media-img contain' : 'ot-media-img';
        const frameBg = beat.imageBg || th.surface;
        const frameStyle = beat.frameWidth
          ? `width:${beat.frameWidth}px; height:${beat.frameHeight || (isPortrait ? 720 : 580)}px; background:${frameBg}; box-shadow:${th.shadow};`
          : `background:${frameBg}; box-shadow:${th.shadow};`;
        el.innerHTML = `
          <div class="ot-media-stage">
            <div class="ot-media-frame" style="${frameStyle}">
              <img class="${fitCls}" data-role="media-img" src="${escapeHtml(beat.image || '')}" alt="" />
            </div>
            <div class="ot-media-caption">
              <div class="ot-media-headline" style="color:${th.ink};">${escapeHtml(beat.title || '')}</div>
              ${beat.subline ? `<div class="ot-media-sub" style="color:${th.inkSub};">${escapeHtml(beat.subline)}</div>` : ''}
            </div>
          </div>
        `;
      } else if (beat.kind === 'media-hero') {
        const pills = Array.isArray(beat.pills) ? beat.pills : [];
        el.innerHTML = `
          <div class="ot-fullbleed-bg">
            <img class="ot-fullbleed-img" data-role="hero-img" src="${escapeHtml(beat.image || '')}" alt="" />
            <div class="ot-fullbleed-scrim"></div>
          </div>
          <div class="ot-fullbleed-content" data-role="hero-content">
            <div class="ot-hero-line" style="color:#FFFFFF; font-size:${isPortrait ? 64 : 74}px;">${escapeHtml(beat.title || '')}</div>
            ${beat.subline ? `<div class="ot-subline" style="color:rgba(255,255,255,0.80);">${escapeHtml(beat.subline)}</div>` : ''}
            ${pills.length ? `<div class="ot-tag-line">${pills.map((pl, pi) => `<span class="ot-tag-chip" style="background:${pi === 0 ? ac.hex : 'rgba(255,255,255,0.14)'}; color:#FFFFFF;">${escapeHtml(pl)}</span>`).join('')}</div>` : ''}
          </div>
        `;
      } else if (beat.kind === 'ui-press') {
        el.innerHTML = `
          <div class="ot-panel" data-role="panel" style="background:${th.surface}; box-shadow:${th.shadow};">
            <div class="ot-ui-title" style="color:${th.ink};">${escapeHtml(beat.title || '')}</div>
            <div class="ot-ui-desc" style="color:${th.inkSub};">${escapeHtml(beat.desc || '')}</div>
            <div class="ot-action-bar" style="background:${th.surfaceSoft};">
              <div class="ot-cmd" style="color:${th.ink};">${escapeHtml(beat.command || '')}</div>
              <div class="ot-btn" data-role="btn" style="background:${th.surface}; color:${th.ink}; box-shadow:0 8px 24px rgba(0,0,0,0.08);">
                <div class="ot-btn-fill" data-role="btn-fill" style="background:${ac.hex};"></div>
                <span class="ot-btn-label" data-role="btn-label">${escapeHtml(beat.buttonIdle || '开始执行')}</span>
              </div>
            </div>
            <div class="ot-result-strip" data-role="result" style="background:${ac.soft}; color:${th.ink};">
              <span>${escapeHtml(beat.resultLeft || '已完成校验')}</span>
              <span style="color:${ac.hex}; font-family:'SF Mono',Menlo,monospace;">${escapeHtml(beat.resultRight || '0 误差')}</span>
            </div>
            <svg class="ot-cursor" data-role="cursor" viewBox="0 0 32 32" fill="none">
              <path d="M5 3L26 14.5L16.5 17.5L13.5 27L5 3Z" fill="#FFFFFF" stroke="#0B0D12" stroke-width="2.2" stroke-linejoin="round"/>
            </svg>
          </div>
        `;
      } else if (beat.kind === 'metric-tick') {
        const items = Array.isArray(beat.metrics) ? beat.metrics.slice(0, 2) : [];
        el.innerHTML = `
          <div class="ot-hero-line" style="font-size:${isPortrait ? 56 : 62}px; color:${th.ink}; margin-bottom:40px;">${escapeHtml(beat.title || '')}</div>
          <div class="ot-metrics">
            ${items.map((m, mi) => `
              <div class="ot-metric-card" data-role="mcard-${mi}" style="background:${th.surface}; box-shadow:${th.shadow};">
                <div class="ot-metric-v" data-role="mval-${mi}" style="color:${mi === 0 ? ac.hex : th.ink};">${escapeHtml(m.prefix || '')}${escapeHtml(m.value)}${escapeHtml(m.suffix || '')}</div>
                <div class="ot-metric-k" style="color:${th.ink};">${escapeHtml(m.label || '')}</div>
                <div class="ot-metric-note" style="color:${th.inkSub};">${escapeHtml(m.note || '')}</div>
                <div class="ot-metric-bar" style="background:${th.surfaceSoft};"><div class="ot-metric-bar-fill" data-role="mbar-${mi}" style="background:${mi === 0 ? ac.hex : th.ink}; width:0%;"></div></div>
              </div>
            `).join('')}
          </div>
        `;
      } else if (beat.kind === 'flow-relay') {
        const steps = Array.isArray(beat.steps) ? beat.steps.slice(0, 3) : [];
        el.innerHTML = `
          <div class="ot-hero-line" style="font-size:${isPortrait ? 54 : 60}px; color:${th.ink}; margin-bottom:38px;">${escapeHtml(beat.title || '')}</div>
          <div class="ot-steps">
            ${steps.map((st, si) => `
              <div class="ot-step" data-role="step-${si}" style="background:${th.surface}; box-shadow:${th.shadow};">
                <div class="ot-step-num" data-role="step-num-${si}" style="background:${th.surfaceSoft}; color:${th.inkSub};">0${si + 1}</div>
                <div>
                  <div class="ot-step-title" style="color:${th.ink};">${escapeHtml(st.title || '')}</div>
                  <div class="ot-step-desc" style="color:${th.inkSub};">${escapeHtml(st.desc || '')}</div>
                </div>
              </div>
            `).join('')}
          </div>
        `;
      } else {
        // 无框极净大字收束（绝不画外框实线，绝不画描边胶囊）
        const pills = Array.isArray(beat.pills) ? beat.pills : [];
        el.innerHTML = `
          <div class="ot-fullbleed-content" data-role="seal-box">
            <div class="ot-hero-line" style="font-size:${isPortrait ? 64 : 74}px; color:${th.ink};">${escapeHtml(beat.title || '')}</div>
            ${beat.subline ? `<div class="ot-subline" style="color:${th.inkSub};">${escapeHtml(beat.subline)}</div>` : ''}
            ${pills.length ? `<div class="ot-tag-line">${pills.map((pl, pi) => `<span class="ot-tag-chip" style="background:${pi === 0 ? ac.hex : th.surfaceSoft}; color:${pi === 0 ? '#FFFFFF' : th.ink};">${escapeHtml(pl)}</span>`).join('')}</div>` : ''}
          </div>
        `;
      }

      world.appendChild(el);
      return { beat, el, accent: ac, theme: th };
    });

    rootEl.appendChild(world);

    const subWrap = document.createElement('div');
    subWrap.className = 'ot-sub-wrap';
    subWrap.innerHTML = '<div class="ot-sub-pill" data-role="sub-pill"></div>';
    rootEl.appendChild(subWrap);
    const subPill = subWrap.querySelector('[data-role="sub-pill"]');

    // 自动构建大跨度电影级运镜关键帧：阅读期全程稳态满幅，仅在入场与切拍前 0.28s 爆发大跨度推拉
    const cx = spec.width / 2;
    const cy = (spec.height - spec.subtitleReserveBottom) / 2 + 20;
    const camKeys = Array.isArray(plan.camera) && plan.camera.length
      ? plan.camera
      : beats.flatMap((b, i) => {
          const zStart = b.zoomStart != null ? b.zoomStart : (i === 0 ? 1.38 : 0.66);
          const zHold = b.zoomHold != null ? b.zoomHold : 1.0;
          const zEnd = b.zoomEnd != null ? b.zoomEnd : zHold;
          const dur = Math.max(0.5, b.end - b.start);
          const settleT = b.start + Math.min(0.56, dur * 0.30);
          const holdEndT = b.end - Math.min(0.28, dur * 0.14);
          const out = [
            { time: b.start, x: cx + (b.panX || 0), y: cy + (b.panY || 0), zoom: zStart, ease: 'expoInOut', shake: b.shake || 0 },
          ];
          if (settleT > b.start + 0.08 && settleT < holdEndT - 0.08) {
            out.push({ time: settleT, x: cx, y: cy, zoom: zHold, ease: 'expoOut', shake: 0 });
          }
          if (holdEndT > settleT + 0.08 && holdEndT < b.end - 0.04) {
            out.push({ time: holdEndT, x: cx + (b.endPanX || 0), y: cy + (b.endPanY || 0), zoom: zEnd, ease: 'sineInOut', shake: 0 });
          }
          return out;
        });

    const camera = createDirectorCamera(camKeys, { floatAmpPx: plan.floatAmpPx || 0 });

    function updateBeatContent(node, t) {
      const { beat, el, accent, theme } = node;
      const local = Math.max(0, t - beat.start);
      const beatDur = Math.max(0.2, beat.end - beat.start);
      const transDur = Number(beat.transitionDur || 0.48);

      let scale = 1;
      let offsetY = 0;
      let opacity = 1;
      let blurPx = 0;

      if (local < transDur) {
        const carry = beat.carry || 'morphRect';
        if (carry === 'zoomThrough') {
          const z = zoomThrough(local, transDur);
          scale = z.inScale;
          opacity = z.inOpacity;
          blurPx = z.blurPx;
        } else if (carry === 'irisReveal') {
          const ir = irisReveal(local, transDur);
          scale = ir.scale;
          opacity = ir.opacity;
          blurPx = ir.blurPx;
        } else if (carry === 'gatherSeal') {
          const gs = gatherSeal(local, transDur);
          offsetY = gs.offsetY;
          scale = gs.spread;
          opacity = gs.opacity;
          blurPx = gs.blurPx;
        } else {
          const p = spring(local, 'smooth');
          const u = clamp(local / transDur, 0, 1);
          scale = lerp(0.76, 1.0, p);
          offsetY = lerp(52, 0, p);
          opacity = clamp(u / 0.36, 0, 1);
          blurPx = defocusWave(u, 5.5);
        }
      }

      // 离场前 0.28s 大跨度穿镜冲出（让切拍真正有「钻进下一幕」的冲击感）
      const tail = beat.end - t;
      const isLast = beat === beats[beats.length - 1];
      if (!isLast && tail < 0.28) {
        const outU = clamp(1 - tail / 0.28, 0, 1);
        const exitScale = beat.exitCarry === 'shrinkOut' ? 0.62 : 1.75;
        scale *= lerp(1.0, exitScale, EASE.expoInOut(outU));
        opacity *= clamp(1 - outU * 0.95, 0, 1);
        blurPx = Math.max(blurPx, defocusWave(outU * 0.5, 6.5));
      }

      el.style.opacity = String(Number(opacity.toFixed(3)));
      el.style.transform = `translate3d(0, ${offsetY.toFixed(2)}px, 0) scale(${scale.toFixed(4)})`;
      el.style.filter = blurPx > 0.15 ? `blur(${blurPx.toFixed(2)}px)` : 'none';

      if (beat.kind === 'inline-switch') {
        const flipAt = Number(beat.flipAt != null ? beat.flipAt : Math.min(0.95, beatDur * 0.30));
        const flipP = spring(Math.max(0, local - flipAt), 'snappy');
        const on = clamp(flipP, 0, 1);
        const toggle = el.querySelector('[data-role="toggle"]');
        const knob = el.querySelector('[data-role="knob"]');
        const beforeW = el.querySelector('[data-role="before-word"]');
        const afterW = el.querySelector('[data-role="after-word"]');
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
      } else if (beat.kind === 'media-zoom') {
        const img = el.querySelector('[data-role="media-img"]');
        if (img) {
          const pushStart = Number(beat.pushStart != null ? beat.pushStart : 0.70);
          const pushDur = Number(beat.pushDur != null ? beat.pushDur : 0.72);
          const pushE = EASE.expoInOut(invLerp(pushStart, pushStart + pushDur, local));
          const imgScale = lerp(beat.imgZoomFrom || 1.0, beat.imgZoomTo || 1.55, pushE);
          const imgX = lerp(0, beat.imgPanX || 0, pushE);
          const imgY = lerp(0, beat.imgPanY || -36, pushE);
          img.style.transform = `translate3d(${imgX.toFixed(1)}px, ${imgY.toFixed(1)}px, 0) scale(${imgScale.toFixed(4)})`;
        }
      } else if (beat.kind === 'media-hero') {
        const img = el.querySelector('[data-role="hero-img"]');
        if (img) {
          const zE = EASE.expoOut(invLerp(0.0, Math.min(1.1, beatDur * 0.75), local));
          const s = lerp(beat.imgZoomFrom || 1.28, beat.imgZoomTo || 1.04, zE);
          img.style.transform = `scale(${s.toFixed(4)})`;
        }
      } else if (beat.kind === 'ui-press') {
        const clickAt = Number(beat.clickAt != null ? beat.clickAt : Math.min(0.95, beatDur * 0.30));
        const pf = pressFill(Math.max(0, local - clickAt), 0.38);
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
          const approach = EASE.expoOut(invLerp(0.12, clickAt, local));
          const cxPos = lerp(180, isPortrait ? 690 : 910, approach);
          const cyPos = lerp(360, 236, approach);
          const curOpacity = local > clickAt + 0.55 ? clamp(1 - (local - clickAt - 0.55) / 0.25, 0, 1) : clamp(local / 0.18, 0, 1);
          cur.style.transform = `translate(${cxPos.toFixed(1)}px, ${cyPos.toFixed(1)}px) scale(${pf.pressScale.toFixed(3)})`;
          cur.style.opacity = String(curOpacity.toFixed(3));
        }
        if (res) {
          const rp = spring(Math.max(0, local - (clickAt + 0.24)), 'snappy');
          res.style.opacity = String(clamp(rp, 0, 1).toFixed(3));
          res.style.transform = `translateY(${lerp(24, 0, rp).toFixed(1)}px)`;
        }
      } else if (beat.kind === 'metric-tick') {
        const items = Array.isArray(beat.metrics) ? beat.metrics.slice(0, 2) : [];
        items.forEach((m, mi) => {
          const startAt = 0.20 + mi * 0.18;
          const valEl = el.querySelector(`[data-role="mval-${mi}"]`);
          const barEl = el.querySelector(`[data-role="mbar-${mi}"]`);
          const val = tickNumber(Number(m.value || 0), Math.max(0, local - startAt), {
            startRatio: m.startRatio != null ? m.startRatio : 0.86,
            duration: 0.56,
            decimals: m.decimals || 0,
          });
          if (valEl) valEl.textContent = `${m.prefix || ''}${val}${m.suffix || ''}`;
          if (barEl) {
            const fillPct = Number(m.barPct != null ? m.barPct : 82) * EASE.expoOut(invLerp(startAt, startAt + 0.62, local));
            barEl.style.width = `${fillPct.toFixed(1)}%`;
          }
        });
      } else if (beat.kind === 'flow-relay') {
        const steps = Array.isArray(beat.steps) ? beat.steps.slice(0, 3) : [];
        const stepGap = Math.min(0.40, (beatDur * 0.44) / Math.max(1, steps.length));
        steps.forEach((_, si) => {
          const activeAt = 0.16 + si * stepGap;
          const p = spring(Math.max(0, local - activeAt), 'snappy');
          const on = clamp(p, 0, 1);
          const row = el.querySelector(`[data-role="step-${si}"]`);
          const num = el.querySelector(`[data-role="step-num-${si}"]`);
          if (row && num) {
            row.style.opacity = String(lerp(0.28, 1.0, on).toFixed(3));
            row.style.transform = `translateX(${lerp(36, 0, on).toFixed(1)}px)`;
            num.style.background = on > 0.5 ? accent.hex : theme.surfaceSoft;
            num.style.color = on > 0.5 ? '#FFFFFF' : theme.inkSub;
          }
        });
      }
    }

    function seek(seconds) {
      const t = clamp(Number(seconds) || 0, 0, duration);
      const cam = camera.at(t);
      const tx = (cx - cam.x) * cam.zoom;
      const ty = (cy - cam.y) * cam.zoom;
      world.style.transform = `translate3d(${tx.toFixed(2)}px, ${ty.toFixed(2)}px, 0) scale(${cam.zoom.toFixed(4)})`;

      let activeNode = null;
      for (let i = 0; i < beatNodes.length; i++) {
        const node = beatNodes[i];
        const isLast = i === beatNodes.length - 1;
        const active = t >= node.beat.start && (isLast ? t <= node.beat.end : t < node.beat.end);
        if (active) {
          activeNode = node;
          node.el.style.display = 'flex';
          updateBeatContent(node, t);
        } else {
          node.el.style.display = 'none';
        }
      }

      if (activeNode) {
        rootEl.style.background = activeNode.theme.ground;
        subPill.style.background = activeNode.theme.subBg;
        subPill.style.color = activeNode.theme.subText;
      }

      const sub = subtitles.find(s => t >= s.start && t < s.end && !s.hide_sub);
      if (sub && sub.text) {
        subPill.textContent = sub.text;
        subWrap.style.display = 'flex';
      } else {
        subWrap.style.display = 'none';
      }
    }

    function inspect(seconds) {
      seek(seconds);
      const warnings = [];
      const activeNode = beatNodes.find(n => n.el.style.display !== 'none');
      if (!activeNode) return { time: seconds, beatId: null, warnings: ['当前时间无激活镜头'] };

      const safeBottomY = spec.height - spec.subtitleReserveBottom;
      const targets = activeNode.el.querySelectorAll('.ot-hero-line, .ot-panel, .ot-metrics, .ot-steps, .ot-media-stage, .ot-fullbleed-content');
      targets.forEach(node => {
        const rect = node.getBoundingClientRect();
        if (rect.width < 1 || rect.height < 1) return;
        if (rect.left < spec.safeX - 6) warnings.push(`左越安全区(${Math.round(rect.left)}px < ${spec.safeX}px)`);
        if (rect.right > spec.width - spec.safeX + 6) warnings.push(`右越安全区(${Math.round(rect.right)}px > ${spec.width - spec.safeX}px)`);
        if (rect.top < spec.safeTop - 6) warnings.push(`上越安全区(${Math.round(rect.top)}px < ${spec.safeTop}px)`);
        if (rect.bottom > safeBottomY + 8) warnings.push(`下探字幕留白区(${Math.round(rect.bottom)}px > ${safeBottomY}px)`);
      });

      const texts = activeNode.el.querySelectorAll('.ot-hero-line, .ot-ui-title, .ot-ui-desc, .ot-step-title, .ot-step-desc, .ot-metric-k, .ot-media-headline');
      texts.forEach(node => {
        const fs = parseFloat(getComputedStyle(node).fontSize || '0');
        if (fs > 0 && fs < 22) warnings.push(`字号低于底线(${fs.toFixed(1)}px)`);
      });

      return {
        time: Number(seconds),
        beatId: activeNode.beat.id || null,
        warnings: Array.from(new Set(warnings)),
      };
    }

    function motion(t0, t1) {
      let maxPx = camera.motionPx(t0, t1, spec.width);
      for (let i = 0; i < beats.length; i++) {
        const b = beats[i];
        if ((t0 <= b.start + 0.42 && t1 >= b.start) || (t0 <= b.end && t1 >= b.end - 0.28)) {
          maxPx = Math.max(maxPx, 54);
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
    EASE,
    spring,
    impactShake,
    defocusWave,
    morphRect,
    zoomThrough,
    irisReveal,
    gatherSeal,
    pressFill,
    tickNumber,
    createDirectorCamera,
    mountStage,
  };

  if (global) global.IPOneTake = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
