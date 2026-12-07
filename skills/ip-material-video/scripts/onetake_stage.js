/**
 * ip-material-video 独立原创：数据驱动一镜到底高定 UI 舞台引擎（onetake_stage.js）
 * 100% 自有数学与前端实现（商用安全），原生支持 3:4（1080x1440）与 16:9（1920x1080）。
 *
 * 暴露全局对象：window.IPOneTake
 * 暴露标准渲染契约：window.__seek(t)、window.__motion(t0, t1)、window.__inspect(t)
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

  const SKINS = {
    'apple-dark': {
      name: 'apple-dark',
      ground: '#090B10',
      surface: 'rgba(20, 24, 34, 0.88)',
      surfaceSolid: '#141822',
      border: 'rgba(255, 255, 255, 0.12)',
      borderStrong: 'rgba(255, 255, 255, 0.22)',
      gridLine: 'rgba(255, 255, 255, 0.045)',
      ink: '#F5F7FA',
      inkSub: '#9AA4B2',
      inkMute: '#647082',
      subBg: 'rgba(18, 22, 30, 0.86)',
      subBorder: 'rgba(255, 255, 255, 0.18)',
      subText: '#F8FAFC',
    },
    'apple-light': {
      name: 'apple-light',
      ground: '#F7F9FC',
      surface: 'rgba(255, 255, 255, 0.94)',
      surfaceSolid: '#FFFFFF',
      border: 'rgba(15, 23, 42, 0.10)',
      borderStrong: 'rgba(15, 23, 42, 0.20)',
      gridLine: 'rgba(15, 23, 42, 0.045)',
      ink: '#0F172A',
      inkSub: '#475569',
      inkMute: '#64748B',
      subBg: 'rgba(15, 23, 42, 0.86)',
      subBorder: 'rgba(255, 255, 255, 0.16)',
      subText: '#FFFFFF',
    },
  };

  const ACCENTS = {
    emerald: { hex: '#10B981', glow: 'rgba(16, 185, 129, 0.34)', soft: 'rgba(16, 185, 129, 0.16)' },
    blue: { hex: '#3B82F6', glow: 'rgba(59, 130, 246, 0.34)', soft: 'rgba(59, 130, 246, 0.16)' },
    amber: { hex: '#F59E0B', glow: 'rgba(245, 158, 11, 0.34)', soft: 'rgba(245, 158, 11, 0.16)' },
    coral: { hex: '#F43F5E', glow: 'rgba(244, 63, 94, 0.34)', soft: 'rgba(244, 63, 94, 0.16)' },
  };

  const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
  const lerp = (a, b, t) => a + (b - a) * t;
  const invLerp = (a, b, v) => (Math.abs(b - a) < 1e-9 ? (v >= b ? 1 : 0) : clamp((v - a) / (b - a), 0, 1));

  // 缓动曲线库（含急停、甩推、柔跟、平滑五次）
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

  // 解析解确定性物理弹簧
  const SPRING_PRESETS = {
    snappy: { k: 340, c: 28, m: 1.0 },
    smooth: { k: 190, c: 26, m: 1.0 },
    bouncy: { k: 270, c: 19, m: 1.0 },
    settle: { k: 150, c: 24, m: 1.0 },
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

  // 落地微震（确定性衰减正弦）
  function impactShake(dt, ampPx, freqHz, decayRate) {
    if (dt <= 0 || dt > 0.65) return { dx: 0, dy: 0 };
    const amp = (ampPx == null ? 4.5 : ampPx) * Math.exp(-(decayRate || 11) * dt);
    const w = 2 * Math.PI * (freqHz || 14);
    return {
      dx: amp * 0.45 * Math.sin(w * dt + 0.6),
      dy: amp * Math.sin(w * dt),
    };
  }

  // 速度驱动轻失焦（中段峰值为 maxBlurPx，起止 0px 锐利）
  function defocusWave(progress, maxBlurPx) {
    const u = clamp(progress, 0, 1);
    if (u <= 0.02 || u >= 0.98) return 0;
    return Number((Math.sin(u * Math.PI) * (maxBlurPx == null ? 7.5 : maxBlurPx)).toFixed(2));
  }

  // 4 种核心一镜到底承接原语
  function morphRect(fromRect, toRect, elapsed, opts) {
    const cfg = Object.assign({ preset: 'smooth', duration: 0.52, maxBlurPx: 6.5 }, opts || {});
    const p = spring(elapsed, cfg.preset);
    const u = clamp(elapsed / Math.max(0.08, cfg.duration), 0, 1);
    return {
      rect: {
        x: lerp(fromRect.x, toRect.x, p),
        y: lerp(fromRect.y, toRect.y, p),
        w: Math.max(1, lerp(fromRect.w, toRect.w, p)),
        h: Math.max(1, lerp(fromRect.h, toRect.h, p)),
        radius: Math.max(0, lerp(fromRect.radius || 22, toRect.radius || 26, clamp(p, 0, 1))),
      },
      blurPx: defocusWave(u, cfg.maxBlurPx),
      oldOpacity: Number(clamp(1 - u / 0.28, 0, 1).toFixed(3)),
      newOpacity: Number(clamp((u - 0.44) / 0.36, 0, 1).toFixed(3)),
      progress: u,
    };
  }

  function zoomThrough(elapsed, duration, maxScale) {
    const u = clamp(elapsed / Math.max(0.1, duration || 0.46), 0, 1);
    const e = EASE.expoInOut(u);
    return {
      outScale: lerp(1, maxScale || 2.15, e),
      outOpacity: Number(clamp(1 - u / 0.52, 0, 1).toFixed(3)),
      inScale: lerp(0.84, 1.0, EASE.expoOut(clamp((u - 0.32) / 0.68, 0, 1))),
      inOpacity: Number(clamp((u - 0.28) / 0.42, 0, 1).toFixed(3)),
      blurPx: defocusWave(u, 6.0),
      progress: u,
    };
  }

  function irisReveal(elapsed, duration) {
    const u = clamp(elapsed / Math.max(0.1, duration || 0.50), 0, 1);
    const e = EASE.expoOut(u);
    return {
      scale: lerp(0.28, 1.0, e),
      radiusPct: lerp(50, 0, clamp(u * 1.4, 0, 1)),
      opacity: Number(clamp(u / 0.35, 0, 1).toFixed(3)),
      blurPx: defocusWave(u, 6.0),
      progress: u,
    };
  }

  function gatherSeal(elapsed, duration) {
    const u = clamp(elapsed / Math.max(0.1, duration || 0.54), 0, 1);
    const e = EASE.expoOut(u);
    return {
      offsetY: lerp(42, 0, e),
      spread: lerp(1.18, 1.0, e),
      opacity: Number(clamp(u / 0.45, 0, 1).toFixed(3)),
      blurPx: defocusWave(u, 5.5),
      progress: u,
    };
  }

  // 按压蓄色原语（0 -> 1）
  function pressFill(elapsed, duration) {
    const u = clamp(elapsed / Math.max(0.08, duration || 0.36), 0, 1);
    const fill = EASE.expoOut(u);
    const pressScale = u < 0.25 ? lerp(1.0, 0.94, u / 0.25) : lerp(0.94, 1.0, EASE.expoOut((u - 0.25) / 0.75));
    const rippleScale = lerp(0.6, 1.85, EASE.cubicOut(u));
    const rippleOpacity = Number((Math.sin(u * Math.PI) * 0.55).toFixed(3));
    return { fill, pressScale, rippleScale, rippleOpacity, progress: u };
  }

  // 计数跳步（大数字默认从 86% 利落跳到 100%，不慢吞吞滚动发糊）
  function tickNumber(target, elapsed, opts) {
    const cfg = Object.assign({ startRatio: 0.86, duration: 0.56, decimals: 0 }, opts || {});
    const startVal = cfg.from != null ? cfg.from : target * cfg.startRatio;
    const u = clamp(elapsed / Math.max(0.08, cfg.duration), 0, 1);
    const val = lerp(startVal, target, EASE.expoOut(u));
    return cfg.decimals > 0 ? Number(val.toFixed(cfg.decimals)) : Math.round(val);
  }

  // 摄影师手感单画布运镜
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

      // 叠加落点微震
      let sx = 0;
      let sy = 0;
      for (let i = 0; i < frames.length; i++) {
        if (frames[i].shake > 0 && sec >= frames[i].time) {
          const sh = impactShake(sec - frames[i].time, frames[i].shake);
          sx += sh.dx;
          sy += sh.dy;
        }
      }

      // 极轻手持呼吸（仅显式开启时生效）
      let fx = 0;
      let fy = 0;
      if (cfg.floatAmpPx > 0) {
        fx = Math.sin(sec * Math.PI * 2 * cfg.floatHz) * cfg.floatAmpPx;
        fy = Math.cos(sec * Math.PI * 2 * cfg.floatHz * 0.7) * cfg.floatAmpPx * 0.7;
      }

      return {
        time: sec,
        x: base.x + sx + fx,
        y: base.y + sy + fy,
        zoom: base.zoom,
      };
    }

    function motionPx(t0, t1, viewportW) {
      const a = at(t0);
      const b = at(t1);
      const dx = (b.x - a.x) * a.zoom;
      const dy = (b.y - a.y) * a.zoom;
      const dz = Math.abs(b.zoom - a.zoom) * (viewportW || 1080) * 0.35;
      return Math.hypot(dx, dy) + dz;
    }

    return { at, motionPx, frames };
  }

  function resolveAccent(name) {
    if (!name) return ACCENTS.emerald;
    if (ACCENTS[name]) return ACCENTS[name];
    return { hex: name, glow: 'rgba(16, 185, 129, 0.30)', soft: 'rgba(16, 185, 129, 0.14)' };
  }

  function escapeHtml(str) {
    return String(str == null ? '' : str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  // 数据驱动声明式整片舞台装配器
  function mountStage(rootEl, plan) {
    const spec = ASPECT_SPECS[plan.aspect === '16:9' ? '16:9' : '3:4'];
    const skin = SKINS[plan.skin === 'apple-light' ? 'apple-light' : 'apple-dark'];
    const baseAccent = resolveAccent(plan.accent || 'emerald');
    const beats = Array.isArray(plan.beats) ? plan.beats : [];
    const subtitles = Array.isArray(plan.subtitles) ? plan.subtitles : [];
    const duration = Number(plan.duration || (beats.length ? beats[beats.length - 1].end : 15));
    const isPortrait = spec.aspect === '3:4';

    // 注入一次样式（严禁 3D 平面倾斜、严禁底叠 canvas、隐藏拍用 display:none）
    if (!document.getElementById('ip-onetake-style')) {
      const style = document.createElement('style');
      style.id = 'ip-onetake-style';
      style.textContent = `
        * { box-sizing: border-box; margin: 0; padding: 0; }
        body { overflow: hidden; background: ${skin.ground}; font-family: "PingFang SC", -apple-system, BlinkMacSystemFont, "Helvetica Neue", sans-serif; -webkit-font-smoothing: antialiased; }
        .ot-viewport { position: relative; overflow: hidden; background: ${skin.ground}; color: ${skin.ink}; }
        .ot-grid { position: absolute; inset: -240px; pointer-events: none; background-image: linear-gradient(${skin.gridLine} 1px, transparent 1px), linear-gradient(90deg, ${skin.gridLine} 1px, transparent 1px); background-size: 72px 72px; }
        .ot-aura { position: absolute; border-radius: 999px; pointer-events: none; filter: blur(96px); opacity: 0.42; will-change: transform; }
        .ot-world { position: absolute; inset: 0; transform-origin: 50% 50%; }
        .ot-beat { position: absolute; inset: 0; display: none; flex-direction: column; justify-content: center; align-items: center; padding: ${spec.safeTop}px ${spec.safeX}px ${spec.subtitleReserveBottom}px; }
        .ot-baton { position: absolute; left: 50%; transform: translateX(-50%); height: 6px; border-radius: 999px; pointer-events: none; }
        .ot-eyebrow { font-family: "SF Mono", Menlo, monospace; font-size: 22px; letter-spacing: 0.14em; text-transform: uppercase; color: ${skin.inkMute}; margin-bottom: 24px; }
        .ot-hero-line { font-size: ${isPortrait ? 64 : 74}px; font-weight: 700; line-height: 1.24; letter-spacing: -0.02em; text-align: center; color: ${skin.ink}; max-width: ${isPortrait ? 920 : 1480}px; }
        .ot-subline { font-size: ${isPortrait ? 30 : 32}px; font-weight: 500; line-height: 1.45; color: ${skin.inkSub}; text-align: center; margin-top: 26px; max-width: ${isPortrait ? 840 : 1260}px; }
        .ot-inline-row { display: inline-flex; align-items: center; justify-content: center; flex-wrap: wrap; gap: 18px; margin: 14px 0; }
        .ot-toggle { position: relative; display: inline-flex; align-items: center; width: 126px; height: 66px; border-radius: 999px; background: rgba(148, 163, 184, 0.24); border: 1.5px solid ${skin.borderStrong}; padding: 6px; vertical-align: middle; }
        .ot-toggle-knob { width: 52px; height: 52px; border-radius: 999px; background: #FFFFFF; box-shadow: 0 6px 18px rgba(0,0,0,0.35); }
        .ot-panel { width: ${isPortrait ? 880 : 1120}px; border-radius: 30px; background: ${skin.surface}; border: 1px solid ${skin.border}; box-shadow: 0 36px 90px rgba(0,0,0,${skin.name === 'apple-dark' ? 0.55 : 0.10}); padding: ${isPortrait ? '42px 44px' : '40px 52px'}; position: relative; overflow: hidden; }
        .ot-panel-top { display: flex; align-items: center; justify-content: space-between; margin-bottom: 28px; }
        .ot-dots { display: flex; gap: 10px; }
        .ot-dot { width: 14px; height: 14px; border-radius: 999px; background: ${skin.borderStrong}; }
        .ot-panel-tag { font-family: "SF Mono", Menlo, monospace; font-size: 22px; color: ${skin.inkSub}; }
        .ot-ui-title { font-size: ${isPortrait ? 40 : 44}px; font-weight: 700; color: ${skin.ink}; margin-bottom: 18px; }
        .ot-ui-desc { font-size: 26px; color: ${skin.inkSub}; line-height: 1.48; margin-bottom: 34px; }
        .ot-action-bar { display: flex; align-items: center; justify-content: space-between; gap: 20px; padding: 18px 22px; border-radius: 22px; background: ${skin.name === 'apple-dark' ? 'rgba(255,255,255,0.04)' : 'rgba(15,23,42,0.04)'}; border: 1px solid ${skin.border}; }
        .ot-cmd { font-family: "SF Mono", Menlo, monospace; font-size: 24px; color: ${skin.ink}; }
        .ot-btn { position: relative; overflow: hidden; display: inline-flex; align-items: center; justify-content: center; min-width: 210px; height: 68px; padding: 0 32px; border-radius: 18px; border: 1.5px solid ${skin.borderStrong}; font-size: 26px; font-weight: 600; color: ${skin.ink}; background: ${skin.name === 'apple-dark' ? 'rgba(255,255,255,0.06)' : '#FFFFFF'}; }
        .ot-btn-fill { position: absolute; left: 50%; top: 50%; width: 320px; height: 320px; border-radius: 999px; transform: translate(-50%, -50%) scale(0); pointer-events: none; }
        .ot-btn-label { position: relative; z-index: 2; }
        .ot-result-strip { margin-top: 26px; padding: 20px 24px; border-radius: 18px; border: 1px solid ${skin.border}; display: flex; align-items: center; justify-content: space-between; font-size: 25px; font-weight: 600; }
        .ot-cursor { position: absolute; width: 34px; height: 34px; pointer-events: none; z-index: 20; }
        .ot-metrics { display: grid; grid-template-columns: ${isPortrait ? '1fr' : '1fr 1fr'}; gap: 28px; width: ${isPortrait ? 860 : 1240}px; }
        .ot-metric-card { border-radius: 28px; background: ${skin.surface}; border: 1px solid ${skin.border}; padding: 38px 42px; position: relative; overflow: hidden; }
        .ot-metric-k { font-size: 26px; color: ${skin.inkSub}; font-weight: 500; margin-bottom: 14px; }
        .ot-metric-v { font-family: "SF Mono", Menlo, monospace; font-size: ${isPortrait ? 92 : 98}px; font-weight: 700; line-height: 1.06; letter-spacing: -0.03em; }
        .ot-metric-note { font-size: 24px; color: ${skin.inkMute}; margin-top: 14px; }
        .ot-metric-bar { margin-top: 22px; height: 10px; border-radius: 999px; background: ${skin.border}; overflow: hidden; }
        .ot-metric-bar-fill { height: 100%; border-radius: 999px; }
        .ot-steps { width: ${isPortrait ? 880 : 1240}px; display: flex; flex-direction: column; gap: 22px; position: relative; }
        .ot-step { display: flex; align-items: center; gap: 26px; padding: 28px 32px; border-radius: 24px; background: ${skin.surface}; border: 1px solid ${skin.border}; }
        .ot-step-num { width: 56px; height: 56px; border-radius: 16px; display: flex; align-items: center; justify-content: center; font-family: "SF Mono", Menlo, monospace; font-size: 26px; font-weight: 700; flex-shrink: 0; border: 1px solid ${skin.borderStrong}; }
        .ot-step-title { font-size: 32px; font-weight: 700; color: ${skin.ink}; margin-bottom: 6px; }
        .ot-step-desc { font-size: 24px; color: ${skin.inkSub}; }
        .ot-seal-box { width: ${isPortrait ? 880 : 1180}px; border-radius: 34px; background: ${skin.surface}; border: 1px solid ${skin.borderStrong}; padding: 54px 48px; text-align: center; box-shadow: 0 36px 90px rgba(0,0,0,${skin.name === 'apple-dark' ? 0.52 : 0.10}); }
        .ot-pill-row { display: flex; flex-wrap: wrap; justify-content: center; gap: 16px; margin-top: 34px; }
        .ot-pill { padding: 12px 26px; border-radius: 999px; font-size: 24px; font-weight: 600; border: 1px solid ${skin.borderStrong}; color: ${skin.ink}; background: ${skin.name === 'apple-dark' ? 'rgba(255,255,255,0.06)' : 'rgba(15,23,42,0.04)'}; }
        .ot-sub-wrap { position: absolute; left: 0; right: 0; bottom: ${spec.subtitleBottom}px; display: none; justify-content: center; pointer-events: none; z-index: 40; }
        .ot-sub-pill { max-width: ${spec.width - spec.safeX * 2}px; padding: 13px 34px; border-radius: 999px; background: ${skin.subBg}; border: 1px solid ${skin.subBorder}; color: ${skin.subText}; font-size: ${spec.subtitleFontSize}px; font-weight: 600; line-height: 1.25; white-space: nowrap; }
      `;
      document.head.appendChild(style);
    }

    rootEl.innerHTML = '';
    rootEl.className = 'ot-viewport';
    rootEl.style.width = spec.width + 'px';
    rootEl.style.height = spec.height + 'px';

    const world = document.createElement('div');
    world.className = 'ot-world';

    const grid = document.createElement('div');
    grid.className = 'ot-grid';
    world.appendChild(grid);

    const aura = document.createElement('div');
    aura.className = 'ot-aura';
    aura.style.width = (isPortrait ? 640 : 820) + 'px';
    aura.style.height = (isPortrait ? 640 : 820) + 'px';
    aura.style.left = ((spec.width - (isPortrait ? 640 : 820)) / 2) + 'px';
    aura.style.top = ((spec.height - (isPortrait ? 640 : 820)) / 2 - 60) + 'px';
    aura.style.background = baseAccent.hex;
    world.appendChild(aura);

    const baton = document.createElement('div');
    baton.className = 'ot-baton';
    baton.style.top = (spec.safeTop + 16) + 'px';
    baton.style.background = baseAccent.hex;
    world.appendChild(baton);

    // 预构建各拍 DOM（未激活时严格 display:none）
    const beatNodes = beats.map((beat, idx) => {
      const el = document.createElement('section');
      el.className = 'ot-beat';
      el.dataset.beatId = beat.id || ('beat-' + (idx + 1));
      const ac = resolveAccent(beat.accent || plan.accent || 'emerald');

      if (beat.kind === 'inline-switch') {
        el.innerHTML = `
          <div class="ot-eyebrow" data-role="eyebrow">${escapeHtml(beat.eyebrow || '')}</div>
          <div class="ot-hero-line" data-role="line1">${escapeHtml(beat.prefix || '')}</div>
          <div class="ot-hero-line ot-inline-row">
            <span data-role="before-word" style="transition:none;">${escapeHtml(beat.beforeWord || '手动切屏')}</span>
            <span class="ot-toggle" data-role="toggle"><span class="ot-toggle-knob" data-role="knob"></span></span>
            <span data-role="after-word" style="color:${ac.hex};">${escapeHtml(beat.afterWord || '一镜跑通')}</span>
          </div>
          <div class="ot-subline" data-role="subline">${escapeHtml(beat.subline || '')}</div>
        `;
      } else if (beat.kind === 'ui-press') {
        el.innerHTML = `
          <div class="ot-eyebrow" data-role="eyebrow">${escapeHtml(beat.eyebrow || '')}</div>
          <div class="ot-panel" data-role="panel">
            <div class="ot-panel-top">
              <div class="ot-dots"><span class="ot-dot"></span><span class="ot-dot"></span><span class="ot-dot"></span></div>
              <div class="ot-panel-tag">${escapeHtml(beat.tag || 'REAL WORKFLOW')}</div>
            </div>
            <div class="ot-ui-title">${escapeHtml(beat.title || '')}</div>
            <div class="ot-ui-desc">${escapeHtml(beat.desc || '')}</div>
            <div class="ot-action-bar">
              <div class="ot-cmd">${escapeHtml(beat.command || '')}</div>
              <div class="ot-btn" data-role="btn">
                <div class="ot-btn-fill" data-role="btn-fill" style="background:${ac.hex};"></div>
                <span class="ot-btn-label" data-role="btn-label">${escapeHtml(beat.buttonIdle || '开始执行')}</span>
              </div>
            </div>
            <div class="ot-result-strip" data-role="result" style="background:${ac.soft}; border-color:${ac.hex}; color:${skin.ink};">
              <span>${escapeHtml(beat.resultLeft || '已完成校验')}</span>
              <span style="color:${ac.hex}; font-family:'SF Mono',Menlo,monospace;">${escapeHtml(beat.resultRight || '0 误差')}</span>
            </div>
            <svg class="ot-cursor" data-role="cursor" viewBox="0 0 32 32" fill="none">
              <path d="M5 3L26 14.5L16.5 17.5L13.5 27L5 3Z" fill="#FFFFFF" stroke="#090B10" stroke-width="2.2" stroke-linejoin="round"/>
            </svg>
          </div>
        `;
      } else if (beat.kind === 'metric-tick') {
        const items = Array.isArray(beat.metrics) ? beat.metrics.slice(0, 2) : [];
        el.innerHTML = `
          <div class="ot-eyebrow" data-role="eyebrow">${escapeHtml(beat.eyebrow || '')}</div>
          <div class="ot-hero-line" style="font-size:${isPortrait ? 52 : 58}px; margin-bottom:36px;">${escapeHtml(beat.title || '')}</div>
          <div class="ot-metrics">
            ${items.map((m, mi) => `
              <div class="ot-metric-card" data-role="mcard-${mi}">
                <div class="ot-metric-k">${escapeHtml(m.label || '')}</div>
                <div class="ot-metric-v" data-role="mval-${mi}" style="color:${mi === 0 ? ac.hex : skin.ink};">${escapeHtml(m.prefix || '')}${escapeHtml(m.value)}${escapeHtml(m.suffix || '')}</div>
                <div class="ot-metric-note">${escapeHtml(m.note || '')}</div>
                <div class="ot-metric-bar"><div class="ot-metric-bar-fill" data-role="mbar-${mi}" style="background:${mi === 0 ? ac.hex : skin.inkSub}; width:0%;"></div></div>
              </div>
            `).join('')}
          </div>
        `;
      } else if (beat.kind === 'flow-relay') {
        const steps = Array.isArray(beat.steps) ? beat.steps.slice(0, 3) : [];
        el.innerHTML = `
          <div class="ot-eyebrow" data-role="eyebrow">${escapeHtml(beat.eyebrow || '')}</div>
          <div class="ot-hero-line" style="font-size:${isPortrait ? 50 : 56}px; margin-bottom:34px;">${escapeHtml(beat.title || '')}</div>
          <div class="ot-steps">
            ${steps.map((st, si) => `
              <div class="ot-step" data-role="step-${si}">
                <div class="ot-step-num" data-role="step-num-${si}">0${si + 1}</div>
                <div>
                  <div class="ot-step-title">${escapeHtml(st.title || '')}</div>
                  <div class="ot-step-desc">${escapeHtml(st.desc || '')}</div>
                </div>
              </div>
            `).join('')}
          </div>
        `;
      } else {
        const pills = Array.isArray(beat.pills) ? beat.pills : [];
        el.innerHTML = `
          <div class="ot-seal-box" data-role="seal-box">
            <div class="ot-eyebrow" data-role="eyebrow">${escapeHtml(beat.eyebrow || '')}</div>
            <div class="ot-hero-line" style="font-size:${isPortrait ? 56 : 64}px;">${escapeHtml(beat.title || '')}</div>
            <div class="ot-subline">${escapeHtml(beat.subline || '')}</div>
            <div class="ot-pill-row">
              ${pills.map((pl, pi) => `<span class="ot-pill" style="${pi === 0 ? `border-color:${ac.hex}; background:${ac.soft}; color:${ac.hex};` : ''}">${escapeHtml(pl)}</span>`).join('')}
            </div>
          </div>
        `;
      }

      world.appendChild(el);
      return { beat, el, accent: ac };
    });

    rootEl.appendChild(world);

    const subWrap = document.createElement('div');
    subWrap.className = 'ot-sub-wrap';
    subWrap.innerHTML = '<div class="ot-sub-pill" data-role="sub-pill"></div>';
    rootEl.appendChild(subWrap);
    const subPill = subWrap.querySelector('[data-role="sub-pill"]');

    // 自动构建摄影师运镜关键帧（未显式传 camera 时按每拍语义生成有呼吸与起伏的镜头轨迹）
    const camKeys = Array.isArray(plan.camera) && plan.camera.length
      ? plan.camera
      : beats.flatMap((b, i) => {
          const cx = spec.width / 2;
          const cy = (spec.height - spec.subtitleReserveBottom) / 2 + 24;
          const zStart = b.zoomStart || (i % 2 === 0 ? 1.0 : 1.06);
          const zHold = b.zoomHold || (b.kind === 'ui-press' ? 1.07 : 1.0);
          const mid = Math.min(b.end - 0.15, b.start + Math.min(0.65, (b.end - b.start) * 0.35));
          const list = [{ time: b.start, x: cx + (b.panX || 0), y: cy + (b.panY || 0), zoom: zStart, ease: 'expoInOut', shake: b.shake || 0 }];
          if (mid > b.start + 0.08) {
            list.push({ time: mid, x: cx, y: cy, zoom: zHold, ease: 'expoOut', shake: 0 });
          }
          return list;
        });

    const camera = createDirectorCamera(camKeys, { floatAmpPx: plan.floatAmpPx || 0 });

    function updateBeatContent(node, t) {
      const { beat, el, accent } = node;
      const local = Math.max(0, t - beat.start);
      const beatDur = Math.max(0.2, beat.end - beat.start);
      const transDur = Number(beat.transitionDur || 0.44);

      // 进场承接动画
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
          scale = lerp(0.92, 1.0, p);
          offsetY = lerp(26, 0, p);
          opacity = clamp(u / 0.42, 0, 1);
          blurPx = defocusWave(u, 6.0);
        }
      }

      // 离场前 0.24s 轻微蓄力虚出（为下一拍承接铺路）
      const tail = beat.end - t;
      const isLast = beat === beats[beats.length - 1];
      if (!isLast && tail < 0.24) {
        const outU = clamp(1 - tail / 0.24, 0, 1);
        scale *= lerp(1.0, beat.exitCarry === 'zoomThrough' ? 1.12 : 0.96, EASE.expoInOut(outU));
        opacity *= clamp(1 - outU * 0.9, 0, 1);
        blurPx = Math.max(blurPx, defocusWave(outU * 0.5, 5.5));
      }

      el.style.opacity = String(Number(opacity.toFixed(3)));
      el.style.transform = `translate3d(0, ${offsetY.toFixed(2)}px, 0) scale(${scale.toFixed(4)})`;
      el.style.filter = blurPx > 0.15 ? `blur(${blurPx.toFixed(2)}px)` : 'none';

      // 按拍型驱动内部真实交互状态
      if (beat.kind === 'inline-switch') {
        const flipAt = Number(beat.flipAt != null ? beat.flipAt : Math.min(1.05, beatDur * 0.34));
        const flipP = spring(Math.max(0, local - flipAt), 'snappy');
        const on = clamp(flipP, 0, 1);
        const toggle = el.querySelector('[data-role="toggle"]');
        const knob = el.querySelector('[data-role="knob"]');
        const beforeW = el.querySelector('[data-role="before-word"]');
        const afterW = el.querySelector('[data-role="after-word"]');
        if (toggle && knob) {
          toggle.style.background = on > 0.35 ? accent.hex : 'rgba(148, 163, 184, 0.24)';
          toggle.style.boxShadow = on > 0.35 ? `0 0 36px ${accent.glow}` : 'none';
          knob.style.transform = `translateX(${(on * 58).toFixed(1)}px)`;
        }
        if (beforeW && afterW) {
          beforeW.style.opacity = String(lerp(1.0, 0.34, on).toFixed(3));
          beforeW.style.textDecoration = on > 0.65 ? 'line-through' : 'none';
          afterW.style.opacity = String(lerp(0.32, 1.0, on).toFixed(3));
          afterW.style.transform = `scale(${lerp(0.95, 1.04, on).toFixed(3)})`;
        }
      } else if (beat.kind === 'ui-press') {
        const clickAt = Number(beat.clickAt != null ? beat.clickAt : Math.min(1.1, beatDur * 0.32));
        const pf = pressFill(Math.max(0, local - clickAt), 0.38);
        const btn = el.querySelector('[data-role="btn"]');
        const btnFill = el.querySelector('[data-role="btn-fill"]');
        const btnLabel = el.querySelector('[data-role="btn-label"]');
        const res = el.querySelector('[data-role="result"]');
        const cur = el.querySelector('[data-role="cursor"]');
        if (btn && btnFill) {
          btn.style.transform = `scale(${pf.pressScale.toFixed(4)})`;
          btn.style.borderColor = pf.fill > 0.2 ? accent.hex : skin.borderStrong;
          btn.style.boxShadow = pf.fill > 0.2 ? `0 0 32px ${accent.glow}` : 'none';
          btnFill.style.transform = `translate(-50%, -50%) scale(${pf.fill.toFixed(3)})`;
          if (btnLabel) {
            btnLabel.textContent = pf.fill > 0.55 ? (beat.buttonDone || '已就绪') : (beat.buttonIdle || '开始执行');
            btnLabel.style.color = pf.fill > 0.45 ? '#FFFFFF' : skin.ink;
          }
        }
        if (cur) {
          const approach = EASE.expoOut(invLerp(0.15, clickAt, local));
          const cx = lerp(180, isPortrait ? 690 : 900, approach);
          const cy = lerp(390, 266, approach);
          const curOpacity = local > clickAt + 0.55 ? clamp(1 - (local - clickAt - 0.55) / 0.25, 0, 1) : clamp(local / 0.2, 0, 1);
          cur.style.transform = `translate(${cx.toFixed(1)}px, ${cy.toFixed(1)}px) scale(${pf.pressScale.toFixed(3)})`;
          cur.style.opacity = String(curOpacity.toFixed(3));
        }
        if (res) {
          const rp = spring(Math.max(0, local - (clickAt + 0.28)), 'snappy');
          res.style.opacity = String(clamp(rp, 0, 1).toFixed(3));
          res.style.transform = `translateY(${lerp(20, 0, rp).toFixed(1)}px)`;
        }
      } else if (beat.kind === 'metric-tick') {
        const items = Array.isArray(beat.metrics) ? beat.metrics.slice(0, 2) : [];
        items.forEach((m, mi) => {
          const startAt = 0.22 + mi * 0.20;
          const valEl = el.querySelector(`[data-role="mval-${mi}"]`);
          const barEl = el.querySelector(`[data-role="mbar-${mi}"]`);
          const cardEl = el.querySelector(`[data-role="mcard-${mi}"]`);
          const val = tickNumber(Number(m.value || 0), Math.max(0, local - startAt), {
            startRatio: m.startRatio != null ? m.startRatio : 0.86,
            duration: 0.58,
            decimals: m.decimals || 0,
          });
          if (valEl) valEl.textContent = `${m.prefix || ''}${val}${m.suffix || ''}`;
          if (barEl) {
            const fillPct = Number(m.barPct != null ? m.barPct : 82) * EASE.expoOut(invLerp(startAt, startAt + 0.65, local));
            barEl.style.width = `${fillPct.toFixed(1)}%`;
          }
          if (cardEl && mi === 0) {
            cardEl.style.borderColor = accent.hex;
            cardEl.style.boxShadow = `0 22px 60px ${accent.soft}`;
          }
        });
      } else if (beat.kind === 'flow-relay') {
        const steps = Array.isArray(beat.steps) ? beat.steps.slice(0, 3) : [];
        const stepGap = Math.min(0.42, (beatDur * 0.45) / Math.max(1, steps.length));
        steps.forEach((_, si) => {
          const activeAt = 0.18 + si * stepGap;
          const p = spring(Math.max(0, local - activeAt), 'snappy');
          const on = clamp(p, 0, 1);
          const row = el.querySelector(`[data-role="step-${si}"]`);
          const num = el.querySelector(`[data-role="step-num-${si}"]`);
          if (row && num) {
            row.style.opacity = String(lerp(0.32, 1.0, on).toFixed(3));
            row.style.transform = `translateX(${lerp(24, 0, on).toFixed(1)}px)`;
            row.style.borderColor = on > 0.5 ? accent.hex : skin.border;
            num.style.background = on > 0.5 ? accent.hex : 'transparent';
            num.style.color = on > 0.5 ? '#FFFFFF' : skin.inkSub;
            num.style.borderColor = on > 0.5 ? accent.hex : skin.borderStrong;
          }
        });
      }
    }

    function seek(seconds) {
      const t = clamp(Number(seconds) || 0, 0, duration);
      const cam = camera.at(t);
      const cx = spec.width / 2;
      const cy = (spec.height - spec.subtitleReserveBottom) / 2 + 24;
      const tx = (cx - cam.x) * cam.zoom;
      const ty = (cy - cam.y) * cam.zoom;
      world.style.transform = `translate3d(${tx.toFixed(2)}px, ${ty.toFixed(2)}px, 0) scale(${cam.zoom.toFixed(4)})`;

      // 单色接力棒：按整片进度在顶部安全区优雅接力
      let activeBeat = null;
      for (let i = 0; i < beatNodes.length; i++) {
        const node = beatNodes[i];
        const isLast = i === beatNodes.length - 1;
        const active = t >= node.beat.start && (isLast ? t <= node.beat.end : t < node.beat.end);
        if (active) {
          activeBeat = node;
          node.el.style.display = 'flex';
          updateBeatContent(node, t);
        } else {
          // 防字糊铁律：非显示拍严格 display:none
          node.el.style.display = 'none';
        }
      }

      if (activeBeat) {
        aura.style.background = activeBeat.accent.hex;
        baton.style.background = activeBeat.accent.hex;
        const progress = clamp((t - activeBeat.beat.start) / Math.max(0.2, activeBeat.beat.end - activeBeat.beat.start), 0, 1);
        const w = lerp(96, isPortrait ? 320 : 440, EASE.expoOut(progress));
        baton.style.width = `${w.toFixed(1)}px`;
        baton.style.boxShadow = `0 0 24px ${activeBeat.accent.glow}`;
      }

      // 屏幕固定短字幕层（遵循 hide_sub 规则）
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
      const targets = activeNode.el.querySelectorAll('.ot-hero-line, .ot-panel, .ot-metrics, .ot-steps, .ot-seal-box');
      targets.forEach(node => {
        const rect = node.getBoundingClientRect();
        if (rect.width < 1 || rect.height < 1) return;
        if (rect.left < spec.safeX - 4) warnings.push(`左越安全区(${Math.round(rect.left)}px < ${spec.safeX}px)`);
        if (rect.right > spec.width - spec.safeX + 4) warnings.push(`右越安全区(${Math.round(rect.right)}px > ${spec.width - spec.safeX}px)`);
        if (rect.top < spec.safeTop - 4) warnings.push(`上越安全区(${Math.round(rect.top)}px < ${spec.safeTop}px)`);
        if (rect.bottom > safeBottomY + 6) warnings.push(`下探字幕留白区(${Math.round(rect.bottom)}px > ${safeBottomY}px)`);
      });

      const texts = activeNode.el.querySelectorAll('.ot-hero-line, .ot-ui-title, .ot-ui-desc, .ot-step-title, .ot-step-desc, .ot-metric-k');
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
      // 若窗口跨越拍段进场/离场强变形区，主动上报高速位移以触发按需动态模糊
      for (let i = 0; i < beats.length; i++) {
        const b = beats[i];
        if ((t0 <= b.start + 0.35 && t1 >= b.start) || (t0 <= b.end && t1 >= b.end - 0.22)) {
          maxPx = Math.max(maxPx, 48);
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
    SKINS,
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
