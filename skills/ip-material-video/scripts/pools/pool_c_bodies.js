/**
 * C 池双画幅新正文插件集（7 个全新 + 原有 11 个正文拍型 = 18 个 C 池正文）
 * 严格遵循：
 *   - Bento Hero 面积差、短边 18% 圆角、横 16 / 纵 24 间距（按画幅等比）、1% 微灰差悬浮
 *   - 苹果同色系渐变重点字 + Medium 1.8x / Light 1.5x 行距
 *   - 严禁大圆角弯弧 border-left（改笔直内嵌短圆角色条）、严禁下半幅大块空洞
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

  function applyInlineHighlight(text, phrases, skin, accent, escapeHtml) {
    let html = escapeHtml(text || '');
    const list = Array.isArray(phrases) ? phrases : (phrases ? [phrases] : []);
    list.forEach(p => {
      const ep = escapeHtml(p);
      if (ep && html.includes(ep)) {
        html = html.split(ep).join(
          `<span style="background:linear-gradient(transparent 54%, ${accent.soft} 54%); padding:0 5px; font-weight:600; color:${skin.ink};">${ep}</span>`
        );
      }
    });
    return html;
  }

  // 1. bento-showcase：Bento 便当宫格（1 大 Hero 实机卡 + 2 小指标卡，横 16 / 纵 24 比例）
  Stage.registerKind('C', 'bento-showcase', {
    build(ctx) {
      const { beat, inner, isPortrait, skin, accent, helpers } = ctx;
      const { escapeHtml, renderTitleLines, renderGradientText, getSkinTitleFont } = helpers;
      const tf = getSkinTitleFont(skin);
      const hero = beat.hero || {};
      const cards = Array.isArray(beat.cards) ? beat.cards.slice(0, 2) : [];
      const padW = isPortrait ? 944 : 1620;

      const darkHero = beat.darkHero === true || (beat.darkHero !== false && skin.mode === 'light');
      const heroBg = darkHero
        ? `background:${skin.propDarkSurface || '#111318'}; color:#F8FAFC; box-shadow:0 30px 72px rgba(15,23,42,0.24); border:1px solid rgba(255,255,255,0.10);`
        : cardStyle(skin, '', ctx);
      const heroTitleHtml = darkHero
        ? renderGradientText(hero.title || '', hero.title || '', skin, accent)
        : `<span style="color:${accent.hex};">${escapeHtml(hero.title || '')}</span>`;
      const heroDescColor = darkHero ? '#CBD5E1' : skin.inkSub;
      const bleedStyle = beat.bleedImage
        ? 'margin:-14px -22px -14px 0; transform:rotate(-1.5deg); box-shadow:0 24px 52px rgba(0,0,0,0.34);'
        : `border:1px solid ${darkHero ? 'rgba(255,255,255,0.14)' : skin.surfaceSoft}; box-shadow:0 14px 30px rgba(15,23,42,0.12);`;

      const heroHtml = `
        <div data-role="bs-hero" style="${heroBg} border-radius:42px; padding:${isPortrait ? '42px 42px' : '34px 40px'}; min-height:${isPortrait ? 440 : 360}px; display:grid; grid-template-columns:${isPortrait ? '1fr 346px' : '1fr 460px'}; gap:28px; align-items:center; overflow:${beat.bleedImage ? 'visible' : 'hidden'};">
          <div>
            <div style="font-family:${tf}; font-size:${isPortrait ? 48 : 44}px; font-weight:700; margin-bottom:16px; line-height:1.18;">${heroTitleHtml}</div>
            <div style="font-size:${isPortrait ? 27 : 25}px; color:${heroDescColor}; line-height:1.75;">
              ${applyInlineHighlight(hero.desc || '', hero.highlights, darkHero ? Object.assign({}, skin, { ink: '#FFFFFF' }) : skin, accent, escapeHtml).replace(/\n/g, '<br/>')}
            </div>
          </div>
          ${hero.image ? `<div style="border-radius:26px; overflow:hidden; ${bleedStyle}">
            <img src="${escapeHtml(hero.image)}" style="width:100%; height:${isPortrait ? 336 : 330}px; object-fit:cover; object-position:top; display:block;" alt="" />
          </div>` : ''}
        </div>`;

      const smallHtml = cards.map((c, i) => {
        const isFilled = Boolean(c.filled);
        const cStyle = isFilled
          ? `background:${accent.hex}; color:#FFFFFF; box-shadow:0 22px 46px ${accent.glow}; border:none;`
          : cardStyle(skin, '', ctx);
        const cLabelCol = isFilled ? 'rgba(255,255,255,0.86)' : skin.inkSub;
        const cValHtml = isFilled
          ? `<span style="color:#FFFFFF;">${escapeHtml(c.value || '')}</span>`
          : (i === 0 ? renderGradientText(c.value || '', c.value || '', skin, accent) : `<span style="color:${skin.ink};">${escapeHtml(c.value || '')}</span>`);
        const cDescCol = isFilled ? 'rgba(255,255,255,0.82)' : skin.inkMute;
        return `
        <div data-role="bs-card-${i}" style="${cStyle} border-radius:34px; padding:${isPortrait ? '24px 28px' : '26px 32px'}; display:flex; flex-direction:column; justify-content:space-between;">
          <div style="font-size:23px; color:${cLabelCol};">${escapeHtml(c.label || '')}</div>
          <div style="margin-top:10px; font-family:${tf}; font-size:${isPortrait ? 62 : 64}px; line-height:1.06;">${cValHtml}</div>
          ${c.desc ? `<div style="margin-top:8px; font-size:21px; color:${cDescCol};">${escapeHtml(c.desc)}</div>` : ''}
        </div>`;
      }).join('');

      if (isPortrait) {
        inner.innerHTML = `
          <div class="ks-pool-root" style="width:${padW}px; display:flex; flex-direction:column; gap:26px;">
            <div style="font-family:${tf}; font-size:78px; font-weight:700; color:${skin.ink}; text-align:left;">
              ${renderTitleLines(beat.titleLines || beat.title, beat.highlight, skin, accent)}
            </div>
            ${beat.subline ? `<div style="font-size:28px; font-weight:300; line-height:1.5; color:${skin.inkSub};">${escapeHtml(beat.subline)}</div>` : ''}
            <div style="display:flex; flex-direction:column; gap:28px; margin-top:8px;">
              ${heroHtml}
              <div style="display:grid; grid-template-columns:1fr 1fr; gap:20px;">${smallHtml}</div>
            </div>
          </div>`;
      } else {
        inner.innerHTML = `
          <div class="ks-pool-root" style="width:${padW}px; display:flex; flex-direction:column; gap:28px;">
            <div style="font-family:${tf}; font-size:70px; font-weight:700; color:${skin.ink}; text-align:left;">
              ${renderTitleLines(beat.titleLines || beat.title, beat.highlight, skin, accent)}
            </div>
            <div style="display:grid; grid-template-columns:1.55fr 1fr; gap:24px; align-items:stretch;">
              ${heroHtml}
              <div style="display:flex; flex-direction:column; gap:24px;">${smallHtml}</div>
            </div>
          </div>`;
      }
    },
    update(ctx) {
      const { beat, el, helpers } = ctx;
      const { applyEnterMotion, computeItemDt } = helpers;
      const hero = el.querySelector('[data-role="bs-hero"]');
      if (hero) {
        const hDt = computeItemDt(beat.hero, 0.08);
        applyEnterMotion(hero, hDt, beat.enterAnim || 'mask-unveil', { dir: 'down', distance: 22 });
      }
      const cards = Array.isArray(beat.cards) ? beat.cards.slice(0, 2) : [];
      [0, 1].forEach(i => {
        const c = el.querySelector(`[data-role="bs-card-${i}"]`);
        if (!c) return;
        const cDt = computeItemDt(cards[i], 0.20 + i * 0.14);
        applyEnterMotion(c, cDt, (cards[i] && cards[i].enterAnim) || 'spring-pop', { preset: 'pop', distance: 38, fromScale: 0.88 });
      });
    },
  });

  // 2. cyber-dashboard：轻赛博深板岩仪表盘（柱状图 + 进度条 + 活跃热力格，严格单一强调色）
  Stage.registerKind('C', 'cyber-dashboard', {
    build(ctx) {
      const { beat, inner, isPortrait, skin, accent, helpers } = ctx;
      const { escapeHtml, renderTitleLines, renderGradientText, getSkinTitleFont } = helpers;
      const tf = getSkinTitleFont(skin);
      const bars = Array.isArray(beat.bars) && beat.bars.length ? beat.bars : [26, 38, 34, 52, 48, 64, 78, 95, 86, 100];
      const maxBar = Math.max(...bars) || 1;
      const prog = beat.progress || { label: '缓存命中率', value: '82.1%', ratio: 0.82 };
      const heat = beat.heatmap || { label: '每一天，都有真实跑批记录', badge: '184 活跃日', cells: 18 };
      const padW = isPortrait ? 944 : 1620;

      const cardCss = cardStyle(skin, 'border-radius:32px; padding:32px 36px; display:flex; flex-direction:column; justify-content:space-between;', ctx);
      inner.innerHTML = `
        <div class="ks-pool-root" style="width:${padW}px; display:flex; flex-direction:column; gap:${isPortrait ? 30 : 28}px;">
          <div style="font-family:${tf}; font-size:${isPortrait ? 76 : 70}px; font-weight:700; color:${skin.ink}; text-align:left;">
            ${renderTitleLines(beat.titleLines || beat.title, beat.highlight, skin, accent)}
          </div>
          <div style="display:grid; grid-template-columns:${isPortrait ? '1.15fr 0.85fr' : '1.2fr 1fr'}; gap:22px;">
            <div data-role="cd-c0" style="${cardCss} min-height:${isPortrait ? 320 : 290}px;">
              <div style="font-size:24px; color:${skin.inkSub};">${escapeHtml(beat.mainLabel || '累计处理总量')}</div>
              <div data-role="cd-main-val" data-raw="${escapeHtml(beat.mainValue || '1.28 B')}" style="font-family:${tf}; font-size:${isPortrait ? 84 : 80}px; line-height:1.05;">
                ${renderGradientText(beat.mainValue || '1.28 B', beat.mainValue || '1.28 B', skin, accent)}
              </div>
              <div style="display:flex; align-items:flex-end; gap:10px; height:84px; margin-top:16px;">
                ${bars.map((b, i) => `<div data-role="cd-bar-${i}" data-target="${Math.max(16, Math.round((b / maxBar) * 100))}"
                     style="flex:1; height:10%; border-radius:6px; background:${i >= bars.length - 4 ? accent.hex : skin.accentSoft};"></div>`).join('')}
              </div>
            </div>
            <div data-role="cd-c1" style="${cardCss} min-height:${isPortrait ? 320 : 290}px;">
              <div style="font-size:24px; color:${skin.inkSub};">${escapeHtml(prog.label || '')}</div>
              <div style="font-family:${tf}; font-size:${isPortrait ? 80 : 76}px; color:${skin.ink}; line-height:1.05;">
                ${escapeHtml(prog.value || '')}
              </div>
              <div style="height:14px; border-radius:999px; background:${skin.surfaceSoft}; overflow:hidden; margin-top:20px;">
                <div data-role="cd-prog" data-ratio="${Number(prog.ratio != null ? prog.ratio : 0.8)}"
                     style="height:100%; width:0%; border-radius:999px; background:${skin.videoGradient || accent.hex};"></div>
              </div>
            </div>
            <div data-role="cd-c2" style="${cardCss} grid-column:span 2; gap:22px;">
              <div style="display:flex; justify-content:space-between; align-items:center;">
                <span style="font-size:24px; color:${skin.inkSub};">${escapeHtml(heat.label || '')}</span>
                <span style="font-size:24px; font-weight:700; color:${accent.hex};">${escapeHtml(heat.badge || '')}</span>
              </div>
              <div style="display:grid; grid-template-columns:repeat(${Number(heat.cells || 18)}, 1fr); gap:10px;">
                ${Array.from({ length: Number(heat.cells || 18) }, (_, i) => {
                  const lvl = (i * 7 + 3) % 5;
                  const bg = lvl >= 3 ? accent.hex : (lvl >= 1 ? accent.glow : skin.accentSoft);
                  return `<div data-role="cd-heat-${i}" style="height:26px; border-radius:5px; background:${bg}; opacity:0.2;"></div>`;
                }).join('')}
              </div>
            </div>
          </div>
        </div>`;
    },
    update(ctx) {
      const { el, stageT, helpers } = ctx;
      const { clamp, invLerp, EASE, animateNumericText } = helpers;
      const mv = el.querySelector('[data-role="cd-main-val"]');
      if (mv && typeof animateNumericText === 'function') {
        const sp = mv.querySelector('span') || mv;
        sp.textContent = animateNumericText(mv.dataset.raw || '', invLerp(0.08, 1.05, stageT));
      }
      el.querySelectorAll('[data-role^="cd-bar-"]').forEach((bar, i) => {
        const u = EASE.expoOut(invLerp(0.08 + i * 0.04, 0.58 + i * 0.04, stageT));
        bar.style.height = `${(Number(bar.dataset.target || 50) * u).toFixed(1)}%`;
      });
      const pr = el.querySelector('[data-role="cd-prog"]');
      if (pr) {
        const u = EASE.expoOut(invLerp(0.18, 0.92, stageT));
        pr.style.width = `${(Number(pr.dataset.ratio || 0.8) * 100 * u).toFixed(1)}%`;
      }
      el.querySelectorAll('[data-role^="cd-heat-"]').forEach((cell, i) => {
        const u = clamp((stageT - (0.28 + i * 0.025)) / 0.18, 0.15, 1);
        cell.style.opacity = String(u.toFixed(3));
      });
    },
  });

  // 3. steps-split：苹果官网「左选右切」（左侧 3 步按 at 依次点亮微灰悬浮 + 笔直短条，右侧实机同步）
  Stage.registerKind('C', 'steps-split', {
    build(ctx) {
      const { beat, inner, isPortrait, skin, accent, helpers } = ctx;
      const { escapeHtml, renderTitleLines, renderBarPill, getSkinTitleFont } = helpers;
      const tf = getSkinTitleFont(skin);
      const steps = Array.isArray(beat.steps) ? beat.steps.slice(0, 3) : [];
      const padW = isPortrait ? 944 : 1640;

      const listHtml = `
        <div style="display:flex; flex-direction:column; gap:18px; width:100%;">
          ${steps.map((st, i) => `
            <div data-role="ss-step-${i}" style="border-radius:26px; padding:22px 26px; display:flex; align-items:flex-start; gap:16px; transition:none;">
              <span data-role="ss-bar-${i}" style="display:inline-block; width:6px; height:32px; border-radius:99px; background:${skin.surfaceSoft}; flex-shrink:0; margin-top:4px;"></span>
              <div>
                <div style="font-size:${isPortrait ? 30 : 28}px; font-weight:700; color:${skin.ink};">${escapeHtml(st.title || '')}</div>
                ${st.desc ? `<div style="margin-top:8px; font-size:${isPortrait ? 23 : 22}px; color:${skin.inkSub}; line-height:1.6;">${escapeHtml(st.desc)}</div>` : ''}
              </div>
            </div>`).join('')}
        </div>`;

      const mediaHtml = `
        <div data-role="ss-media" style="position:relative; display:flex; justify-content:center; align-items:center;">
          <div style="width:${isPortrait ? 380 : 380}px; border-radius:${beat.phoneFrame === false ? 32 : 52}px; background:${beat.phoneFrame === false ? skin.surface : skin.ink};
               padding:${beat.phoneFrame === false ? 12 : 14}px; box-shadow:0 30px 68px rgba(15,23,42,0.16);">
            <img data-role="ss-img" src="${escapeHtml(beat.image || (steps[0] && steps[0].image) || '')}"
                 style="width:100%; max-height:${isPortrait ? 470 : 620}px; object-fit:cover; border-radius:${beat.phoneFrame === false ? 22 : 40}px; display:block;" alt="" />
          </div>
          ${beat.stamp ? `<div style="position:absolute; top:-16px; right:${isPortrait ? 180 : -14}px; background:${skin.surface}; color:${accent.hex};
               border:3px solid ${accent.hex}; border-radius:16px; padding:8px 20px; font-family:${tf}; font-size:26px; transform:rotate(6deg);">${escapeHtml(beat.stamp)}</div>` : ''}
        </div>`;

      if (isPortrait) {
        inner.innerHTML = `
          <div class="ks-pool-root" style="width:${padW}px; display:flex; flex-direction:column; gap:26px;">
            <div style="font-family:${tf}; font-size:74px; font-weight:700; color:${skin.ink}; text-align:left;">
              ${renderTitleLines(beat.titleLines || beat.title, beat.highlight, skin, accent)}
            </div>
            ${listHtml}
            ${mediaHtml}
          </div>`;
      } else {
        inner.innerHTML = `
          <div class="ks-pool-root" style="width:${padW}px; display:grid; grid-template-columns:1.15fr 0.85fr; gap:56px; align-items:center;">
            <div style="display:flex; flex-direction:column; gap:32px;">
              <div style="font-family:${tf}; font-size:72px; font-weight:700; color:${skin.ink}; text-align:left;">
                ${renderTitleLines(beat.titleLines || beat.title, beat.highlight, skin, accent)}
              </div>
              ${listHtml}
            </div>
            ${mediaHtml}
          </div>`;
      }
    },
    update(ctx) {
      const { el, beat, local, stageT, beatDur, transDur, skin, accent } = ctx;
      const steps = Array.isArray(beat.steps) ? beat.steps.slice(0, 3) : [];
      const resolveStepAt = s => (
        s && s._resolvedLocalAt != null && Number.isFinite(Number(s._resolvedLocalAt))
          ? Number(s._resolvedLocalAt)
          : (s && s.at != null && Number.isFinite(Number(s.at)) ? Number(s.at) : null)
      );
      const hasAt = steps.some(s => resolveStepAt(s) != null);
      let activeIdx = 0;
      if (hasAt) {
        steps.forEach((s, i) => {
          const tr = resolveStepAt(s);
          if (tr != null && local >= tr) activeIdx = i;
        });
      } else if (steps.length) {
        const usable = Math.max(0.6, beatDur - transDur * 0.65);
        activeIdx = Math.min(steps.length - 1, Math.floor((stageT / usable) * steps.length));
      }
      steps.forEach((st, i) => {
        const row = el.querySelector(`[data-role="ss-step-${i}"]`);
        const bar = el.querySelector(`[data-role="ss-bar-${i}"]`);
        if (!row) return;
        const on = i === activeIdx;
        row.style.background = on ? skin.surface : 'transparent';
        row.style.boxShadow = on ? skin.shadow : 'none';
        row.style.opacity = on ? '1' : '0.48';
        if (bar) bar.style.background = on ? accent.hex : skin.surfaceSoft;
      });
      const img = el.querySelector('[data-role="ss-img"]');
      if (img && steps[activeIdx] && steps[activeIdx].image) {
        const targetSrc = steps[activeIdx].image;
        if (img.getAttribute('src') !== targetSrc) img.setAttribute('src', targetSrc);
      }
    },
  });

  // 4. metrics-matrix：苹果官网关键数据矩阵（1 Hero 大数 + 2 小数 Bento，1% 微灰差悬浮）
  Stage.registerKind('C', 'metrics-matrix', {
    build(ctx) {
      const { beat, inner, isPortrait, skin, accent, helpers } = ctx;
      const { escapeHtml, renderTitleLines, renderGradientText, getSkinTitleFont } = helpers;
      const tf = getSkinTitleFont(skin);
      const hero = beat.hero || {};
      const cards = Array.isArray(beat.cards) ? beat.cards.slice(0, 2) : [];
      const padW = isPortrait ? 944 : 1620;

      inner.innerHTML = `
        <div class="ks-pool-root" style="width:${padW}px; display:flex; flex-direction:column; gap:30px;">
          <div style="font-family:${tf}; font-size:${isPortrait ? 74 : 68}px; font-weight:700; color:${skin.ink}; text-align:left;">
            ${renderTitleLines(beat.titleLines || beat.title, beat.highlight, skin, accent)}
          </div>
          <div style="display:grid; grid-template-columns:${isPortrait ? '1fr' : '1.15fr 1fr'}; gap:24px; align-items:stretch;">
            <div data-role="mm-hero" style="${cardStyle(skin, `border-radius:42px; padding:${isPortrait ? '46px 48px' : '46px 48px'}; display:flex; flex-direction:column; justify-content:space-between; min-height:${isPortrait ? 410 : 440}px;`, ctx)}">
              <div style="font-size:26px; color:${skin.inkSub};">${escapeHtml(hero.label || '')}</div>
              <div data-role="mm-hero-val" data-raw="${escapeHtml(hero.value || '')}" style="font-family:${tf}; font-size:${isPortrait ? 144 : 132}px; font-weight:700; line-height:0.96; letter-spacing:-0.04em; margin:20px 0;">
                ${renderGradientText(hero.value || '', hero.value || '', skin, accent)}
              </div>
              <div style="font-size:25px; font-weight:300; line-height:1.55; color:${skin.inkMute};">${escapeHtml(hero.desc || '')}</div>
            </div>
            <div style="display:grid; grid-template-columns:${isPortrait ? '1fr 1fr' : '1fr'}; gap:22px;">
              ${cards.map((c, i) => `
                <div data-role="mm-c-${i}" style="${cardStyle(skin, `border-radius:34px; padding:28px 32px; display:flex; ${isPortrait ? 'flex-direction:column; justify-content:space-between;' : 'align-items:center; justify-content:space-between;'}`, ctx)}">
                  <div>
                    <div style="font-size:24px; color:${skin.inkSub};">${escapeHtml(c.label || '')}</div>
                    ${c.desc ? `<div style="margin-top:8px; font-size:21px; font-weight:300; color:${skin.inkMute};">${escapeHtml(c.desc)}</div>` : ''}
                  </div>
                  <div data-role="mm-cval-${i}" data-raw="${escapeHtml(c.value || '')}" style="font-family:${tf}; font-size:${isPortrait ? 64 : 66}px; font-weight:700; color:${skin.ink}; letter-spacing:-1.5px; ${isPortrait ? 'margin-top:16px;' : ''}">${escapeHtml(c.value || '')}</div>
                </div>`).join('')}
            </div>
          </div>
        </div>`;
    },
    update(ctx) {
      const { beat, el, helpers } = ctx;
      const { invLerp, animateNumericText, applyEnterMotion, computeItemDt } = helpers;
      const cards = Array.isArray(beat.cards) ? beat.cards.slice(0, 2) : [];
      const items = [beat.hero || {}, cards[0] || {}, cards[1] || {}];
      ['mm-hero', 'mm-c-0', 'mm-c-1'].forEach((role, i) => {
        const n = el.querySelector(`[data-role="${role}"]`);
        if (!n) return;
        const dt = computeItemDt(items[i], i * 0.14);
        const mode = (items[i] && items[i].enterAnim) || (i === 0 ? (beat.enterAnim || 'mask-unveil') : 'spring-pop');
        applyEnterMotion(n, dt, mode, i === 0
          ? { dir: 'down', distance: 22 }
          : { preset: 'pop', distance: 36, fromScale: 0.88 });
      });
      if (typeof animateNumericText === 'function') {
        const hv = el.querySelector('[data-role="mm-hero-val"]');
        if (hv) {
          const sp = hv.querySelector('span') || hv;
          const hDt = computeItemDt(beat.hero, 0.10);
          sp.textContent = animateNumericText(hv.dataset.raw || '', invLerp(0, 0.72, hDt));
        }
        [0, 1].forEach(i => {
          const cv = el.querySelector(`[data-role="mm-cval-${i}"]`);
          const cDt = computeItemDt(cards[i], 0.24 + i * 0.14);
          if (cv) cv.textContent = animateNumericText(cv.dataset.raw || '', invLerp(0, 0.72, cDt));
        });
      }
    },
  });

  // 5. annotate-doc：文档/AI 腔批注拆解卡（Medium 1.8x + 内联荧光笔/圈选 + 印章 + 斜挂批注条）
  Stage.registerKind('C', 'annotate-doc', {
    build(ctx) {
      const { beat, inner, isPortrait, skin, accent, helpers } = ctx;
      const { escapeHtml, renderTitleLines, renderGradientText, getSkinTitleFont } = helpers;
      const tf = getSkinTitleFont(skin);
      const doc = beat.doc || {};
      let bodyHtml = applyInlineHighlight(doc.text || '', doc.highlights, skin, accent, escapeHtml);
      if (doc.circleWord) {
        const ew = escapeHtml(doc.circleWord);
        if (bodyHtml.includes(ew)) {
          bodyHtml = bodyHtml.replace(
            ew,
            `<span style="position:relative; display:inline-block; padding:0 8px; font-weight:700;">${ew}<svg viewBox="0 0 120 66" style="position:absolute; left:-10px; top:-8px; width:calc(100% + 20px); height:calc(100% + 16px); pointer-events:none;"><path data-role="ad-circle" d="M 12 36 C 14 10, 98 8, 108 32 C 114 52, 74 60, 34 58 C 12 56, 6 42, 20 26" fill="none" stroke="${accent.hex}" stroke-width="5" stroke-linecap="round" stroke-dasharray="360" stroke-dashoffset="360"/></svg></span>`
          );
        }
      }
      const padW = isPortrait ? 944 : 1540;
      inner.innerHTML = `
        <div class="ks-pool-root" style="width:${padW}px; display:flex; flex-direction:column;">
          <div style="font-family:${tf}; font-size:${isPortrait ? 78 : 72}px; font-weight:700; color:${skin.ink}; text-align:left;">
            ${renderTitleLines(beat.titleLines || beat.title, beat.highlight, skin, accent)}
          </div>
          ${beat.subline ? `<div style="margin-top:34px; font-size:28px; font-weight:300; line-height:1.5; color:${skin.inkSub};">${escapeHtml(beat.subline)}</div>` : ''}
          <div data-role="ad-card" style="${cardStyle(skin, `margin-top:36px; border-radius:42px; padding:${isPortrait ? '42px 44px 48px' : '38px 46px 44px'}; position:relative;`, ctx)}">
            <div style="display:flex; justify-content:space-between; font-size:24px; color:${skin.inkMute}; margin-bottom:24px;">
              <span>${escapeHtml(doc.headerLeft || '')}</span>
              <span style="color:${accent.hex}; font-weight:700;">${escapeHtml(doc.headerRight || '')}</span>
            </div>
            <div style="font-size:${isPortrait ? 34 : 32}px; color:${skin.ink}; line-height:1.85; font-weight:400;">
              ${bodyHtml}
            </div>
            ${beat.stamp ? `<div data-role="ad-stamp" style="position:absolute; right:26px; bottom:-30px; background:${skin.ground}; color:${accent.hex};
                 border:3.5px solid ${accent.hex}; border-radius:18px; padding:10px 26px; font-family:${tf}; font-size:30px; transform:rotate(-5deg);
                 box-shadow:0 12px 26px ${accent.soft};">${escapeHtml(beat.stamp)}</div>` : ''}
          </div>
          ${beat.callout ? `<div data-role="ad-callout" style="margin-top:58px; align-self:flex-start; background:${skin.ink}; color:#FFFFFF;
               font-size:29px; font-weight:600; padding:18px 34px; border-radius:20px; transform:rotate(-1.8deg);
               box-shadow:0 18px 38px rgba(15,23,42,0.20);">${escapeHtml(beat.callout)}</div>` : ''}
        </div>`;
    },
    update(ctx) {
      const { beat, el, stageT, helpers } = ctx;
      const { clamp, lerp, spring, invLerp, EASE, applyEnterMotion } = helpers;
      const card = el.querySelector('[data-role="ad-card"]');
      const circ = el.querySelector('[data-role="ad-circle"]');
      const stamp = el.querySelector('[data-role="ad-stamp"]');
      const callout = el.querySelector('[data-role="ad-callout"]');
      if (card) {
        applyEnterMotion(card, stageT - 0.10, beat.enterAnim || 'mask-unveil', { dir: 'down', distance: 22 });
      }
      if (circ) {
        const u = EASE.cubicOut(invLerp(0.32, 0.80, stageT));
        circ.setAttribute('stroke-dashoffset', String((360 * (1 - u)).toFixed(1)));
      }
      if (stamp) {
        applyEnterMotion(stamp, stageT - 0.52, 'stamp-slam', { fromScale: 1.62, fromRot: -5 });
      }
      if (callout) {
        const p = clamp(spring(Math.max(0, stageT - 0.78), 'snappy'), 0, 1);
        callout.style.opacity = String(p.toFixed(3));
        callout.style.transform = `rotate(-1.8deg) translate3d(0, ${lerp(24, 0, p).toFixed(1)}px, 0)`;
      }
    },
  });

  // 6. cards-rail：苹果官网横向重点卡推进（每拍突出 1 张结果卡）
  Stage.registerKind('C', 'cards-rail', {
    build(ctx) {
      const { beat, inner, isPortrait, skin, accent, helpers } = ctx;
      const { escapeHtml, renderTitleLines, renderGradientText, getSkinTitleFont } = helpers;
      const tf = getSkinTitleFont(skin);
      const cards = Array.isArray(beat.cards) ? beat.cards.slice(0, 3) : [];
      const padW = isPortrait ? 944 : 1640;
      inner.innerHTML = `
        <div class="ks-pool-root" style="width:${padW}px; display:flex; flex-direction:column; gap:30px;">
          <div style="font-family:${tf}; font-size:${isPortrait ? 74 : 68}px; font-weight:700; color:${skin.ink}; text-align:left;">
            ${renderTitleLines(beat.titleLines || beat.title, beat.highlight, skin, accent)}
          </div>
          <div style="display:grid; grid-template-columns:${isPortrait ? '1fr' : `repeat(${Math.max(1, cards.length)}, 1fr)`}; gap:24px;">
            ${cards.map((c, i) => `
              <div data-role="cr-card-${i}" style="${cardStyle(skin, `border-radius:36px; padding:32px 34px; display:flex; flex-direction:column; justify-content:space-between; gap:18px;`, ctx)}">
                <div style="display:flex; align-items:center; justify-content:space-between;">
                  <span style="font-family:${tf}; font-size:32px; color:${accent.hex};">0${i + 1}</span>
                  ${c.badge ? `<span style="font-size:22px; color:${skin.inkSub}; font-weight:600;">${escapeHtml(c.badge)}</span>` : ''}
                </div>
                ${c.image ? `<img src="${escapeHtml(c.image)}" style="width:100%; height:${isPortrait ? 180 : 220}px; object-fit:cover; border-radius:20px; display:block;" alt="" />` : ''}
                <div>
                  <div style="font-size:32px; font-weight:700; color:${skin.ink};">${escapeHtml(c.title || '')}</div>
                  ${c.desc ? `<div style="margin-top:10px; font-size:23px; color:${skin.inkSub}; line-height:1.6;">${escapeHtml(c.desc)}</div>` : ''}
                </div>
              </div>`).join('')}
          </div>
        </div>`;
    },
    update(ctx) {
      const { el, beat, local, stageT, beatDur, transDur, helpers } = ctx;
      const { clamp, lerp, spring } = helpers;
      const cards = Array.isArray(beat.cards) ? beat.cards.slice(0, 3) : [];
      const resolveCardAt = c => (
        c && c._resolvedLocalAt != null && Number.isFinite(Number(c._resolvedLocalAt))
          ? Number(c._resolvedLocalAt)
          : (c && c.at != null && Number.isFinite(Number(c.at)) ? Number(c.at) : null)
      );
      const hasAt = cards.some(c => resolveCardAt(c) != null);
      let activeIdx = 0;
      if (hasAt) {
        cards.forEach((c, i) => {
          const tr = resolveCardAt(c);
          if (tr != null && local >= tr) activeIdx = i;
        });
      } else if (cards.length) {
        activeIdx = Math.min(cards.length - 1, Math.floor((stageT / Math.max(0.6, beatDur - transDur * 0.65)) * cards.length));
      }
      cards.forEach((_, i) => {
        const n = el.querySelector(`[data-role="cr-card-${i}"]`);
        if (!n) return;
        const stg = typeof helpers.accelStagger === 'function' ? helpers.accelStagger(i, 0.15, 0.78) : i * 0.14;
        const enter = clamp(spring(Math.max(0, stageT - stg), 'snappy'), 0, 1);
        const on = i === activeIdx;
        n.style.opacity = String((enter * (on ? 1.0 : 0.62)).toFixed(3));
        n.style.transform = `translate3d(${lerp(36, 0, enter).toFixed(1)}px, ${on ? -6 : 0}px, 0) scale(${on ? 1.02 : 0.98})`;
      });
    },
  });

  // 7. pitfall-compare：踩坑旧做法 vs 实操新写法 + 底部收益双卡（零弯弧边、零下方空洞）
  Stage.registerKind('C', 'pitfall-compare', {
    build(ctx) {
      const { beat, inner, isPortrait, skin, accent, helpers } = ctx;
      const { escapeHtml, renderTitleLines, renderBarPill, getSkinTitleFont } = helpers;
      const tf = getSkinTitleFont(skin);
      const bef = beat.before || {};
      const aft = beat.after || {};
      const stats = Array.isArray(beat.stats) ? beat.stats.slice(0, 2) : [];
      const padW = isPortrait ? 944 : 1620;

      inner.innerHTML = `
        <div class="ks-pool-root" style="width:${padW}px; display:flex; flex-direction:column; gap:26px;">
          <div style="font-family:${tf}; font-size:${isPortrait ? 74 : 68}px; font-weight:700; color:${skin.ink}; text-align:left;">
            ${renderTitleLines(beat.titleLines || beat.title, beat.highlight, skin, accent)}
          </div>
          <div style="display:grid; grid-template-columns:${isPortrait ? '1fr' : '0.82fr 1.18fr'}; gap:24px; align-items:stretch;">
            <div data-role="pc-bad" style="border-radius:34px; padding:${isPortrait ? '24px 32px' : '30px 34px'}; background:${skin.surfaceSoft}; color:${skin.inkMute}; position:relative; opacity:0.90;">
              ${beat.badStamp ? `<div style="position:absolute; right:24px; top:-18px; background:${skin.surface}; color:${accent.hex}; border:3px solid ${accent.hex}; border-radius:14px; padding:6px 18px; font-family:${tf}; font-size:24px; transform:rotate(5deg);">${escapeHtml(beat.badStamp)}</div>` : ''}
              <div style="font-size:23px; font-weight:600; margin-bottom:10px;">× ${escapeHtml(bef.label || '以前直接问')}</div>
              <div style="font-size:27px; line-height:1.65; text-decoration:line-through;">${escapeHtml(bef.text || bef.desc || '')}</div>
            </div>
            <div data-role="pc-good" style="${cardStyle(skin, `border-radius:38px; padding:${isPortrait ? '38px 42px' : '38px 42px'};`, ctx)}">
              <div style="display:flex; align-items:center; gap:14px; font-size:26px; font-weight:700; color:${accent.hex}; margin-bottom:14px;">
                ${renderBarPill(accent.hex, 28)}
                <span>✓ ${escapeHtml(aft.label || '直接照抄的新写法')}</span>
              </div>
              <div style="font-size:32px; line-height:1.75; color:${skin.ink}; font-weight:500;">
                ${applyInlineHighlight(aft.text || '', aft.highlights, skin, accent, escapeHtml)}
              </div>
            </div>
          </div>
          ${stats.length ? `<div data-role="pc-stats" style="display:grid; grid-template-columns:1fr 1fr; gap:24px;">
            ${stats.map((st, i) => `
              <div style="${cardStyle(skin, 'border-radius:34px; padding:30px 36px; display:flex; align-items:baseline; justify-content:space-between;', ctx)}">
                <span style="font-size:25px; color:${skin.inkSub};">${escapeHtml(st.label || '')}</span>
                <span style="font-family:${tf}; font-size:58px; color:${i === 0 ? accent.hex : skin.ink};">${escapeHtml(st.value || '')}</span>
              </div>`).join('')}
          </div>` : ''}
        </div>`;
    },
    update(ctx) {
      const { el, stageT, helpers } = ctx;
      const { clamp, lerp, spring } = helpers;
      ['pc-bad', 'pc-good', 'pc-stats'].forEach((role, i) => {
        const n = el.querySelector(`[data-role="${role}"]`);
        if (!n) return;
        const p = clamp(spring(Math.max(0, stageT - i * 0.22), 'snappy'), 0, 1);
        n.style.opacity = String(p.toFixed(3));
        n.style.transform = `translate3d(0, ${lerp(30, 0, p).toFixed(1)}px, 0)`;
      });
    },
  });

  // 8. video-clip：原生视频切片混排（支持 bleed:true 满宽无框出血、titleDock 四态重心与 camera/focusRect ECU 高清推镜）
  Stage.registerKind('C', 'video-clip', {
    build(ctx) {
      const { beat, el, inner, spec, padBottom, isPortrait, skin, accent, helpers } = ctx;
      const { escapeHtml, renderTitleLines, renderBarPill, getSkinTitleFont, createCamera } = helpers;
      const tf = getSkinTitleFont(skin);
      const isBleed = Boolean(beat.bleed);
      const isCinema = Boolean(beat.cinemaStage) && !isBleed;
      const dockMode = beat.titleDock || ((isBleed || isCinema) ? 'overlay-bottom' : 'top');
      const hasTitle = dockMode !== 'none' && Boolean((Array.isArray(beat.titleLines) && beat.titleLines.length) || beat.title);
      const hasSub = Boolean(beat.subline || beat.caption);
      const padW = isBleed ? spec.width : (isCinema ? (isPortrait ? 964 : 1600) : (isPortrait ? 944 : (hasTitle ? 1620 : 1720)));
      const boxH = isBleed
        ? spec.height
        : (isCinema ? (isPortrait ? 520 : 760) : (isPortrait ? (hasTitle ? 620 : 820) : (hasTitle ? 650 : 820)));
      const frames = Array.isArray(beat._vclipFrames) ? beat._vclipFrames : [];
      const winTitle = isBleed ? '' : (beat.windowTitle || '');

      if (frames.length && typeof Image !== 'undefined') {
        const preloads = (global.__STAGE_PRELOADS__ = global.__STAGE_PRELOADS__ || []);
        const imgs = frames.map(uri => {
          const im = new Image();
          im.src = uri;
          if (typeof im.decode === 'function') {
            preloads.push(im.decode().catch(() => {}));
          } else {
            preloads.push(new Promise(res => { im.onload = res; im.onerror = res; }));
          }
          return im;
        });
        inner.__vclipImages = imgs;
      } else {
        inner.__vclipImages = null;
      }

      // 预构建确定性 2D 推镜相机（支持 beat.camera 数组或 beat.focusRect + zoomFrom/zoomTo）
      inner.__vclipCam = null;
      if (typeof createCamera === 'function') {
        if (Array.isArray(beat.camera) && beat.camera.length >= 2) {
          try {
            const kfs = beat.camera.map(k => ({
              time: Number(k._resolvedLocalAt != null ? k._resolvedLocalAt : (k.at != null ? k.at : k.time || 0)),
              x: Number(k.x != null ? k.x : 0.5),
              y: Number(k.y != null ? k.y : 0.5),
              zoom: Math.max(1.0, Number(k.zoom || 1.0)),
            })).sort((a, b) => a.time - b.time);
            inner.__vclipCam = createCamera(kfs);
          } catch (_) {
            inner.__vclipCam = null;
          }
        } else if (beat.focusRect && typeof beat.focusRect === 'object') {
          const fr = beat.focusRect;
          const cx = Number(fr.x || 0) + Number(fr.w || 0.5) * 0.5;
          const cy = Number(fr.y || 0) + Number(fr.h || 0.5) * 0.5;
          const zFrom = Math.max(1.0, Number(beat.zoomFrom || 1.0));
          const autoZ = Math.min(2.6, Math.max(1.45, 0.82 / Math.max(0.2, Math.max(Number(fr.w || 0.5), Number(fr.h || 0.5)))));
          const zTo = Math.max(1.0, Number(beat.zoomTo || autoZ));
          try {
            inner.__vclipCam = createCamera([
              { time: 0, x: zFrom > 1.05 ? cx : 0.5, y: zFrom > 1.05 ? cy : 0.5, zoom: zFrom },
              { time: 0.95, x: cx, y: cy, zoom: zTo },
            ]);
          } catch (_) {
            inner.__vclipCam = null;
          }
        }
      }

      const headerBar = winTitle ? `
        <div style="height:46px; padding:0 22px; background:rgba(15,23,42,0.88); display:flex; align-items:center; justify-content:space-between; border-bottom:1px solid rgba(255,255,255,0.08);">
          <div style="display:flex; gap:9px; align-items:center;">
            <span style="width:12px; height:12px; border-radius:50%; background:#FF5F56;"></span>
            <span style="width:12px; height:12px; border-radius:50%; background:#FFBD2E;"></span>
            <span style="width:12px; height:12px; border-radius:50%; background:#27C93F;"></span>
          </div>
          <span style="font-size:20px; color:#CBD5E1; font-weight:500;">${escapeHtml(winTitle)}</span>
          <span style="font-size:18px; color:${accent.hex}; font-weight:600;">LIVE</span>
        </div>` : '';

      const mediaBody = frames.length
        ? `<canvas data-role="vclip-canvas" width="${padW}" height="${boxH}" style="width:100%; height:${boxH}px; display:block; background:#0B0D12;"></canvas>`
        : (beat.poster
          ? `<img src="${escapeHtml(beat.poster)}" style="width:100%; height:${boxH}px; object-fit:${beat.fit === 'contain' ? 'contain' : 'cover'}; display:block; background:#0B0D12;" />`
          : `<div style="width:100%; height:${boxH}px; background:#0B0D12;"></div>`);

      if (isBleed) {
        el.style.padding = '0';
        inner.style.width = '100%';
        inner.style.height = '100%';
        const darkSkin = Object.assign({}, skin, { mode: 'dark' });
        inner.innerHTML = `
          <div class="ks-pool-root" style="width:${spec.width}px; height:${spec.height}px; position:relative; background:#0B0D12;">
            <div data-role="vclip-box" data-bleed-media="1" style="width:${spec.width}px; height:${boxH}px; position:relative; overflow:hidden; background:#0B0D12;">
              ${mediaBody}
              <div style="position:absolute; inset:0; pointer-events:none; background:linear-gradient(180deg, rgba(11,13,18,0.16) 0%, rgba(11,13,18,0) 40%, rgba(11,13,18,0.88) 78%, rgba(11,13,18,0.98) 100%);"></div>
            </div>
            ${(hasTitle || hasSub) ? `<div data-role="vclip-overlay" data-bleed-caption="1" style="position:absolute; left:${spec.safeX}px; right:${spec.safeX}px; bottom:${padBottom + 24}px; display:flex; flex-direction:column; gap:14px;">
              ${hasTitle ? `<div style="font-family:${tf}; font-size:${isPortrait ? 74 : 68}px; font-weight:700; color:#FFFFFF; text-align:left; text-shadow:0 4px 24px rgba(0,0,0,0.82);">
                ${renderTitleLines(beat.titleLines || beat.title, beat.highlight, darkSkin, accent)}
              </div>` : ''}
              ${hasSub ? `<div style="display:flex; align-items:center; gap:14px;">
                ${renderBarPill(accent.hex, 26)}
                <span style="font-size:${isPortrait ? 28 : 26}px; color:rgba(248,250,252,0.90); font-weight:500;">${escapeHtml(beat.subline || beat.caption || '')}</span>
              </div>` : ''}
            </div>` : ''}
          </div>`;
      } else if (isCinema) {
        // 无框电影景深舞台：同源高斯虚化动态环境底 + 1px 玻璃高光无框立体悬浮实机层 + 轻盈毛玻璃导览浮签
        el.classList.add('ks-full-stage');
        el.style.padding = '0';
        inner.style.width = spec.width + 'px';
        inner.style.height = spec.height + 'px';
        inner.style.position = 'relative';
        inner.style.overflow = 'hidden';
        const pillText = beat.subline || beat.caption || (Array.isArray(beat.titleLines) ? beat.titleLines.join(' · ') : (beat.title || ''));
        const safeStageBottom = isPortrait ? Math.max(padBottom, 344) : padBottom;
        const stageCenterTop = Math.round(spec.safeTop + (spec.height - spec.safeTop - safeStageBottom - boxH) * 0.54);
        inner.innerHTML = `
          <div style="width:${spec.width}px; height:${spec.height}px; position:relative; overflow:hidden; background:#07090D;">
            <canvas data-role="vclip-ambient" width="320" height="${isPortrait ? 426 : 180}"
              style="position:absolute; inset:0; width:100%; height:100%; filter:blur(42px) saturate(1.65) brightness(0.42); transform:scale(1.16); pointer-events:none;"></canvas>
            <div style="position:absolute; inset:0; pointer-events:none; background:radial-gradient(900px 680px at 50% 46%, rgba(245,158,11,0.16), rgba(7,9,13,0.72) 74%, rgba(7,9,13,0.94) 100%);"></div>
            ${pillText ? `<div data-role="vclip-overlay" data-bleed-caption="1"
              style="position:absolute; left:${spec.safeX}px; top:${Math.max(spec.safeTop, stageCenterTop - 92)}px; display:inline-flex; align-items:center; gap:14px; padding:14px 28px; border-radius:999px; background:rgba(15,19,28,0.72); backdrop-filter:blur(22px); -webkit-backdrop-filter:blur(22px); border:1px solid rgba(245,158,11,0.34); box-shadow:0 20px 48px rgba(0,0,0,0.52), inset 0 1px 0 rgba(255,255,255,0.18);">
              <span style="width:11px; height:11px; border-radius:50%; background:${accent.hex}; box-shadow:0 0 16px ${accent.hex};"></span>
              <span style="font-size:26px; font-weight:700; color:#F8FAFC; letter-spacing:0.01em;">${escapeHtml(pillText)}</span>
            </div>` : ''}
            <div data-role="vclip-box" class="ks-pool-root"
              style="position:absolute; left:${Math.round((spec.width - padW) * 0.5)}px; top:${stageCenterTop}px; width:${padW}px; height:${boxH}px; border-radius:30px; overflow:hidden; box-shadow:0 48px 116px rgba(0,0,0,0.86), 0 0 68px rgba(245,158,11,0.14), 0 0 0 1.5px rgba(255,255,255,0.20), inset 0 1px 0 rgba(255,255,255,0.32); background:#0B0D12;">
              ${mediaBody}
            </div>
          </div>`;
      } else {
        const titleHtml = hasTitle ? `<div style="font-family:${tf}; font-size:${isPortrait ? 70 : 62}px; font-weight:700; color:${skin.ink}; text-align:left;">
            ${renderTitleLines(beat.titleLines || beat.title, beat.highlight, skin, accent)}
          </div>` : '';
        const boxHtml = `<div data-role="vclip-box" style="${cardStyle(skin, 'border-radius:36px; overflow:hidden; padding:0;', ctx)}">
            ${headerBar}
            ${mediaBody}
          </div>`;
        const subHtml = hasSub ? `<div data-role="vclip-sub" style="${cardStyle(skin, 'border-radius:28px; padding:24px 32px; display:flex; align-items:center; gap:16px;', ctx)}">
            ${renderBarPill(accent.hex, 28)}
            <span style="font-size:${isPortrait ? 28 : 25}px; color:${skin.ink}; font-weight:500;">${escapeHtml(beat.subline || beat.caption || '')}</span>
          </div>` : '';
        inner.innerHTML = `
          <div class="ks-pool-root" style="width:${padW}px; display:flex; flex-direction:column; gap:${isPortrait ? 26 : 22}px;">
            ${dockMode === 'bottom' ? (boxHtml + titleHtml + subHtml) : (titleHtml + boxHtml + subHtml)}
          </div>`;
      }
    },
    update(ctx) {
      const { beat, el, inner, local, stageT, helpers } = ctx;
      const { clamp, lerp, spring } = helpers;
      const isBleed = Boolean(beat.bleed);
      const box = el.querySelector('[data-role="vclip-box"]');
      if (box && !isBleed) {
        const p = clamp(spring(Math.max(0, stageT), 'snappy'), 0, 1);
        box.style.opacity = String(clamp(0.35 + p * 0.65, 0, 1).toFixed(3));
        box.style.transform = `translate3d(0, ${lerp(22, 0, p).toFixed(1)}px, 0) scale(${lerp(0.97, 1.0, p).toFixed(4)})`;
      }
      const sub = el.querySelector('[data-role="vclip-sub"], [data-role="vclip-overlay"]');
      if (sub) {
        const ps = clamp(spring(Math.max(0, stageT - 0.14), 'smooth'), 0, 1);
        sub.style.opacity = String(ps.toFixed(3));
        sub.style.transform = `translate3d(0, ${lerp(20, 0, ps).toFixed(1)}px, 0)`;
      }
      const canvas = el.querySelector('[data-role="vclip-canvas"]');
      const ambCanvas = el.querySelector('[data-role="vclip-ambient"]');
      const imgs = inner.__vclipImages;
      if (canvas && Array.isArray(imgs) && imgs.length) {
        const fps = Number(beat._vclipFps || 18);
        const idx = clamp(Math.floor(Math.max(0, local) * fps), 0, imgs.length - 1);
        const im = imgs[idx];
        if (im && im.complete && im.naturalWidth > 0) {
          if (ambCanvas) {
            const actx = ambCanvas.getContext('2d');
            actx.drawImage(im, 0, 0, ambCanvas.width, ambCanvas.height);
          }
          const cctx = canvas.getContext('2d');
          const cw = canvas.width;
          const ch = canvas.height;
          const iw = im.naturalWidth;
          const ih = im.naturalHeight;
          cctx.fillStyle = '#0B0D12';
          cctx.fillRect(0, 0, cw, ch);
          const camFn = inner.__vclipCam;
          const cam = typeof camFn === 'function'
            ? camFn(Math.max(0, local))
            : { x: 0.5, y: 0.5, zoom: Math.max(1.0, Number(beat.zoomTo || 1.0)) };
          const er = el.getBoundingClientRect();
          const cr = canvas.getBoundingClientRect();
          const stageScaleX = er.width > 0 ? (el.offsetWidth || cw) / er.width : 1;
          const stageScaleY = er.height > 0 ? (el.offsetHeight || ch) / er.height : 1;
          const cLeft = (cr.left - er.left) * stageScaleX;
          const cTop = (cr.top - er.top) * stageScaleY;
          const cVisualW = cr.width > 0 ? cr.width * stageScaleX : cw;
          const cVisualH = cr.height > 0 ? cr.height * stageScaleY : ch;
          const sxVis = cVisualW / Math.max(1, cw);
          const syVis = cVisualH / Math.max(1, ch);
          if (beat.fit === 'contain' && cam.zoom <= 1.02 && !isBleed) {
            const sc = Math.min(cw / iw, ch / ih);
            const dw = iw * sc;
            const dh = ih * sc;
            const dx = (cw - dw) * 0.5;
            const dy = (ch - dh) * 0.5;
            cctx.drawImage(im, dx, dy, dw, dh);
            el.__mediaBox = {
              left: cLeft + dx * sxVis,
              top: cTop + dy * syVis,
              w: dw * sxVis,
              h: dh * syVis,
              zoom: 1.0,
              clip: { left: cLeft, top: cTop, right: cLeft + cVisualW, bottom: cTop + cVisualH },
            };
          } else {
            const baseSc = Math.max(cw / iw, ch / ih) * Math.max(1.0, cam.zoom);
            const sw = Math.min(iw, cw / baseSc);
            const sh = Math.min(ih, ch / baseSc);
            const sx = clamp(cam.x * iw - sw * 0.5, 0, Math.max(0, iw - sw));
            const sy = clamp(cam.y * ih - sh * 0.5, 0, Math.max(0, ih - sh));
            cctx.drawImage(im, sx, sy, sw, sh, 0, 0, cw, ch);
            const scaleX = (cw / Math.max(1, sw)) * sxVis;
            const scaleY = (ch / Math.max(1, sh)) * syVis;
            el.__mediaBox = {
              left: cLeft - sx * scaleX,
              top: cTop - sy * scaleY,
              w: iw * scaleX,
              h: ih * scaleY,
              zoom: Math.max(1.0, cam.zoom),
              clip: { left: cLeft, top: cTop, right: cLeft + cVisualW, bottom: cTop + cVisualH },
            };
          }
        }
      }
    },
  });
})(typeof window !== 'undefined' ? window : globalThis);
