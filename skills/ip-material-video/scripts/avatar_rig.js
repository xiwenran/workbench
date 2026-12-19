/**
 * ip-material-video 同舞台 PNGTuber 轻量挂件模块（avatar_rig.js）
 * 单一事实源：读取 assets/avatar/anchors.json（由 build_video.py 注入或自动回退），
 * 挂入 keynote_stage.js 同一 DOM 舞台，实现：
 *   1. 一次 render_fast.py 极速出带小人成片（零二次重编）；
 *   2. 2 秒 stills_sheet.py 联系表直接所见即所得；
 *   3. 暴露 getDockRect() 供 window.__inspect(t) 实时校验 0 压主卡 / 0 压字幕；
 *   4. 按语义色（blue/amber/coral/emerald/ochre 或 #RRGGBB）动态着色声波环与电平柱。
 */
(function (global) {
  'use strict';
  if (global && global.IPAvatarRig) return;

  const DEFAULT_ANCHORS = {
    canvasSize: 512,
    poses: {
      idle: { file: 'idle_nomouth.png', mx: 250, my: 290, lx: 208, ly: 250, rx: 292, ry: 250 },
      talk: { file: 'talk_nomouth.png', mx: 240, my: 294, lx: 198, ly: 250, rx: 282, ry: 250 },
      think: { file: 'think_nomouth.png', mx: 276, my: 294, lx: 224, ly: 250, rx: 304, ry: 248 },
      point: { file: 'point_nomouth.png', mx: 262, my: 296, lx: 224, ly: 250, rx: 302, ry: 250 },
    },
    accents: {
      blue: { hex: '#3B82F6', ring: 'rgba(59, 130, 246, 0.72)', glow: 'rgba(59, 130, 246, 0.30)' },
      amber: { hex: '#F59E0B', ring: 'rgba(245, 158, 11, 0.78)', glow: 'rgba(245, 158, 11, 0.32)' },
      coral: { hex: '#F43F5E', ring: 'rgba(244, 63, 94, 0.76)', glow: 'rgba(244, 63, 94, 0.30)' },
      emerald: { hex: '#10B981', ring: 'rgba(16, 185, 129, 0.74)', glow: 'rgba(16, 185, 129, 0.30)' },
      ochre: { hex: '#D97706', ring: 'rgba(217, 119, 6, 0.74)', glow: 'rgba(217, 119, 6, 0.28)' },
    },
    defaultPoseAccent: { idle: 'blue', talk: 'blue', think: 'amber', point: 'emerald' },
  };

  function clamp(v, lo, hi) {
    return Math.max(lo, Math.min(hi, v));
  }

  function easeOutBack(x) {
    const c1 = 1.70158;
    const c3 = c1 + 1;
    return 1 + c3 * Math.pow(x - 1, 3) + c1 * Math.pow(x - 1, 2);
  }

  function easeInOutCubic(x) {
    return x < 0.5 ? 4 * x * x * x : 1 - Math.pow(-2 * x + 2, 3) / 2;
  }

  function hexToRgba(hex, alpha) {
    const clean = String(hex || '').replace('#', '').trim();
    if (!/^[0-9a-fA-F]{6}$/.test(clean)) return `rgba(59, 130, 246, ${alpha})`;
    const r = parseInt(clean.slice(0, 2), 16);
    const g = parseInt(clean.slice(2, 4), 16);
    const b = parseInt(clean.slice(4, 6), 16);
    return `rgba(${r}, ${g}, ${b}, ${alpha})`;
  }

  function resolveAccent(accentKey, poseName, anchors) {
    const map = (anchors && anchors.accents) || DEFAULT_ANCHORS.accents;
    const defMap = (anchors && anchors.defaultPoseAccent) || DEFAULT_ANCHORS.defaultPoseAccent;
    const key = accentKey || defMap[poseName] || 'blue';
    if (map[key]) return map[key];
    if (String(key).startsWith('#')) {
      return { hex: key, ring: hexToRgba(key, 0.76), glow: hexToRgba(key, 0.30) };
    }
    return map.blue || DEFAULT_ANCHORS.accents.blue;
  }

  // 全片任意时长自然眨眼判定（确定性函数，~3.2s 周期带轻微节奏变化）
  function isBlinkingAt(t) {
    if (t < 0.8) return false;
    const cycle = Math.floor(t / 3.25);
    const jitter = Math.sin(cycle * 1.91 + 0.7) * 0.45;
    const blinkStart = cycle * 3.25 + 1.45 + jitter;
    return t >= blinkStart && t < blinkStart + 0.13;
  }

  function mountAvatar(viewportEl, avatarCfg, spec) {
    if (!avatarCfg || !avatarCfg.enabled) return null;

    const anchors = avatarCfg.anchors || DEFAULT_ANCHORS;
    const posesCfg = anchors.poses || DEFAULT_ANCHORS.poses;
    const isPortrait = spec && spec.aspect === '3:4';
    const dockCfg = avatarCfg.dock || {};
    const dockSize = Number(dockCfg.size || (isPortrait ? 160 : 206));
    const rigSize = Math.round(dockSize * 0.92);
    const rightPx = Number(dockCfg.right != null ? dockCfg.right : (isPortrait ? 26 : 36));
    const bottomPx = Number(dockCfg.bottom != null ? dockCfg.bottom : (isPortrait ? 160 : 34));
    const baseDir = String(avatarCfg.assetsDir || '../assets/avatar').replace(/\/+$/, '');
    const segments = Array.isArray(avatarCfg.segments) ? avatarCfg.segments : [];
    const env = Array.isArray(avatarCfg.env) ? avatarCfg.env : [];
    const envFps = Number(avatarCfg.fps || 30);

    if (!document.getElementById('ip-avatar-rig-style')) {
      const style = document.createElement('style');
      style.id = 'ip-avatar-rig-style';
      style.textContent = `
        #avatar-dock {
          position: absolute;
          display: none;
          align-items: center;
          justify-content: center;
          transform-origin: center bottom;
          pointer-events: none;
          z-index: 48;
          will-change: transform, opacity;
        }
        #avatar-voice-ring {
          position: absolute;
          left: 16%;
          right: 16%;
          bottom: -4px;
          height: 10px;
          border-radius: 999px;
          pointer-events: none;
          opacity: 0;
          border: none;
          background: radial-gradient(ellipse at center, rgba(59, 130, 246, 0.52) 0%, rgba(59, 130, 246, 0) 74%);
          filter: blur(4px);
          transition: none;
        }
        #avatar-card {
          position: relative;
          width: 100%;
          height: 100%;
          display: flex;
          align-items: flex-end;
          justify-content: center;
          background: transparent;
          border: none;
          overflow: visible;
        }
        #avatar-rig {
          position: relative;
          transform-origin: 50% 96%;
          will-change: transform;
        }
        #avatar-rig img.avatar-pose {
          position: absolute;
          left: 0;
          bottom: -3px;
          width: 100%;
          height: 100%;
          object-fit: contain;
          opacity: 0;
          pointer-events: none;
          user-select: none;
          filter: drop-shadow(0 8px 16px rgba(15, 23, 42, 0.20));
        }
        #avatar-face-svg {
          position: absolute;
          left: 0;
          bottom: -3px;
          width: 100%;
          height: 100%;
          pointer-events: none;
        }
        #avatar-audio-bars {
          position: absolute;
          right: 6px;
          bottom: 4px;
          display: flex;
          align-items: flex-end;
          gap: 3px;
          height: 14px;
          padding: 0;
          border-radius: 0;
          background: transparent;
          opacity: 0;
        }
        #avatar-audio-bars span {
          display: block;
          width: 3px;
          height: 4px;
          border-radius: 2px;
          background: #3B82F6;
        }
      `;
      document.head.appendChild(style);
    }

    const dock = document.createElement('div');
    dock.id = 'avatar-dock';
    dock.style.width = `${dockSize}px`;
    dock.style.height = `${dockSize}px`;
    dock.style.right = `${rightPx}px`;
    dock.style.bottom = `${bottomPx}px`;

    const poseKeys = ['idle', 'talk', 'think', 'point'];
    const imgsHtml = poseKeys
      .map(k => {
        const fname = (posesCfg[k] && posesCfg[k].file) || `${k}_nomouth.png`;
        return `<img data-avatar-pose="${k}" class="avatar-pose" src="${baseDir}/${fname}" alt="${k}" />`;
      })
      .join('');

    dock.innerHTML = `
      <div id="avatar-voice-ring"></div>
      <div id="avatar-card">
        <div id="avatar-rig" style="width:${rigSize}px; height:${rigSize}px;">
          ${imgsHtml}
          <svg id="avatar-face-svg" viewBox="0 0 512 512" xmlns="http://www.w3.org/2000/svg">
            <g data-role="blink-layer" opacity="0">
              <ellipse data-role="eye-mask-l" cx="208" cy="250" rx="13" ry="20" fill="#FFFFFF" />
              <ellipse data-role="eye-mask-r" cx="292" cy="250" rx="13" ry="20" fill="#FFFFFF" />
              <path data-role="eye-lid-l" d="" fill="none" stroke="#1A1A1A" stroke-width="5.2" stroke-linecap="round" />
              <path data-role="eye-lid-r" d="" fill="none" stroke="#1A1A1A" stroke-width="5.2" stroke-linecap="round" />
            </g>
            <g data-role="mouth-layer">
              <path data-role="mouth-fill" d="" fill="#E89A9A" opacity="0" />
              <path data-role="mouth-tongue" d="" fill="#F7C2C2" opacity="0" />
              <path data-role="mouth-stroke" d="" fill="none" stroke="#1A1A1A" stroke-width="4.6" stroke-linecap="round" stroke-linejoin="round" />
            </g>
          </svg>
        </div>
        <div id="avatar-audio-bars">
          <span data-bar="0"></span>
          <span data-bar="1"></span>
          <span data-bar="2"></span>
        </div>
      </div>
    `;
    viewportEl.appendChild(dock);

    const ring = dock.querySelector('#avatar-voice-ring');
    const rig = dock.querySelector('#avatar-rig');
    const poseEls = {};
    poseKeys.forEach(k => {
      poseEls[k] = dock.querySelector(`[data-avatar-pose="${k}"]`);
    });
    const barEls = [0, 1, 2].map(i => dock.querySelector(`[data-bar="${i}"]`));
    const blinkLayer = dock.querySelector('[data-role="blink-layer"]');
    const eyeMaskL = dock.querySelector('[data-role="eye-mask-l"]');
    const eyeMaskR = dock.querySelector('[data-role="eye-mask-r"]');
    const eyeLidL = dock.querySelector('[data-role="eye-lid-l"]');
    const eyeLidR = dock.querySelector('[data-role="eye-lid-r"]');
    const mouthFill = dock.querySelector('[data-role="mouth-fill"]');
    const mouthTongue = dock.querySelector('[data-role="mouth-tongue"]');
    const mouthStroke = dock.querySelector('[data-role="mouth-stroke"]');

    function getRawEnv(t) {
      if (!env.length) return 0.0;
      const baseIdx = Math.floor((t + 0.07) * envFps);
      const i0 = clamp(baseIdx, 0, env.length - 1);
      const i1 = clamp(baseIdx + 1, 0, env.length - 1);
      return Math.max(Number(env[i0] || 0), Number(env[i1] || 0));
    }

    function drawMouth(mx, my, open, widthMod, isThink) {
      if (open < 0.08) {
        mouthFill.setAttribute('opacity', '0');
        mouthTongue.setAttribute('opacity', '0');
        if (isThink) {
          mouthStroke.setAttribute('d', `M ${mx - 10} ${my + 1} Q ${mx} ${my - 4} ${mx + 10} ${my + 2}`);
        } else {
          mouthStroke.setAttribute('d', `M ${mx - 14} ${my - 2} Q ${mx} ${my + 8} ${mx + 14} ${my - 2}`);
        }
        return;
      }
      const hw = (11 + open * 8) * widthMod;
      const hh = 4 + open * 16;
      const topY = my - hh * 0.34;
      const botY = my + hh * 0.78;
      const dOutline =
        `M ${(mx - hw).toFixed(1)} ${topY.toFixed(1)} ` +
        `Q ${mx.toFixed(1)} ${(topY - 2 + open * 2.5).toFixed(1)} ${(mx + hw).toFixed(1)} ${topY.toFixed(1)} ` +
        `Q ${(mx + hw * 0.82).toFixed(1)} ${botY.toFixed(1)} ${mx.toFixed(1)} ${botY.toFixed(1)} ` +
        `Q ${(mx - hw * 0.82).toFixed(1)} ${botY.toFixed(1)} ${(mx - hw).toFixed(1)} ${topY.toFixed(1)} Z`;
      mouthFill.setAttribute('d', dOutline);
      mouthFill.setAttribute('opacity', '0.92');
      mouthStroke.setAttribute('d', dOutline);

      if (open > 0.38) {
        const thw = hw * 0.62;
        const ty = botY - hh * 0.36;
        const dTongue =
          `M ${(mx - thw).toFixed(1)} ${(botY - 2).toFixed(1)} ` +
          `Q ${mx.toFixed(1)} ${ty.toFixed(1)} ${(mx + thw).toFixed(1)} ${(botY - 2).toFixed(1)} ` +
          `Q ${mx.toFixed(1)} ${(botY + 1).toFixed(1)} ${(mx - thw).toFixed(1)} ${(botY - 2).toFixed(1)} Z`;
        mouthTongue.setAttribute('d', dTongue);
        mouthTongue.setAttribute('opacity', '0.9');
      } else {
        mouthTongue.setAttribute('opacity', '0');
      }
    }

    function drawBlink(anchor, blinking) {
      if (!blinking) {
        blinkLayer.setAttribute('opacity', '0');
        return;
      }
      blinkLayer.setAttribute('opacity', '1');
      eyeMaskL.setAttribute('cx', anchor.lx);
      eyeMaskL.setAttribute('cy', anchor.ly);
      eyeMaskR.setAttribute('cx', anchor.rx);
      eyeMaskR.setAttribute('cy', anchor.ry);
      eyeLidL.setAttribute('d', `M ${anchor.lx - 11} ${anchor.ly + 2} Q ${anchor.lx} ${anchor.ly - 7} ${anchor.lx + 11} ${anchor.ly + 2}`);
      eyeLidR.setAttribute('d', `M ${anchor.rx - 11} ${anchor.ry + 2} Q ${anchor.rx} ${anchor.ry - 7} ${anchor.rx + 11} ${anchor.ry + 2}`);
    }

    function findSegment(t) {
      for (let i = 0; i < segments.length; i++) {
        const s = segments[i];
        const isLast = i === segments.length - 1;
        if (t >= s.start && (isLast ? t <= s.end : t < s.end)) return s;
      }
      return null;
    }

    let currentVisible = false;

    function seek(seconds) {
      const t = Math.max(0, Number(seconds) || 0);
      const seg = findSegment(t);
      if (!seg || !seg.visible) {
        currentVisible = false;
        dock.style.display = 'none';
        dock.style.opacity = '0';
        return;
      }

      currentVisible = true;
      dock.style.display = 'flex';

      const segDock = String(seg.dock || 'right');
      const isHero = segDock === 'hero';
      const activeSize = isHero ? Math.round(dockSize * 1.35) : dockSize;
      const activeRigSize = Math.round(activeSize * 0.92);
      dock.style.width = `${activeSize}px`;
      dock.style.height = `${activeSize}px`;
      rig.style.width = `${activeRigSize}px`;
      rig.style.height = `${activeRigSize}px`;
      if (segDock === 'left') {
        dock.style.left = `${rightPx}px`;
        dock.style.right = 'auto';
      } else {
        dock.style.right = `${isHero ? Math.round(rightPx * 1.35) : rightPx}px`;
        dock.style.left = 'auto';
      }
      dock.dataset.activeDock = segDock;

      let vis = 1.0;
      let dockScale = 1.0;
      let dockY = 0;
      if (seg.fadeIn && t - seg.start < 0.34) {
        const p = clamp((t - seg.start) / 0.34, 0, 1);
        vis = clamp(p * 1.4, 0, 1);
        dockScale = 0.78 + 0.22 * easeOutBack(p);
        dockY = (1 - easeOutBack(p)) * 24;
      } else if (seg.fadeOut && seg.end - t < 0.28) {
        const p = clamp((seg.end - t) / 0.28, 0, 1);
        vis = easeInOutCubic(p);
        dockScale = 0.86 + 0.14 * vis;
        dockY = (1 - vis) * 20;
      }
      dock.style.opacity = vis.toFixed(4);
      dock.style.transform = `translate3d(0, ${dockY.toFixed(2)}px, 0) scale(${dockScale.toFixed(4)})`;

      const poseName = posesCfg[seg.pose] ? seg.pose : 'idle';
      const anchor = posesCfg[poseName] || DEFAULT_ANCHORS.poses.idle;
      const accentObj = resolveAccent(seg.accent, poseName, anchors);

      const v = getRawEnv(t);
      const speaking = v > 0.12;
      const syllWave = 0.52 + 0.48 * Math.sin(t * 34.5 + Math.sin(t * 11.2) * 1.4);
      const mouthOpen = speaking ? clamp(v * (0.28 + 0.88 * syllWave), 0.06, 1.0) : 0.0;
      const widthMod = 0.86 + 0.26 * Math.cos(t * 21.0);

      drawMouth(anchor.mx, anchor.my, mouthOpen, widthMod, poseName === 'think');
      drawBlink(anchor, isBlinkingAt(t));

      // 确定性切段微弹（不依赖跨帧可变全局状态，任意跳帧一致）
      let switchSX = 1.0;
      let switchSY = 1.0;
      const dtSeg = t - seg.start;
      if (dtSeg >= 0 && dtSeg < 0.13) {
        const k = Math.sin((dtSeg / 0.13) * Math.PI);
        switchSY = 1.0 + 0.036 * k;
        switchSX = 1.0 - 0.024 * k;
      }

      const breath = Math.sin(t * 2.4) * 0.014;
      const swayAmp = poseName === 'think' ? 3.2 : (speaking ? 2.6 : 1.3);
      const swayDeg = Math.sin(t * 2.7) * swayAmp + (speaking ? Math.sin(t * 8.4) * v * 1.2 : 0);
      const talkBounceY = speaking ? -Math.min(5.5, v * 5.5) * (0.35 + 0.65 * syllWave) : 0;
      const floatY = Math.sin(t * 2.4 - 0.5) * 1.8;

      const finalSX = (1 + breath * 0.45) * switchSX;
      const finalSY = (1 + breath + (speaking ? mouthOpen * 0.02 : 0)) * switchSY;
      const finalY = floatY + talkBounceY;

      rig.style.transform = `translate3d(0, ${finalY.toFixed(2)}px, 0) rotate(${swayDeg.toFixed(2)}deg) scale(${finalSX.toFixed(4)}, ${finalSY.toFixed(4)})`;

      poseKeys.forEach(k => {
        if (poseEls[k]) poseEls[k].style.opacity = k === poseName ? '1' : '0';
      });

      // 无框自然融合：不说话时底弧与声波完全隐身，说话时仅亮极轻脚底语义光晕与细声波
      ring.style.background = `radial-gradient(ellipse at center, ${accentObj.ring} 0%, rgba(0, 0, 0, 0) 74%)`;
      const ringOp = speaking ? clamp((v - 0.12) * 0.95, 0, 0.65) : 0;
      ring.style.opacity = ringOp.toFixed(3);
      ring.style.transform = `scaleX(${(0.92 + v * 0.22).toFixed(4)})`;

      const barsWrap = dock.querySelector('#avatar-audio-bars');
      if (barsWrap) {
        barsWrap.style.opacity = speaking ? clamp((v - 0.12) * 1.15, 0, 0.78).toFixed(3) : '0';
      }

      const heights = [
        3 + Math.round(v * 9 * (0.45 + 0.55 * Math.abs(Math.sin(t * 16.0)))),
        3 + Math.round(v * 11 * (0.45 + 0.55 * Math.abs(Math.sin(t * 19.5 + 1.1)))),
        3 + Math.round(v * 8 * (0.45 + 0.55 * Math.abs(Math.sin(t * 13.5 + 2.3)))),
      ];
      barEls.forEach((bar, idx) => {
        if (!bar) return;
        bar.style.height = `${heights[idx]}px`;
        bar.style.background = accentObj.hex;
      });
    }

    return {
      seek,
      dockSize,
      bottomPx,
      rightPx,
      isVisibleAt(t) {
        const s = findSegment(Math.max(0, Number(t) || 0));
        return Boolean(s && s.visible);
      },
      isVisible() {
        return currentVisible;
      },
      getDockRect() {
        if (!currentVisible) return null;
        return dock.getBoundingClientRect();
      },
    };
  }

  const api = { DEFAULT_ANCHORS, mountAvatar, resolveAccent };
  if (global) global.IPAvatarRig = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
