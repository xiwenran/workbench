/**
 * A 池双画幅新开头插件集（7 个全新 + 原有 inline-switch = 8 个 A 池开头）
 * 严格遵循：
 *   - 3:4 & 16:9 双画幅自适应，纵向填充饱满（杜绝大块空洞）
 *   - 重点词自动走当前皮肤苹果同色系平滑渐变（videoGradient）
 *   - 零眉标、零弯弧 border-left（改笔直内嵌短色条）、严守 3 色
 *   - 吸收爆款视觉原型：痛点道具卡 / 真机聚光灯 / 居中实机浮标 / 官网单主体首屏 / 大数证据 / 安全竖排水印 / 双图冲击
 */
(function (global) {
  'use strict';
  const Stage = global.IPKeynoteStage;
  if (!Stage || typeof Stage.registerKind !== 'function') return;

  function cardStyle(skin, extra, ctx) {
    if (ctx && ctx.helpers && typeof ctx.helpers.getCardStyle === 'function') {
      return ctx.helpers.getCardStyle(skin, ctx.beat, ctx.plan, extra);
    }
    const border = skin.cardBorder && skin.cardBorder !== 'none' ? `border:${skin.cardBorder};` : '';
    return `background:${skin.surface}; box-shadow:${skin.shadow}; ${border} ${extra || ''}`;
  }

  // 1. prop-pain-card：痛点道具卡（拟真报错 UI + 手绘红/蓝圈 + 弯曲箭头 + 高亮结论条）
  Stage.registerKind('A', 'prop-pain-card', {
    build(ctx) {
      const { beat, inner, isPortrait, skin, accent, helpers } = ctx;
      const { escapeHtml, renderTitleLines, getSkinTitleFont } = helpers;
      const tf = getSkinTitleFont(skin);
      const prop = beat.prop || {};
      const rows = Array.isArray(prop.pills) ? prop.pills.slice(0, 2) : [];
      const padW = isPortrait ? 944 : 1580;

      const propCardHtml = `
        <div data-role="prop-card" style="background:${skin.propDarkSurface || '#161C29'}; color:#F8FAFC;
             border-radius:36px; padding:${isPortrait ? '38px 40px' : '34px 38px'};
             box-shadow:0 32px 72px rgba(15,23,42,0.18); position:relative; width:100%;">
          <div style="display:flex; justify-content:space-between; font-size:${isPortrait ? 22 : 20}px; color:#94A3B8; margin-bottom:24px;">
            <span>${escapeHtml(prop.topLeft || '真实痛点现场')}</span>
            <span>${escapeHtml(prop.topRight || '')}</span>
          </div>
          <div style="display:flex; justify-content:space-between; align-items:baseline; margin-bottom:28px; gap:16px;">
            <span style="font-family:'SF Mono',Menlo,monospace; font-size:${isPortrait ? 34 : 30}px; color:#94A3B8;">${escapeHtml(prop.formula || '')}</span>
            <span style="position:relative; font-family:${tf}; font-size:${isPortrait ? 82 : 76}px; font-weight:700; color:#FFFFFF; padding:0 16px;">
              ${escapeHtml(prop.errorValue || '')}
              <svg viewBox="0 0 280 96" data-role="prop-circle-svg" style="position:absolute; left:-18px; top:-14px; width:calc(100% + 36px); height:calc(100% + 28px); pointer-events:none;">
                <path data-role="prop-circle" d="M 22 52 C 16 14, 244 8, 260 46 C 272 78, 194 90, 96 86 C 32 82, 8 66, 28 38"
                      fill="none" stroke="${accent.hex}" stroke-width="5.5" stroke-linecap="round"
                      stroke-dasharray="720" stroke-dashoffset="720"/>
              </svg>
            </span>
          </div>
          ${rows.length ? `<div style="display:grid; grid-template-columns:1fr 1fr; gap:18px; margin-bottom:22px;">
            ${rows.map(r => `
              <div style="border-radius:18px; padding:16px 20px; background:rgba(255,255,255,0.06); border:1px solid ${accent.glow};
                          display:flex; justify-content:space-between; font-size:${isPortrait ? 24 : 21}px; color:#E2E8F0;">
                <span>${escapeHtml(r.label || '')}</span>
                <span style="color:${accent.hex}; font-weight:600;">${escapeHtml(r.value || '')}</span>
              </div>`).join('')}
          </div>` : ''}
          ${prop.alert ? `<div style="border-radius:18px; padding:18px 22px; background:${accent.soft}; border:1px solid ${accent.glow};
                display:flex; justify-content:space-between; align-items:center; font-size:${isPortrait ? 24 : 21}px; color:#F1F5F9;">
            <span>${escapeHtml(prop.alert)}</span>
            ${prop.button ? `<span style="background:${accent.hex}; color:#FFFFFF; padding:7px 18px; border-radius:10px; font-weight:600; font-size:20px;">${escapeHtml(prop.button)}</span>` : ''}
          </div>` : ''}
        </div>`;

      const actionHtml = beat.actionText ? `
        <div data-role="prop-action" style="margin-top:${isPortrait ? 38 : 28}px; align-self:flex-start; background:${accent.hex}; color:#FFFFFF;
             font-size:${isPortrait ? 30 : 27}px; font-weight:600; padding:20px 34px; border-radius:22px;
             box-shadow:0 20px 42px ${accent.glow};">
          ${escapeHtml(beat.actionText)}
        </div>` : '';

      if (isPortrait) {
        inner.innerHTML = `
          <div class="ks-pool-root" style="width:${padW}px; display:flex; flex-direction:column; align-items:stretch;">
            <div data-role="p-title" style="font-family:${tf}; font-size:80px; font-weight:700; color:${skin.ink}; text-align:left;">
              ${renderTitleLines(beat.titleLines || beat.title, beat.highlight, skin, accent)}
            </div>
            <div style="margin-top:42px;">${propCardHtml}</div>
            ${actionHtml}
          </div>`;
      } else {
        inner.innerHTML = `
          <div class="ks-pool-root" style="width:${padW}px; display:grid; grid-template-columns:1fr 1.15fr; gap:64px; align-items:center;">
            <div style="display:flex; flex-direction:column; align-items:flex-start;">
              <div data-role="p-title" style="font-family:${tf}; font-size:74px; font-weight:700; color:${skin.ink}; text-align:left;">
                ${renderTitleLines(beat.titleLines || beat.title, beat.highlight, skin, accent)}
              </div>
              ${actionHtml}
            </div>
            <div>${propCardHtml}</div>
          </div>`;
      }
    },
    update(ctx) {
      const { beat, el, stageT, helpers } = ctx;
      const { invLerp, EASE, applyEnterMotion, computeItemDt } = helpers;
      const card = el.querySelector('[data-role="prop-card"]');
      const circ = el.querySelector('[data-role="prop-circle"]');
      const act = el.querySelector('[data-role="prop-action"]');
      if (card) {
        const dt = computeItemDt(beat.prop, 0.14);
        applyEnterMotion(card, dt, beat.enterAnim || 'spring-pop', { preset: 'bouncy', distance: 44 });
      }
      if (circ) {
        const u = EASE.cubicOut(invLerp(0.45, 0.95, stageT));
        circ.setAttribute('stroke-dashoffset', String((720 * (1 - u)).toFixed(1)));
      }
      if (act) {
        applyEnterMotion(act, stageT - 0.56, 'stamp-slam', { fromScale: 1.36, fromRot: -2.8 });
      }
    },
  });

  // 2. spotlight-focus：真机聚光灯聚焦 + 必改印章 + 笔直短条焦点卡
  Stage.registerKind('A', 'spotlight-focus', {
    build(ctx) {
      const { beat, inner, isPortrait, skin, accent, helpers } = ctx;
      const { escapeHtml, renderTitleLines, renderBarPill, getSkinTitleFont } = helpers;
      const tf = getSkinTitleFont(skin);
      const fc = beat.focusCard || {};
      const circle = beat.circle || null;
      const circleSvg = circle ? `
        <svg viewBox="0 0 600 320" style="position:absolute; inset:14px; width:calc(100% - 28px); height:calc(100% - 28px); pointer-events:none;">
          <ellipse data-role="sp-circle" cx="${(Number(circle.x || 36) * 6).toFixed(1)}" cy="${(Number(circle.y || 65) * 3.2).toFixed(1)}"
                   rx="${(Number(circle.w || 40) * 3).toFixed(1)}" ry="${(Number(circle.h || 14) * 1.6).toFixed(1)}"
                   fill="none" stroke="${accent.hex}" stroke-width="6.5" stroke-dasharray="900" stroke-dashoffset="900"/>
        </svg>` : '';

      const lens = beat.lens || null;
      const lensSize = Number((lens && lens.size) || (isPortrait ? 210 : 196));
      const lensZoom = Number((lens && lens.zoom) || 2.15);
      const lensX = Number((lens && lens.x != null ? lens.x : 54));
      const lensY = Number((lens && lens.y != null ? lens.y : 48));
      const lensHtml = lens && beat.image ? `
        <div data-role="sp-lens" data-x="${lensX}" data-y="${lensY}" data-dx="${Number(lens.dx || 14)}" data-dy="${Number(lens.dy || -6)}"
             style="position:absolute; left:${lensX}%; top:${lensY}%; width:${lensSize}px; height:${lensSize}px;
                    margin-left:-${lensSize / 2}px; margin-top:-${lensSize / 2}px; border-radius:50%; z-index:6;
                    background-image:url('${escapeHtml(beat.image)}'); background-repeat:no-repeat;
                    background-size:${Math.round(lensZoom * 100)}% auto; background-position:${lensX}% ${lensY}%;
                    border:4.5px solid #FFFFFF; box-shadow:0 22px 48px rgba(0,0,0,0.42), 0 0 0 3px ${accent.hex}, inset 0 2px 14px rgba(255,255,255,0.65);
                    opacity:0; pointer-events:none;"></div>` : '';

      const stageBox = `
        <div data-role="sp-stage" style="position:relative; border-radius:36px; background:${skin.propDarkSurface || '#1B1D23'};
             padding:${isPortrait ? '34px 32px 34px' : '28px 30px'}; overflow:hidden; width:100%;">
          <img src="${escapeHtml(beat.image || '')}" style="position:absolute; inset:0; width:100%; height:100%; object-fit:cover; opacity:0.20; filter:blur(2px);" alt="" />
          <div data-role="sp-win" style="position:relative; z-index:3; border-radius:26px; background:#FFFFFF; padding:12px;
               box-shadow:0 28px 66px rgba(0,0,0,0.46), 0 0 0 4px ${accent.hex};">
            <img src="${escapeHtml(beat.image || '')}" data-no-kenburns="${lens ? '1' : '0'}" style="width:100%; max-height:${isPortrait ? 430 : 420}px; object-fit:cover; display:block; border-radius:16px;" alt="" />
            ${beat.stamp ? `<div data-role="sp-stamp" style="position:absolute; top:-22px; right:18px; background:${accent.hex}; color:#FFFFFF;
                 font-family:${tf}; font-size:${isPortrait ? 32 : 28}px; padding:12px 28px; border-radius:16px; transform:rotate(4deg);
                 box-shadow:0 16px 34px ${accent.glow};">${escapeHtml(beat.stamp)}</div>` : ''}
            ${circleSvg}
            ${lensHtml}
          </div>
          ${fc.title ? `<div data-role="sp-bar" style="position:relative; z-index:4; margin-top:26px; background:#FFFFFF; color:#18181B;
               border-radius:22px; padding:22px 28px; box-shadow:0 18px 40px rgba(0,0,0,0.30); display:flex; align-items:center; gap:18px;">
            ${renderBarPill(accent.hex, 46)}
            <div>
              <div style="font-size:${isPortrait ? 28 : 25}px; font-weight:700; color:#18181B;">${escapeHtml(fc.title)}</div>
              ${fc.desc ? `<div style="font-size:${isPortrait ? 21 : 19}px; color:#52525B; margin-top:4px;">${escapeHtml(fc.desc)}</div>` : ''}
            </div>
          </div>` : ''}
        </div>`;

      if (isPortrait) {
        const dockMode = beat.titleDock || 'top';
        const titleBlock = dockMode === 'none' ? '' : `
            <div data-role="sp-title" style="font-family:${tf}; font-size:78px; font-weight:700; color:${skin.ink}; text-align:left;">
              ${renderTitleLines(beat.titleLines || beat.title, beat.highlight, skin, accent)}
            </div>`;
        inner.innerHTML = `
          <div class="ks-pool-root" style="width:944px; display:flex; flex-direction:column; gap:30px;">
            ${dockMode === 'bottom' ? (stageBox + titleBlock) : (titleBlock + stageBox)}
          </div>`;
      } else {
        inner.innerHTML = `
          <div class="ks-pool-root" style="width:1660px; display:grid; grid-template-columns:1.25fr 0.85fr; gap:54px; align-items:center;">
            ${stageBox}
            <div data-role="sp-title" style="font-family:${tf}; font-size:70px; font-weight:700; color:${skin.ink}; text-align:left;">
              ${renderTitleLines(beat.titleLines || beat.title, beat.highlight, skin, accent)}
              ${beat.subline ? `<div style="margin-top:34px; font-family:'PingFang SC',sans-serif; font-size:28px; font-weight:300; line-height:1.55; color:${skin.inkSub};">${escapeHtml(beat.subline)}</div>` : ''}
            </div>
          </div>`;
      }
    },
    update(ctx) {
      const { beat, el, stageT, helpers } = ctx;
      const { clamp, lerp, spring, invLerp, EASE, applyEnterMotion, computeItemDt } = helpers;
      const win = el.querySelector('[data-role="sp-win"]');
      const stamp = el.querySelector('[data-role="sp-stamp"]');
      const bar = el.querySelector('[data-role="sp-bar"]');
      const circ = el.querySelector('[data-role="sp-circle"]');
      if (win) {
        applyEnterMotion(win, stageT, beat.enterAnim || 'mask-unveil', { dir: 'down', distance: 20 });
      }
      if (circ) {
        const u = EASE.cubicOut(invLerp(0.32, 0.82, stageT));
        circ.setAttribute('stroke-dashoffset', String((900 * (1 - u)).toFixed(1)));
      }
      if (stamp) {
        const dt = computeItemDt(beat.stampTrigger || beat, 0.36);
        applyEnterMotion(stamp, dt, 'stamp-slam', { fromScale: 1.56, fromRot: -4.5 });
      }
      const lens = el.querySelector('[data-role="sp-lens"]');
      if (lens) {
        const pL = clamp(spring(Math.max(0, stageT - 0.28), 'bouncy'), 0, 1);
        const driftU = EASE.sineInOut(invLerp(0.35, Math.max(2.2, ctx.beatDur || 3.2), stageT));
        const bx = Number(lens.dataset.x || 50);
        const by = Number(lens.dataset.y || 48);
        const dx = Number(lens.dataset.dx || 14);
        const dy = Number(lens.dataset.dy || -6);
        const cx = bx - dx * 0.5 + dx * driftU;
        const cy = by - dy * 0.5 + dy * driftU;
        lens.style.opacity = String(clamp(pL * 1.4, 0, 1).toFixed(3));
        lens.style.left = `${cx.toFixed(2)}%`;
        lens.style.top = `${cy.toFixed(2)}%`;
        lens.style.backgroundPosition = `${cx.toFixed(2)}% ${cy.toFixed(2)}%`;
        lens.style.transform = `scale(${lerp(0.65, 1.0, pL).toFixed(3)})`;
      }
      if (bar) {
        const barDt = computeItemDt(beat.focusCard, 0.50);
        applyEnterMotion(bar, barDt, 'mask-unveil', { dir: 'left', distance: 22 });
      }
    },
  });

  // 3. hero-stage：苹果官网单主体首屏（16:9 左字右实机 + 双指标 / 3:4 上字下实机 + 双指标）
  Stage.registerKind('A', 'hero-stage', {
    build(ctx) {
      const { beat, inner, isPortrait, skin, accent, helpers } = ctx;
      const { escapeHtml, renderTitleLines, renderGradientText, getSkinTitleFont } = helpers;
      const tf = getSkinTitleFont(skin);
      const metrics = Array.isArray(beat.metrics) ? beat.metrics.slice(0, 2) : [];
      const mHtml = metrics.length ? `
        <div data-role="hs-metrics" style="margin-top:${isPortrait ? 30 : 42}px; display:flex; gap:${isPortrait ? 48 : 56}px;">
          ${metrics.map((m, i) => `
            <div data-role="hs-m-${i}">
              <div style="font-family:${tf}; font-size:${isPortrait ? 58 : 56}px; font-weight:700; line-height:1.05; color:${skin.ink};">
                ${i === 0 ? renderGradientText(m.value || '', m.value || '', skin, accent) : escapeHtml(m.value || '')}
              </div>
              <div style="margin-top:8px; font-size:${isPortrait ? 23 : 22}px; color:${skin.inkSub};">${escapeHtml(m.label || '')}</div>
            </div>`).join('')}
        </div>` : '';

      const screenHtml = `
        <div data-role="hs-screen" style="${cardStyle(skin, `border-radius:36px; padding:14px; width:100%;`, ctx)}">
          <img src="${escapeHtml(beat.image || '')}" style="width:100%; height:${isPortrait ? 500 : 500}px; object-fit:cover; display:block; border-radius:24px;" alt="" />
        </div>`;

      if (isPortrait) {
        const dockMode = beat.titleDock || 'top';
        const textBlock = dockMode === 'none' ? '' : `
            <div data-role="hs-text">
              <div style="font-family:${tf}; font-size:78px; font-weight:700; color:${skin.ink}; text-align:left;">
                ${renderTitleLines(beat.titleLines || beat.title, beat.highlight, skin, accent)}
              </div>
              ${beat.subline ? `<div data-role="hs-sub" style="margin-top:30px; font-size:28px; font-weight:300; line-height:1.55; color:${skin.inkSub};">${escapeHtml(beat.subline)}</div>` : ''}
            </div>`;
        inner.innerHTML = `
          <div class="ks-pool-root" style="width:944px; display:flex; flex-direction:column; gap:30px;">
            ${dockMode === 'bottom' ? (screenHtml + textBlock + mHtml) : (textBlock + screenHtml + mHtml)}
          </div>`;
      } else {
        inner.innerHTML = `
          <div class="ks-pool-root" style="width:1660px; display:grid; grid-template-columns:0.88fr 1.12fr; gap:64px; align-items:center;">
            <div data-role="hs-text">
              <div style="font-family:${tf}; font-size:74px; font-weight:700; color:${skin.ink}; text-align:left;">
                ${renderTitleLines(beat.titleLines || beat.title, beat.highlight, skin, accent)}
              </div>
              ${beat.subline ? `<div data-role="hs-sub" style="margin-top:38px; font-size:28px; font-weight:400; line-height:1.75; color:${skin.inkSub};">${escapeHtml(beat.subline)}</div>` : ''}
              ${mHtml}
            </div>
            ${screenHtml}
          </div>`;
      }
    },
    update(ctx) {
      const { beat, el, stageT, helpers } = ctx;
      const { applyEnterMotion, computeItemDt } = helpers;
      const sub = el.querySelector('[data-role="hs-sub"]');
      const scr = el.querySelector('[data-role="hs-screen"]');
      const metrics = Array.isArray(beat.metrics) ? beat.metrics.slice(0, 2) : [];
      if (sub) {
        applyEnterMotion(sub, stageT - 0.12, 'spring-pop', { preset: 'snappy', distance: 18, fromScale: 0.98 });
      }
      if (scr) {
        const scrDt = computeItemDt(beat.screenTrigger || null, 0.14);
        applyEnterMotion(scr, scrDt, beat.enterAnim || 'mask-unveil', { dir: 'down', distance: 22 });
      }
      metrics.forEach((m, i) => {
        const mEl = el.querySelector(`[data-role="hs-m-${i}"]`);
        if (!mEl) return;
        const dt = computeItemDt(m, 0.30 + i * 0.14);
        applyEnterMotion(mEl, dt, (m && m.enterAnim) || 'spring-pop', { preset: 'pop', distance: 30, fromScale: 0.88 });
      });
    },
  });

  // 4. phone-float-hero：饱满居中手机实机 + 左右错落浮标 + 弯曲指向箭头
  Stage.registerKind('A', 'phone-float-hero', {
    build(ctx) {
      const { beat, inner, isPortrait, skin, accent, helpers } = ctx;
      const { escapeHtml, renderTitleLines, getSkinTitleFont } = helpers;
      const tf = getSkinTitleFont(skin);
      const leftCards = Array.isArray(beat.leftCards) ? beat.leftCards.slice(0, 2) : [];
      const rightTag = beat.rightTag || '';

      const phoneStage = `
        <div style="position:relative; width:100%; height:${isPortrait ? 650 : 600}px; display:flex; align-items:center; justify-content:center;">
          ${leftCards.map((lc, i) => `
            <div data-role="pf-left-${i}" style="position:absolute; left:${isPortrait ? 0 : 40}px; top:${i === 0 ? 86 : 264}px;
                 width:${isPortrait ? 266 : 286}px; border-radius:26px; padding:22px 24px; z-index:5;
                 ${lc.filled ? `background:${accent.hex}; color:#FFFFFF; box-shadow:0 22px 46px ${accent.glow};` : cardStyle(skin, '', ctx)}">
              <div style="font-family:${tf}; font-size:${isPortrait ? 28 : 28}px; font-weight:700; white-space:nowrap; color:${lc.filled ? '#FFFFFF' : skin.ink};">${escapeHtml(lc.title || '')}</div>
              ${lc.desc ? `<div style="margin-top:8px; font-size:21px; color:${lc.filled ? 'rgba(255,255,255,0.92)' : skin.inkSub};">${escapeHtml(lc.desc)}</div>` : ''}
            </div>`).join('')}
          <div data-role="pf-phone" style="width:${isPortrait ? 356 : 336}px; border-radius:50px; background:${skin.ink}; padding:13px;
               box-shadow:0 38px 80px rgba(15,23,42,0.18); position:relative; z-index:3;">
            <img src="${escapeHtml(beat.image || '')}" style="width:100%; border-radius:38px; display:block;" alt="" />
          </div>
          ${rightTag ? `<div data-role="pf-right" style="position:absolute; right:${isPortrait ? 0 : 40}px; top:188px; width:236px;
               background:${skin.ink}; color:#FFFFFF; border-radius:22px; padding:18px 20px; text-align:center;
               font-family:${tf}; font-size:28px; box-shadow:0 20px 42px rgba(15,23,42,0.20); z-index:6;">
            ${escapeHtml(rightTag)}
          </div>` : ''}
          <svg viewBox="0 0 944 650" style="position:absolute; inset:0; width:100%; height:100%; pointer-events:none; z-index:4;">
            ${leftCards.length ? `<path data-role="pf-arr-l" d="M 262 156 C 296 164, 304 202, 316 224" fill="none" stroke="${accent.hex}" stroke-width="4.5" stroke-linecap="round" stroke-dasharray="140" stroke-dashoffset="140"/>` : ''}
            ${rightTag ? `<path data-role="pf-arr-r" d="M 702 224 C 668 232, 654 252, 634 274" fill="none" stroke="${accent.hex}" stroke-width="4.5" stroke-linecap="round" stroke-dasharray="140" stroke-dashoffset="140"/>` : ''}
          </svg>
        </div>`;

      if (isPortrait) {
        inner.innerHTML = `
          <div class="ks-pool-root" style="width:944px; display:flex; flex-direction:column; gap:24px;">
            <div data-role="pf-title" style="font-family:${tf}; font-size:74px; font-weight:700; color:${skin.ink}; text-align:left;">
              ${renderTitleLines(beat.titleLines || beat.title, beat.highlight, skin, accent)}
            </div>
            ${phoneStage}
          </div>`;
      } else {
        inner.innerHTML = `
          <div class="ks-pool-root" style="width:1660px; display:grid; grid-template-columns:0.82fr 1.18fr; gap:40px; align-items:center;">
            <div data-role="pf-title" style="font-family:${tf}; font-size:70px; font-weight:700; color:${skin.ink}; text-align:left;">
              ${renderTitleLines(beat.titleLines || beat.title, beat.highlight, skin, accent)}
              ${beat.subline ? `<div style="margin-top:34px; font-size:28px; font-weight:300; line-height:1.55; color:${skin.inkSub};">${escapeHtml(beat.subline)}</div>` : ''}
            </div>
            ${phoneStage}
          </div>`;
      }
    },
    update(ctx) {
      const { el, stageT, helpers } = ctx;
      const { clamp, lerp, spring } = helpers;
      const phone = el.querySelector('[data-role="pf-phone"]');
      if (phone) {
        const p = clamp(spring(stageT, 'settle'), 0, 1);
        phone.style.transform = `translate3d(0, ${lerp(42, 0, p).toFixed(1)}px, 0) scale(${lerp(0.94, 1.0, p).toFixed(4)})`;
        phone.style.opacity = String(clamp(p * 1.4, 0, 1).toFixed(3));
      }
      [0, 1].forEach(i => {
        const lc = el.querySelector(`[data-role="pf-left-${i}"]`);
        if (!lc) return;
        const p = clamp(spring(Math.max(0, stageT - (0.22 + i * 0.16)), 'bouncy'), 0, 1);
        lc.style.opacity = String(clamp(p * 1.4, 0, 1).toFixed(3));
        lc.style.transform = `translate3d(${lerp(-36, 0, p).toFixed(1)}px, 0, 0)`;
      });
      const rt = el.querySelector('[data-role="pf-right"]');
      if (rt) {
        const p = clamp(spring(Math.max(0, stageT - 0.45), 'bouncy'), 0, 1);
        rt.style.opacity = String(clamp(p * 1.4, 0, 1).toFixed(3));
        rt.style.transform = `translate3d(${lerp(36, 0, p).toFixed(1)}px, 0, 0)`;
      }
      ['pf-arr-l', 'pf-arr-r'].forEach((role, idx) => {
        const arr = el.querySelector(`[data-role="${role}"]`);
        if (!arr) return;
        const u = clamp((stageT - (0.40 + idx * 0.16)) / 0.38, 0, 1);
        arr.setAttribute('stroke-dashoffset', String((140 * (1 - u)).toFixed(1)));
      });
    },
  });

  // 5. big-stat-hook：超大数字反差暴击 + 真机证据卡
  Stage.registerKind('A', 'big-stat-hook', {
    build(ctx) {
      const { beat, inner, isPortrait, skin, accent, helpers } = ctx;
      const { escapeHtml, renderTitleLines, renderGradientText, getSkinTitleFont } = helpers;
      const tf = getSkinTitleFont(skin);
      const metrics = Array.isArray(beat.metrics) ? beat.metrics.slice(0, 2) : [];
      inner.innerHTML = `
        <div class="ks-pool-root" style="width:${isPortrait ? 944 : 1560}px; display:flex; flex-direction:column; gap:${isPortrait ? 32 : 28}px;">
          <div data-role="bs-title" style="font-family:${tf}; font-size:${isPortrait ? 78 : 72}px; font-weight:700; color:${skin.ink}; text-align:left;">
            ${renderTitleLines(beat.titleLines || beat.title, beat.highlight, skin, accent)}
          </div>
          <div data-role="bs-panel" style="${cardStyle(skin, `border-radius:40px; padding:${isPortrait ? '40px 42px' : '34px 40px'}; display:grid; grid-template-columns:${isPortrait ? '1fr' : '0.85fr 1.15fr'}; gap:30px; align-items:center;`, ctx)}">
            <div style="display:flex; ${isPortrait ? 'justify-content:space-between; align-items:baseline;' : 'flex-direction:column; gap:28px;'}">
              ${metrics.map((m, i) => `
                <div>
                  <div data-role="bs-mval-${i}" data-raw="${escapeHtml(m.value || '')}" style="font-family:${tf}; font-size:${isPortrait ? (i === 0 ? 142 : 76) : (i === 0 ? 128 : 74)}px; font-weight:700; line-height:0.98; letter-spacing:-0.04em;">
                    ${i === 0 ? renderGradientText(m.value || '', m.value || '', skin, accent) : `<span style="color:${skin.ink};">${escapeHtml(m.value || '')}</span>`}
                  </div>
                  <div style="margin-top:10px; font-size:26px; color:${skin.inkSub};">${escapeHtml(m.label || '')}</div>
                </div>`).join('')}
            </div>
            ${beat.image ? `<div style="border-radius:26px; overflow:hidden; border:1px solid ${skin.accentSoft};">
              <img src="${escapeHtml(beat.image)}" style="width:100%; height:${isPortrait ? 430 : 380}px; object-fit:cover; display:block;" alt="" />
            </div>` : ''}
          </div>
        </div>`;
    },
    update(ctx) {
      const { beat, el, stageT, helpers } = ctx;
      const { invLerp, animateNumericText, applyEnterMotion, computeItemDt } = helpers;
      const panel = el.querySelector('[data-role="bs-panel"]');
      if (panel) {
        applyEnterMotion(panel, stageT - 0.12, beat.enterAnim || 'spring-pop', { preset: 'bouncy', distance: 40, fromScale: 0.92 });
      }
      const metrics = Array.isArray(beat.metrics) ? beat.metrics.slice(0, 2) : [];
      if (typeof animateNumericText === 'function') {
        [0, 1].forEach(i => {
          const mv = el.querySelector(`[data-role="bs-mval-${i}"]`);
          if (!mv) return;
          const dt = computeItemDt(metrics[i], 0.16 + i * 0.14);
          const raw = mv.dataset.raw || '';
          const targetEl = mv.querySelector('span') || mv;
          const u = invLerp(0, 0.72, dt);
          targetEl.textContent = animateNumericText(raw, u);
        });
      }
    },
  });

  // 6. watermark-opener：安全右侧竖排水印 + 齐左大字 + 核心成果双卡（杜绝干瘪纯散文）
  Stage.registerKind('A', 'watermark-opener', {
    build(ctx) {
      const { beat, inner, isPortrait, skin, accent, helpers } = ctx;
      const { escapeHtml, renderTitleLines, renderBarPill, getSkinTitleFont } = helpers;
      const tf = getSkinTitleFont(skin);
      const cards = Array.isArray(beat.cards) ? beat.cards.slice(0, 2) : [];
      inner.innerHTML = `
        <div class="ks-pool-root" style="width:${isPortrait ? 944 : 1580}px; position:relative; display:flex; flex-direction:column; gap:34px;">
          ${beat.watermark ? `<div style="position:absolute; right:-10px; top:-20px; writing-mode:vertical-rl; font-family:${tf};
               font-size:${isPortrait ? 260 : 220}px; line-height:0.95; color:${skin.accentSoft}; opacity:0.55; pointer-events:none; user-select:none; z-index:0;">
            ${escapeHtml(beat.watermark)}
          </div>` : ''}
          <div data-role="wm-head" style="position:relative; z-index:2; max-width:${isPortrait ? 740 : 1120}px;">
            <div style="font-family:${tf}; font-size:${isPortrait ? 82 : 76}px; font-weight:700; color:${skin.ink}; text-align:left;">
              ${renderTitleLines(beat.titleLines || beat.title, beat.highlight, skin, accent)}
            </div>
            ${beat.subline ? `<div style="margin-top:34px; display:flex; align-items:center; gap:16px; font-size:30px; font-weight:500; color:${skin.inkSub};">
              ${renderBarPill(accent.hex, 32)}
              <span>${escapeHtml(beat.subline)}</span>
            </div>` : ''}
          </div>
          ${cards.length ? `<div data-role="wm-cards" style="position:relative; z-index:2; display:grid; grid-template-columns:1fr 1fr; gap:24px;">
            ${cards.map((c, i) => `
              <div style="${cardStyle(skin, 'border-radius:34px; padding:34px 36px;', ctx)}">
                <div style="font-family:${tf}; font-size:66px; color:${i === 0 ? accent.hex : skin.ink}; line-height:1.05;">${escapeHtml(c.value || '')}</div>
                <div style="margin-top:12px; font-size:26px; font-weight:600; color:${skin.ink};">${escapeHtml(c.title || '')}</div>
                ${c.desc ? `<div style="margin-top:8px; font-size:22px; color:${skin.inkSub}; line-height:1.5;">${escapeHtml(c.desc)}</div>` : ''}
              </div>`).join('')}
          </div>` : ''}
        </div>`;
    },
    update(ctx) {
      const { el, stageT, helpers } = ctx;
      const { clamp, lerp, spring } = helpers;
      const cards = el.querySelector('[data-role="wm-cards"]');
      if (cards) {
        const p = clamp(spring(Math.max(0, stageT - 0.22), 'snappy'), 0, 1);
        cards.style.opacity = String(p.toFixed(3));
        cards.style.transform = `translate3d(0, ${lerp(32, 0, p).toFixed(1)}px, 0)`;
      }
    },
  });

  // 7. dual-shot-hook：双屏实机前后对比开场
  Stage.registerKind('A', 'dual-shot-hook', {
    build(ctx) {
      const { beat, inner, isPortrait, skin, accent, helpers } = ctx;
      const { escapeHtml, renderTitleLines, getSkinTitleFont } = helpers;
      const tf = getSkinTitleFont(skin);
      const left = beat.left || {};
      const right = beat.right || {};
      inner.innerHTML = `
        <div class="ks-pool-root" style="width:${isPortrait ? 944 : 1620}px; display:flex; flex-direction:column; gap:30px;">
          <div style="font-family:${tf}; font-size:${isPortrait ? 76 : 70}px; font-weight:700; color:${skin.ink}; text-align:left;">
            ${renderTitleLines(beat.titleLines || beat.title, beat.highlight, skin, accent)}
          </div>
          <div style="display:grid; grid-template-columns:1fr 1fr; gap:24px;">
            <div data-role="ds-0" style="${cardStyle(skin, 'border-radius:34px; padding:18px; opacity:0.88;', ctx)}">
              <div style="font-size:24px; font-weight:600; color:${skin.inkMute}; margin-bottom:14px;">${escapeHtml(left.label || '之前')}</div>
              <img src="${escapeHtml(left.image || '')}" style="width:100%; height:${isPortrait ? 520 : 420}px; object-fit:cover; border-radius:22px; display:block;" alt="" />
            </div>
            <div data-role="ds-1" style="${cardStyle(skin, `border-radius:34px; padding:18px; box-shadow:0 28px 64px ${accent.soft};`, ctx)}">
              <div style="font-size:24px; font-weight:700; color:${accent.hex}; margin-bottom:14px;">${escapeHtml(right.label || '之后')}</div>
              <img src="${escapeHtml(right.image || '')}" style="width:100%; height:${isPortrait ? 520 : 420}px; object-fit:cover; border-radius:22px; display:block;" alt="" />
            </div>
          </div>
        </div>`;
    },
    update(ctx) {
      const { el, stageT, helpers } = ctx;
      const { clamp, lerp, spring } = helpers;
      [0, 1].forEach(i => {
        const n = el.querySelector(`[data-role="ds-${i}"]`);
        if (!n) return;
        const p = clamp(spring(Math.max(0, stageT - i * 0.22), 'snappy'), 0, 1);
        n.style.opacity = String(p.toFixed(3));
        n.style.transform = `translate3d(0, ${lerp(36, 0, p).toFixed(1)}px, 0)`;
      });
    },
  });
  // 8. soundwave-opener：动态声场大字开场（无卡片边框，提炼苹果发布会声场光柱＋超大苹果多色渐变巨字）
  Stage.registerKind('A', 'soundwave-opener', {
    exemptEmptyCheck: true,
    build(ctx) {
      const { beat, el, inner, isPortrait, skin, accent, helpers } = ctx;
      const { escapeHtml, renderTitleLines, renderGradientText, getSkinTitleFont } = helpers;
      const tf = getSkinTitleFont(skin);
      const darkStage = beat.darkStage !== false;
      if (darkStage) {
        el.style.backgroundColor = '#0B0D12';
      }
      const inkCol = darkStage ? '#F8FAFC' : skin.ink;
      const subCol = darkStage ? '#94A3B8' : skin.inkSub;
      const barCount = isPortrait ? 26 : 34;
      const barsHtml = Array.from({ length: barCount }, (_, i) => {
        const phase = (i / barCount) * Math.PI;
        const baseH = Math.round(28 + Math.sin(phase) * 145 + ((i * 19) % 34));
        return `<div data-role="sw-bar-${i}" data-base="${baseH}" style="flex:1; height:${baseH}px; border-radius:999px;
                     background:${skin.videoGradient || accent.hex}; opacity:0.88; transform-origin:center center;"></div>`;
      }).join('');
      const metrics = Array.isArray(beat.metrics) ? beat.metrics.slice(0, 2) : [];

      inner.innerHTML = `
        <div class="ks-pool-root" style="width:${isPortrait ? 944 : 1580}px; display:flex; flex-direction:column; gap:${isPortrait ? 44 : 36}px; align-items:flex-start;">
          <div data-role="sw-title" style="font-family:${tf}; font-size:${isPortrait ? 96 : 104}px; font-weight:700; line-height:1.12; color:${inkCol}; text-align:left;">
            ${renderTitleLines(beat.titleLines || beat.title, beat.highlight, skin, accent)}
          </div>
          ${beat.subline ? `<div data-role="sw-sub" style="font-size:${isPortrait ? 32 : 30}px; color:${subCol}; line-height:1.48; max-width:92%;">${escapeHtml(beat.subline)}</div>` : ''}
          <div data-role="sw-field" style="width:100%; height:${isPortrait ? 240 : 210}px; display:flex; align-items:center; gap:${isPortrait ? 12 : 14}px; padding:12px 4px;">
            ${barsHtml}
          </div>
          ${metrics.length ? `<div data-role="sw-metrics" style="width:100%; display:grid; grid-template-columns:repeat(${metrics.length}, 1fr); gap:24px; padding-top:8px; border-top:1px solid ${darkStage ? 'rgba(255,255,255,0.14)' : skin.surfaceSoft};">
            ${metrics.map((m, i) => `
              <div data-role="sw-mitem-${i}">
                <div data-role="sw-mval-${i}" data-raw="${escapeHtml(m.value || '')}" style="font-family:${tf}; font-size:${isPortrait ? 72 : 68}px; font-weight:700; line-height:1.05;">
                  ${i === 0 ? renderGradientText(m.value || '', m.value || '', skin, accent) : `<span style="color:${inkCol};">${escapeHtml(m.value || '')}</span>`}
                </div>
                <div style="margin-top:8px; font-size:24px; color:${subCol};">${escapeHtml(m.label || '')}</div>
              </div>`).join('')}
          </div>` : ''}
        </div>`;
    },
    update(ctx) {
      const { beat, el, stageT, local, helpers } = ctx;
      const { clamp, spring, invLerp, animateNumericText, applyEnterMotion, computeItemDt } = helpers;
      const sub = el.querySelector('[data-role="sw-sub"]');
      if (sub) {
        applyEnterMotion(sub, stageT - 0.14, 'spring-pop', { preset: 'snappy', distance: 18, fromScale: 0.98 });
      }
      el.querySelectorAll('[data-role^="sw-bar-"]').forEach((bar, i) => {
        const base = Number(bar.dataset.base || 80);
        const wave = 0.56 + 0.44 * Math.sin(local * 4.6 + i * 0.48) * Math.cos(local * 2.1 - i * 0.22);
        const enter = clamp(spring(Math.max(0, stageT - i * 0.012), 'bouncy'), 0, 1);
        const h = Math.max(18, base * (0.45 + 0.72 * wave) * enter);
        bar.style.height = `${h.toFixed(1)}px`;
        bar.style.opacity = String((0.42 + 0.54 * wave).toFixed(3));
      });
      const metrics = Array.isArray(beat.metrics) ? beat.metrics.slice(0, 2) : [];
      [0, 1].forEach(i => {
        const dt = computeItemDt(metrics[i], 0.22 + i * 0.14);
        const mItem = el.querySelector(`[data-role="sw-mitem-${i}"]`);
        if (mItem) {
          applyEnterMotion(mItem, dt, (metrics[i] && metrics[i].enterAnim) || 'spring-pop', { preset: 'pop', distance: 30, fromScale: 0.88 });
        }
        if (typeof animateNumericText === 'function') {
          const mv = el.querySelector(`[data-role="sw-mval-${i}"]`);
          if (!mv) return;
          const sp = mv.querySelector('span') || mv;
          sp.textContent = animateNumericText(mv.dataset.raw || '', invLerp(0, 0.72, dt));
        }
      });
    },
  });
})(typeof window !== 'undefined' ? window : globalThis);
