/**
 * IP 视频母舞台内置动态图形运行时（Motion Graphics Runtime Primitives）
 * 提炼自本机 144 动效库（Shohei Ohtaki 标准物理曲线：#005 遮罩揭示 / #007 惯性滚数 / #008 动力学排印接力 / #080 聚光压暗 / #121 预备回拉 / #144 空间推挤分裂）
 * 核心准则：纯确定性 f(t)、零半透明死板淡入、零渐变、零胶囊、零实线流程图连线。
 */
(function (global) {
  'use strict';

  function clamp(v, lo, hi) {
    return Math.max(lo, Math.min(hi, v));
  }

  function lerp(a, b, u) {
    return a + (b - a) * u;
  }

  function invLerp(a, b, v) {
    if (Math.abs(b - a) < 1e-6) return v >= b ? 1 : 0;
    return clamp((v - a) / (b - a), 0, 1);
  }

  // 五次方干脆急刹（#005 / #007 主力曲线）
  function easeOut5(u) {
    const x = clamp(u, 0, 1);
    return 1 - Math.pow(1 - x, 5);
  }

  function easeIn3(u) {
    const x = clamp(u, 0, 1);
    return x * x * x;
  }

  function easeInOut4(u) {
    const x = clamp(u, 0, 1);
    return x < 0.5 ? 8 * x * x * x * x : 1 - Math.pow(-2 * x + 2, 4) / 2;
  }

  // #121 预备动作（退场或爆发前先向反方向回拉蓄力）
  function backIn(u, s) {
    const x = clamp(u, 0, 1);
    const k = s == null ? 1.15 : Number(s);
    return x * x * ((k + 1) * x - k);
  }

  // 急刹落位 + 微小物理收敛顿挫（#010 / #121）
  function recoilPulse(dt, dur) {
    const d = dur || 0.24;
    if (dt < 0 || dt > d) return 0;
    const u = dt / d;
    return Math.sin(u * Math.PI) * (1 - u);
  }

  /**
   * 原语 1 · maskReveal（#005 无形几何裁切面破土揭示与回拉滑出，全程 opacity=1 零半透发虚）
   */
  function maskReveal(el, t, opts) {
    if (!el) return 0;
    const o = opts || {};
    const at = Number(o.at != null ? o.at : 0);
    const inDur = Math.max(0.14, Number(o.dur != null ? o.dur : 0.48));
    const outAt = o.outAt != null && Number.isFinite(Number(o.outAt)) ? Number(o.outAt) : null;
    const outDur = Math.max(0.14, Number(o.outDur != null ? o.outDur : 0.34));
    const dist = Number(o.distance != null ? o.distance : 108);
    const dir = String(o.dir || 'up');

    const pIn = easeOut5(invLerp(at, at + inDur, t));
    const pOut = outAt != null ? backIn(invLerp(outAt, outAt + outDur, t), 1.1) : 0;

    if (t < at - 0.005 || (outAt != null && t >= outAt + outDur + 0.01)) {
      el.style.visibility = 'hidden';
      el.style.clipPath = 'inset(100% 0% 0% 0%)';
      return 0;
    }

    el.style.visibility = 'visible';
    el.style.opacity = '1';

    if (dir === 'down') {
      const yOff = (1 - pIn) * (-dist) + pOut * (dist * 1.15);
      const clipBottom = clamp((1 - pIn) * 100 + Math.max(0, pOut) * 105, 0, 100);
      el.style.clipPath = `inset(0% 0% ${clipBottom.toFixed(1)}% 0%)`;
      el.style.transform = `translate3d(0, ${yOff.toFixed(1)}px, 0)`;
    } else if (dir === 'left' || dir === 'right') {
      const sign = dir === 'left' ? 1 : -1;
      const xOff = (1 - pIn) * (dist * sign) - pOut * (dist * 1.1 * sign);
      const clipSide = clamp((1 - pIn) * 100 + Math.max(0, pOut) * 105, 0, 100);
      el.style.clipPath = dir === 'left'
        ? `inset(0% 0% 0% ${clipSide.toFixed(1)}%)`
        : `inset(0% ${clipSide.toFixed(1)}% 0% 0%)`;
      el.style.transform = `translate3d(${xOff.toFixed(1)}px, 0, 0)`;
    } else {
      const yOff = (1 - pIn) * dist - pOut * (dist * 1.18);
      const clipTop = clamp((1 - pIn) * 100, 0, 100);
      const clipBot = clamp(Math.max(0, pOut) * 105, 0, 100);
      el.style.clipPath = `inset(${clipTop.toFixed(1)}% 0% ${clipBot.toFixed(1)}% 0%)`;
      el.style.transform = `translate3d(0, ${yOff.toFixed(1)}px, 0)`;
    }
    return clamp(pIn - Math.max(0, pOut), 0, 1);
  }

  /**
   * 原语 2 · kineticRelay（#008 同舞台中心动力学排印逐词物理接力：屏幕上每刻只留当前讲的 1 组纯粹巨字）
   */
  function kineticRelay(stages, t, opts) {
    if (!Array.isArray(stages) || !stages.length) return -1;
    const o = opts || {};
    const overlap = Number(o.overlap != null ? o.overlap : 0.14);
    const inDur = Number(o.inDur != null ? o.inDur : 0.46);
    const outDur = Number(o.outDur != null ? o.outDur : 0.32);
    let activeIdx = 0;

    stages.forEach((st, idx) => {
      if (!st || !st.el) return;
      const at = Number(st.at != null ? st.at : idx * 1.4);
      if (t >= at) activeIdx = idx;
      const next = idx < stages.length - 1 ? stages[idx + 1] : null;
      const nextAt = next ? Number(next.at != null ? next.at : (idx + 1) * 1.4) : null;
      const outAt = st.outAt != null ? Number(st.outAt) : (nextAt != null ? Math.max(at + 0.25, nextAt - overlap) : null);

      maskReveal(st.el, t, {
        at,
        dur: st.dur || inDur,
        outAt,
        outDur: st.outDur || outDur,
        distance: st.distance || 116,
        dir: st.dir || 'up',
      });
    });
    return activeIdx;
  }

  /**
   * 原语 3 · rollNumber（#007 + #121 五次方惯性急刹滚数 + 纯色几何液位裁切 + 落定微顿挫）
   */
  function rollNumber(el, t, opts) {
    const o = opts || {};
    const from = Number(o.from != null ? o.from : 100);
    const to = Number(o.to != null ? o.to : 0);
    const at = Number(o.at != null ? o.at : 0.25);
    const dur = Math.max(0.2, Number(o.dur != null ? o.dur : 1.65));
    const u = easeOut5(invLerp(at, at + dur, t));
    const val = lerp(from, to, u);
    const rounded = o.decimals ? val.toFixed(o.decimals) : String(Math.round(val));
    const dangerBelow = o.dangerBelow != null ? Number(o.dangerBelow) : null;
    const isDanger = dangerBelow != null && val <= dangerBelow;

    if (el) {
      el.textContent = `${o.prefix || ''}${rounded}${o.suffix != null ? o.suffix : '%'}`;
      if (o.normalColor || o.dangerColor) {
        el.style.color = isDanger ? (o.dangerColor || '#EF4444') : (o.normalColor || '#F8FAFC');
      }
      const settlePulse = recoilPulse(t - (at + dur * 0.86), 0.26);
      const sc = 1 - 0.045 * settlePulse;
      el.style.transform = `scale(${sc.toFixed(4)})`;
    }
    if (o.barEl) {
      const ratio = clamp(val / Math.max(1, Math.max(Math.abs(from), Math.abs(to))), 0, 1);
      o.barEl.style.transformOrigin = o.barVertical ? '50% 100%' : '0% 50%';
      o.barEl.style.transform = o.barVertical
        ? `scaleY(${ratio.toFixed(4)})`
        : `scaleX(${ratio.toFixed(4)})`;
      if (o.normalBarColor || o.dangerBarColor) {
        o.barEl.style.backgroundColor = isDanger ? (o.dangerBarColor || '#EF4444') : (o.normalBarColor || '#F59E0B');
      }
    }
    return { value: val, progress: u, isDanger };
  }

  /**
   * 原语 4A · splitStage（#143/#144 无框空间分裂交接：单核上移收锚 + 多组纯字从中心水平推挤展开，0 连线、0 胶囊）
   */
  function splitStage(anchorEl, itemEls, t, opts) {
    const o = opts || {};
    const enterAt = Number(o.enterAt != null ? o.enterAt : 0.05);
    const splitAt = Number(o.splitAt != null ? o.splitAt : 1.45);
    const splitDur = Math.max(0.22, Number(o.splitDur != null ? o.splitDur : 0.56));
    const anchorLiftY = Number(o.anchorLiftY != null ? o.anchorLiftY : -168);
    const anchorScale = Number(o.anchorScale != null ? o.anchorScale : 0.68);
    const spreadX = Number(o.spreadX != null ? o.spreadX : 300);

    const pEnter = easeOut5(invLerp(enterAt, enterAt + 0.48, t));
    const pSplit = easeOut5(invLerp(splitAt, splitAt + splitDur, t));

    if (anchorEl) {
      const clipTop = clamp((1 - pEnter) * 100, 0, 100);
      const y = (1 - pEnter) * 96 + pSplit * anchorLiftY;
      const sc = lerp(1.0, anchorScale, pSplit);
      anchorEl.style.visibility = t >= enterAt - 0.005 ? 'visible' : 'hidden';
      anchorEl.style.opacity = '1';
      anchorEl.style.clipPath = `inset(${clipTop.toFixed(1)}% 0% 0% 0%)`;
      anchorEl.style.transform = `translate3d(0, ${y.toFixed(1)}px, 0) scale(${sc.toFixed(4)})`;
    }

    const list = Array.isArray(itemEls) ? itemEls : [];
    const mid = (list.length - 1) * 0.5;
    list.forEach((el, idx) => {
      if (!el) return;
      const stagger = idx * 0.06;
      const pItem = easeOut5(invLerp(splitAt + stagger, splitAt + splitDur + stagger, t));
      if (pItem <= 0.002) {
        el.style.visibility = 'hidden';
        el.style.clipPath = 'inset(100% 0% 0% 0%)';
        return;
      }
      el.style.visibility = 'visible';
      el.style.opacity = '1';
      const offsetUnits = idx - mid;
      const targetX = offsetUnits * spreadX;
      const curX = lerp(0, targetX, pItem);
      const curY = lerp(52, 0, pItem);
      const clipTop = clamp((1 - pItem) * 100, 0, 100);
      el.style.clipPath = `inset(${clipTop.toFixed(1)}% 0% 0% 0%)`;
      el.style.transform = `translate3d(${curX.toFixed(1)}px, ${curY.toFixed(1)}px, 0)`;
    });

    return { pEnter, pSplit };
  }

  /**
   * 原语 4B · spotlight（#080 Apple 发布会级无框四幕布聚光压暗 + 0.42s 非线性快推稳停，0 实线框圈、0 渐变）
   * steps: [{ at, rect: { x, y, w, h } (0..1 归一化在 mediaEl 内) }]
   */
  function spotlight(mediaEl, steps, t, opts) {
    if (!mediaEl || !Array.isArray(steps) || !steps.length) return null;
    const o = opts || {};
    const moveDur = Math.max(0.18, Number(o.moveDur != null ? o.moveDur : 0.44));
    const dimAlpha = Number(o.dimAlpha != null ? o.dimAlpha : 0.68);
    const dimColor = `rgba(10, 11, 14, ${dimAlpha})`;

    if (!mediaEl.__spotCurtains) {
      const mk = () => {
        const d = document.createElement('div');
        d.setAttribute('data-spot-curtain', '1');
        d.style.cssText = `position:absolute; background:${dimColor}; pointer-events:none; z-index:4;`;
        mediaEl.appendChild(d);
        return d;
      };
      mediaEl.__spotCurtains = { top: mk(), bottom: mk(), left: mk(), right: mk() };
    }

    let activeIdx = 0;
    for (let i = 0; i < steps.length; i++) {
      if (t >= Number(steps[i].at || 0)) activeIdx = i;
    }
    const curr = steps[activeIdx];
    const prev = activeIdx > 0 ? steps[activeIdx - 1] : curr;
    const u = activeIdx === 0 ? 1 : easeInOut4(invLerp(Number(curr.at || 0), Number(curr.at || 0) + moveDur, t));

    const r0 = prev.rect || { x: 0, y: 0, w: 1, h: 1 };
    const r1 = curr.rect || { x: 0, y: 0, w: 1, h: 1 };
    const rx = clamp(lerp(r0.x, r1.x, u), 0, 1);
    const ry = clamp(lerp(r0.y, r1.y, u), 0, 1);
    const rw = clamp(lerp(r0.w, r1.w, u), 0.02, 1 - rx);
    const rh = clamp(lerp(r0.h, r1.h, u), 0.02, 1 - ry);

    const c = mediaEl.__spotCurtains;
    const topPct = (ry * 100).toFixed(2);
    const botTopPct = ((ry + rh) * 100).toFixed(2);
    const botHPct = ((1 - ry - rh) * 100).toFixed(2);
    const hPct = (rh * 100).toFixed(2);
    const leftWPct = (rx * 100).toFixed(2);
    const rightLeftPct = ((rx + rw) * 100).toFixed(2);
    const rightWPct = ((1 - rx - rw) * 100).toFixed(2);

    c.top.style.cssText = `position:absolute; left:0; top:0; width:100%; height:${topPct}%; background:${dimColor}; pointer-events:none; z-index:4;`;
    c.bottom.style.cssText = `position:absolute; left:0; top:${botTopPct}%; width:100%; height:${botHPct}%; background:${dimColor}; pointer-events:none; z-index:4;`;
    c.left.style.cssText = `position:absolute; left:0; top:${topPct}%; width:${leftWPct}%; height:${hPct}%; background:${dimColor}; pointer-events:none; z-index:4;`;
    c.right.style.cssText = `position:absolute; left:${rightLeftPct}%; top:${topPct}%; width:${rightWPct}%; height:${hPct}%; background:${dimColor}; pointer-events:none; z-index:4;`;

    return { activeIdx, rect: { x: rx, y: ry, w: rw, h: rh }, progress: u };
  }

  const api = {
    easeOut5,
    easeIn3,
    easeInOut4,
    backIn,
    recoilPulse,
    maskReveal,
    kineticRelay,
    rollNumber,
    splitStage,
    spotlight,
  };

  if (global) global.IPMotionGraphics = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
