/**
 * ip-material-video 独立动态标注层（annotations.js）
 * 支持：
 *   - circle    手绘椭圆圈选（SVG 描边动画）
 *   - highlight 荧光笔扫划（水平揭示动画）
 *   - arrow     弯曲引导箭头（实线/虚线描边 + 落笔箭头）
 *   - stamp     斜拍印章（弹簧拍落动画）
 *   - callout   悬浮批注条（自动避让底部字幕区）
 *
 * 严格 3 色约束：所有标注自动继承当前皮肤唯一 solidAccent，绝不引入多余杂色；
 * mono-minimal / apple-* 皮肤默认克制关闭，除非 beat.forceAnnotations === true。
 */
(function (global) {
  'use strict';

  const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
  const lerp = (a, b, t) => a + (b - a) * t;
  const invLerp = (a, b, v) => (Math.abs(b - a) < 1e-9 ? (v >= b ? 1 : 0) : clamp((v - a) / (b - a), 0, 1));

  function easeOutCubic(t) {
    const u = clamp(t, 0, 1);
    return 1 - Math.pow(1 - u, 3);
  }

  function springPop(dt, duration, bounce) {
    if (dt <= 0) return 0;
    const d = Math.max(0.14, duration || 0.42);
    const b = clamp(bounce == null ? 0.22 : bounce, 0, 0.5);
    const w0 = (2 * Math.PI) / d;
    const zeta = Math.max(0.28, 1 - b);
    const wd = w0 * Math.sqrt(Math.max(0.01, 1 - zeta * zeta));
    const decay = Math.exp(-zeta * w0 * dt);
    return 1 - decay * (Math.cos(wd * dt) + ((zeta * w0) / wd) * Math.sin(wd * dt));
  }

  function escapeHtml(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function mount(beatEl, annotations, ctx) {
    const list = Array.isArray(annotations) ? annotations.filter(Boolean) : [];
    if (!list.length) return null;

    const skin = (ctx && ctx.skin) || {};
    const beat = (ctx && ctx.beat) || {};
    if (skin.annotationsDefault === false && !beat.forceAnnotations) {
      return null;
    }

    const spec = (ctx && ctx.spec) || { width: 1080, height: 1440 };
    const W = spec.width;
    const H = spec.height;
    const accentHex = (ctx && ctx.accent && ctx.accent.hex) || skin.solidAccent || '#165DFF';
    const accentSoft = (ctx && ctx.accent && ctx.accent.soft) || skin.accentSoft || 'rgba(22, 93, 255, 0.18)';
    const inkColor = skin.ink || '#141824';
    const surfaceColor = skin.surface || '#FFFFFF';

    const layer = document.createElement('div');
    layer.className = 'ks-anno-layer';
    beatEl.appendChild(layer);

    const svgNS = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(svgNS, 'svg');
    svg.setAttribute('viewBox', `0 0 ${W} ${H}`);
    svg.setAttribute('width', String(W));
    svg.setAttribute('height', String(H));
    svg.style.cssText = 'position:absolute; inset:0; width:100%; height:100%; overflow:visible; pointer-events:none;';
    layer.appendChild(svg);

    const items = [];

    function buildCirclePath(cx, cy, rx, ry) {
      const d = [
        `M ${(cx - rx * 0.92).toFixed(1)} ${(cy + ry * 0.08).toFixed(1)}`,
        `C ${(cx - rx * 1.02).toFixed(1)} ${(cy - ry * 1.06).toFixed(1)}, ${(cx + rx * 0.88).toFixed(1)} ${(cy - ry * 1.04).toFixed(1)}, ${(cx + rx * 0.98).toFixed(1)} ${(cy - ry * 0.04).toFixed(1)}`,
        `C ${(cx + rx * 1.06).toFixed(1)} ${(cy + ry * 0.96).toFixed(1)}, ${(cx - rx * 0.82).toFixed(1)} ${(cy + ry * 1.08).toFixed(1)}, ${(cx - rx * 0.95).toFixed(1)} ${(cy + ry * 0.24).toFixed(1)}`,
      ].join(' ');
      const perim = Math.max(24, Math.round(2 * Math.PI * Math.sqrt((rx * rx + ry * ry) / 2) * 1.15));
      return { d, perim };
    }

    function buildArrowGeometry(x1, y1, x2, y2, bend) {
      const mx = (x1 + x2) / 2 - (y2 - y1) * bend;
      const my = (y1 + y2) / 2 + (x2 - x1) * bend;
      const d = `M ${x1.toFixed(1)} ${y1.toFixed(1)} Q ${mx.toFixed(1)} ${my.toFixed(1)}, ${x2.toFixed(1)} ${y2.toFixed(1)}`;
      const approxLen = Math.max(16, Math.round(Math.hypot(x2 - x1, y2 - y1) * 1.25));
      const angle = Math.atan2(y2 - my, x2 - mx);
      const headLen = 22;
      const ax1 = x2 - headLen * Math.cos(angle - Math.PI / 6);
      const ay1 = y2 - headLen * Math.sin(angle - Math.PI / 6);
      const ax2 = x2 - headLen * Math.cos(angle + Math.PI / 6);
      const ay2 = y2 - headLen * Math.sin(angle + Math.PI / 6);
      const headD = `M ${ax1.toFixed(1)} ${ay1.toFixed(1)} L ${x2.toFixed(1)} ${y2.toFixed(1)} L ${ax2.toFixed(1)} ${ay2.toFixed(1)}`;
      return { d, approxLen, headD };
    }

    list.forEach((cfg, idx) => {
      const type = String(cfg.type || '').toLowerCase();
      const isMediaSpace = String(cfg.space || beat.annotationSpace || 'stage').toLowerCase() === 'media';
      const resolvedLocalAt = (cfg._resolvedLocalAt != null && Number.isFinite(Number(cfg._resolvedLocalAt)))
        ? Number(cfg._resolvedLocalAt)
        : null;
      const at = Number(cfg.at != null ? cfg.at : 0.35 + idx * 0.25);
      const dur = Math.max(0.18, Number(cfg.dur || 0.42));
      const until = cfg.until != null && Number.isFinite(Number(cfg.until)) ? Number(cfg.until) : null;

      if (type === 'circle') {
        const cx = (Number(cfg.x != null ? cfg.x : 50) / 100) * W;
        const cy = (Number(cfg.y != null ? cfg.y : 50) / 100) * H;
        const rx = Math.max(24, ((Number(cfg.w != null ? cfg.w : 18) / 100) * W) / 2);
        const ry = Math.max(18, ((Number(cfg.h != null ? cfg.h : 7) / 100) * H) / 2);
        const sw = Number(cfg.strokeWidth || 6.5);
        const { d, perim } = buildCirclePath(cx, cy, rx, ry);
        const path = document.createElementNS(svgNS, 'path');
        path.setAttribute('d', d);
        path.setAttribute('fill', 'none');
        path.setAttribute('stroke', accentHex);
        path.setAttribute('stroke-width', String(sw));
        path.setAttribute('stroke-linecap', 'round');
        path.setAttribute('stroke-dasharray', String(perim));
        path.setAttribute('stroke-dashoffset', String(perim));
        svg.appendChild(path);
        items.push({ type, cfg, isMediaSpace, node: path, perim, sw, at, until, resolvedLocalAt, dur });
      } else if (type === 'highlight') {
        const x = (Number(cfg.x != null ? cfg.x : 20) / 100) * W;
        const y = (Number(cfg.y != null ? cfg.y : 50) / 100) * H;
        const w = (Number(cfg.w != null ? cfg.w : 26) / 100) * W;
        const h = Math.max(14, (Number(cfg.h != null ? cfg.h : 2.6) / 100) * H);
        const div = document.createElement('div');
        div.style.cssText = `
          position:absolute; left:${x.toFixed(1)}px; top:${y.toFixed(1)}px;
          width:${w.toFixed(1)}px; height:${h.toFixed(1)}px;
          background:${accentSoft}; border-radius:8px;
          clip-path:inset(0 100% 0 0);
        `;
        layer.appendChild(div);
        items.push({ type, cfg, isMediaSpace, node: div, at, until, resolvedLocalAt, dur });
      } else if (type === 'arrow') {
        const from = Array.isArray(cfg.from) ? cfg.from : [35, 72];
        const to = Array.isArray(cfg.to) ? cfg.to : [54, 58];
        const x1 = (Number(from[0]) / 100) * W;
        const y1 = (Number(from[1]) / 100) * H;
        const x2 = (Number(to[0]) / 100) * W;
        const y2 = (Number(to[1]) / 100) * H;
        const bend = Number(cfg.bend != null ? cfg.bend : -0.22);
        const sw = Number(cfg.strokeWidth || 5.5);
        const { d, approxLen, headD } = buildArrowGeometry(x1, y1, x2, y2, bend);
        const path = document.createElementNS(svgNS, 'path');
        path.setAttribute('d', d);
        path.setAttribute('fill', 'none');
        path.setAttribute('stroke', accentHex);
        path.setAttribute('stroke-width', String(sw));
        path.setAttribute('stroke-linecap', 'round');
        if (cfg.dashed) {
          path.setAttribute('stroke-dasharray', '12 10');
          path.style.opacity = '0';
        } else {
          path.setAttribute('stroke-dasharray', String(approxLen));
          path.setAttribute('stroke-dashoffset', String(approxLen));
        }
        svg.appendChild(path);

        const head = document.createElementNS(svgNS, 'path');
        head.setAttribute('d', headD);
        head.setAttribute('fill', 'none');
        head.setAttribute('stroke', accentHex);
        head.setAttribute('stroke-width', String(sw));
        head.setAttribute('stroke-linecap', 'round');
        head.setAttribute('stroke-linejoin', 'round');
        head.style.opacity = '0';
        svg.appendChild(head);
        items.push({ type, cfg, isMediaSpace, node: path, head, len: approxLen, bend, dashed: Boolean(cfg.dashed), at, until, resolvedLocalAt, dur });
      } else if (type === 'stamp') {
        const x = (Number(cfg.x != null ? cfg.x : 74) / 100) * W;
        const y = (Number(cfg.y != null ? cfg.y : 28) / 100) * H;
        const rot = Number(cfg.rotate != null ? cfg.rotate : -5);
        const filled = Boolean(cfg.filled);
        const div = document.createElement('div');
        div.innerHTML = escapeHtml(cfg.text || '重点');
        div.style.cssText = `
          position:absolute; left:${x.toFixed(1)}px; top:${y.toFixed(1)}px;
          transform:translate(-50%, -50%) rotate(${rot}deg) scale(1.6);
          opacity:0; white-space:nowrap;
          font-family:"DouyinSans","PingFang SC",sans-serif;
          font-size:${Number(cfg.fontSize || 34)}px; font-weight:700;
          padding:11px 28px; border-radius:18px;
          background:${filled ? accentHex : surfaceColor};
          color:${filled ? '#FFFFFF' : accentHex};
          border:${filled ? 'none' : `3.5px solid ${accentHex}`};
          box-shadow:0 14px 32px ${accentSoft};
        `;
        layer.appendChild(div);
        items.push({ type, cfg, isMediaSpace, node: div, rot, at, until, resolvedLocalAt, dur });
      } else if (type === 'callout') {
        const x = (Number(cfg.x != null ? cfg.x : 34) / 100) * W;
        // 严格避开底部字幕安全区（最多下探到画高 76%）
        const clampedY = clamp(Number(cfg.y != null ? cfg.y : 68), 12, 76);
        const y = (clampedY / 100) * H;
        const rot = Number(cfg.rotate != null ? cfg.rotate : -1.5);
        const useAccentBg = Boolean(cfg.accentBg);
        const bg = useAccentBg ? accentHex : inkColor;
        const fg = '#FFFFFF';
        const div = document.createElement('div');
        div.innerHTML = escapeHtml(cfg.text || '');
        div.style.cssText = `
          position:absolute; left:${x.toFixed(1)}px; top:${y.toFixed(1)}px;
          transform:translate(-50%, -50%) rotate(${rot}deg) scale(0.84);
          opacity:0; white-space:nowrap;
          font-family:"PingFang SC",sans-serif;
          font-size:${Number(cfg.fontSize || 28)}px; font-weight:600;
          padding:16px 32px; border-radius:20px;
          background:${bg}; color:${fg};
          box-shadow:0 18px 40px rgba(15, 23, 42, 0.22);
        `;
        layer.appendChild(div);
        items.push({ type, cfg, isMediaSpace, node: div, rot, at, until, resolvedLocalAt, dur });
      }
    });

    function isInsideClip(px, py, clip) {
      if (!clip) return true;
      return px >= clip.left - 8 && px <= clip.right + 8 && py >= clip.top - 8 && py <= clip.bottom + 8;
    }

    function update(stageT, local, beatDur, mediaBox) {
      const curT = (local != null && Number.isFinite(Number(local))) ? Number(local) : stageT;
      items.forEach(it => {
        const dt = (it.resolvedLocalAt != null && local != null && Number.isFinite(Number(local)))
          ? (Number(local) - it.resolvedLocalAt)
          : (stageT - it.at);
        const fadeOut = (it.until != null && curT > it.until)
          ? clamp(1 - (curT - it.until) / 0.22, 0, 1)
          : 1;

        let visibleInMedia = true;
        if (it.isMediaSpace && mediaBox && mediaBox.w > 0 && mediaBox.h > 0) {
          const mb = mediaBox;
          const cfg = it.cfg;
          if (it.type === 'circle') {
            const cx = mb.left + (Number(cfg.x != null ? cfg.x : 50) / 100) * mb.w;
            const cy = mb.top + (Number(cfg.y != null ? cfg.y : 50) / 100) * mb.h;
            const rx = Math.max(18, ((Number(cfg.w != null ? cfg.w : 18) / 100) * mb.w) / 2);
            const ry = Math.max(14, ((Number(cfg.h != null ? cfg.h : 7) / 100) * mb.h) / 2);
            const { d, perim } = buildCirclePath(cx, cy, rx, ry);
            it.node.setAttribute('d', d);
            it.node.setAttribute('stroke-dasharray', String(perim));
            it.perim = perim;
            visibleInMedia = isInsideClip(cx, cy, mb.clip);
          } else if (it.type === 'highlight') {
            let hx = mb.left + (Number(cfg.x != null ? cfg.x : 20) / 100) * mb.w;
            let hy = mb.top + (Number(cfg.y != null ? cfg.y : 50) / 100) * mb.h;
            let hw = (Number(cfg.w != null ? cfg.w : 26) / 100) * mb.w;
            let hh = Math.max(14, (Number(cfg.h != null ? cfg.h : 2.6) / 100) * mb.h);
            visibleInMedia = isInsideClip(hx + hw * 0.5, hy + hh * 0.5, mb.clip);
            if (mb.clip) {
              const nx0 = Math.max(mb.clip.left, hx);
              const ny0 = Math.max(mb.clip.top, hy);
              const nx1 = Math.min(mb.clip.right, hx + hw);
              const ny1 = Math.min(mb.clip.bottom, hy + hh);
              hx = nx0; hy = ny0; hw = Math.max(0, nx1 - nx0); hh = Math.max(0, ny1 - ny0);
              if (hw < 4 || hh < 4) visibleInMedia = false;
            }
            it.node.style.left = `${hx.toFixed(1)}px`;
            it.node.style.top = `${hy.toFixed(1)}px`;
            it.node.style.width = `${hw.toFixed(1)}px`;
            it.node.style.height = `${hh.toFixed(1)}px`;
          } else if (it.type === 'arrow') {
            const from = Array.isArray(cfg.from) ? cfg.from : [35, 72];
            const to = Array.isArray(cfg.to) ? cfg.to : [54, 58];
            const x1 = mb.left + (Number(from[0]) / 100) * mb.w;
            const y1 = mb.top + (Number(from[1]) / 100) * mb.h;
            const x2 = mb.left + (Number(to[0]) / 100) * mb.w;
            const y2 = mb.top + (Number(to[1]) / 100) * mb.h;
            const { d, approxLen, headD } = buildArrowGeometry(x1, y1, x2, y2, it.bend);
            it.node.setAttribute('d', d);
            it.head.setAttribute('d', headD);
            if (!it.dashed) {
              it.node.setAttribute('stroke-dasharray', String(approxLen));
              it.len = approxLen;
            }
            visibleInMedia = isInsideClip(x2, y2, mb.clip);
          } else if (it.type === 'stamp' || it.type === 'callout') {
            const rawX = mb.left + (Number(cfg.x != null ? cfg.x : 50) / 100) * mb.w;
            const rawY = mb.top + (Number(cfg.y != null ? cfg.y : 50) / 100) * mb.h;
            visibleInMedia = isInsideClip(rawX, rawY, mb.clip);
            const safeX = clamp(rawX, 110, W - 110);
            const safeY = it.type === 'callout' ? clamp(rawY, 96, H * 0.76) : clamp(rawY, 80, H * 0.80);
            it.node.style.left = `${safeX.toFixed(1)}px`;
            it.node.style.top = `${safeY.toFixed(1)}px`;
          }
        }

        const visMul = visibleInMedia ? fadeOut : 0;

        if (it.type === 'circle') {
          const u = easeOutCubic(invLerp(0, it.dur, dt));
          it.node.setAttribute('stroke-dashoffset', String((it.perim * (1 - u)).toFixed(1)));
          it.node.style.opacity = (u > 0.01 && visMul > 0.01) ? String(visMul.toFixed(3)) : '0';
        } else if (it.type === 'highlight') {
          const u = easeOutCubic(invLerp(0, it.dur, dt));
          it.node.style.clipPath = `inset(0 ${((1 - u) * 100).toFixed(1)}% 0 0)`;
          it.node.style.opacity = visMul > 0.01 ? String(visMul.toFixed(3)) : '0';
        } else if (it.type === 'arrow') {
          const u = easeOutCubic(invLerp(0, it.dur, dt));
          if (it.dashed) {
            it.node.style.opacity = String((u * visMul).toFixed(3));
          } else {
            it.node.setAttribute('stroke-dashoffset', String((it.len * (1 - u)).toFixed(1)));
            it.node.style.opacity = (u > 0.01 && visMul > 0.01) ? String(visMul.toFixed(3)) : '0';
          }
          it.head.style.opacity = String((clamp((u - 0.72) / 0.28, 0, 1) * visMul).toFixed(3));
        } else if (it.type === 'stamp') {
          if (dt <= 0 || visMul <= 0.01) {
            it.node.style.opacity = '0';
          } else {
            const sp = springPop(dt, 0.36, 0.24);
            const sc = lerp(1.75, 1.0, sp);
            it.node.style.opacity = String((clamp(dt / 0.08, 0, 1) * visMul).toFixed(3));
            it.node.style.transform = `translate(-50%, -50%) rotate(${it.rot}deg) scale(${sc.toFixed(3)})`;
          }
        } else if (it.type === 'callout') {
          if (dt <= 0 || visMul <= 0.01) {
            it.node.style.opacity = '0';
          } else {
            const sp = springPop(dt, 0.42, 0.18);
            const ty = lerp(24, 0, sp);
            it.node.style.opacity = String((clamp(dt / 0.12, 0, 1) * visMul).toFixed(3));
            it.node.style.transform = `translate(-50%, calc(-50% + ${ty.toFixed(1)}px)) rotate(${it.rot}deg) scale(${lerp(0.88, 1.0, sp).toFixed(3)})`;
          }
        }
      });
    }

    return { layer, update };
  }

  const api = { mount };
  if (global) global.IPStageAnnotations = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
