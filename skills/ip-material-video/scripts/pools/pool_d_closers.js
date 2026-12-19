/**
 * D 池双画幅收尾定音插件集（6 个）
 * 严格遵循：干脆收束、绝不硬塞「评论区告诉我」类 AI 互动套路、饱满无大块空洞。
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

  // 1. checklist-close：三步/四步干脆清单定音 + 底部结论落点条（零下部空洞）
  Stage.registerKind('D', 'checklist-close', {
    build(ctx) {
      const { beat, inner, isPortrait, skin, accent, helpers } = ctx;
      const { escapeHtml, renderTitleLines, getSkinTitleFont } = helpers;
      const tf = getSkinTitleFont(skin);
      const items = Array.isArray(beat.items) ? beat.items.slice(0, 4) : [];
      const padW = isPortrait ? 944 : 1560;
      inner.innerHTML = `
        <div class="ks-pool-root" style="width:${padW}px; display:flex; flex-direction:column; gap:26px; position:relative;">
          ${beat.stamp ? `<div style="position:absolute; right:0; top:6px; background:${skin.ground}; color:${accent.hex}; border:3.5px solid ${accent.hex}; border-radius:16px; padding:8px 22px; font-family:${tf}; font-size:28px; transform:rotate(6deg);">${escapeHtml(beat.stamp)}</div>` : ''}
          <div style="font-family:${tf}; font-size:${isPortrait ? 76 : 68}px; font-weight:700; color:${skin.ink}; text-align:left;">
            ${renderTitleLines(beat.titleLines || beat.title, beat.highlight, skin, accent)}
          </div>
          <div style="display:grid; grid-template-columns:${isPortrait ? '1fr' : '1fr 1fr'}; gap:22px;">
            ${items.map((it, i) => `
              <div data-role="cl-it-${i}" style="${cardStyle(skin, 'border-radius:32px; padding:28px 32px; display:flex; align-items:center; gap:22px;', ctx)}">
                <div style="width:64px; height:64px; border-radius:20px; background:${skin.accentSoft}; color:${accent.hex};
                     font-family:${tf}; font-size:32px; display:flex; align-items:center; justify-content:center; flex-shrink:0;">
                  0${i + 1}
                </div>
                <div>
                  <div style="font-size:31px; font-weight:700; color:${skin.ink};">${escapeHtml(it.title || '')}</div>
                  ${it.desc ? `<div style="margin-top:6px; font-size:23px; color:${skin.inkSub}; line-height:1.5;">${escapeHtml(it.desc)}</div>` : ''}
                </div>
              </div>`).join('')}
          </div>
          ${beat.takeaway ? `<div data-role="cl-take" style="border-radius:28px; padding:24px 32px; background:${accent.hex}; color:#FFFFFF;
               font-size:28px; font-weight:600; display:flex; align-items:center; justify-content:space-between; box-shadow:0 18px 38px ${accent.glow};">
            <span>${escapeHtml(beat.takeaway)}</span>
            ${beat.takeawayTag ? `<span style="font-family:${tf}; font-size:30px;">${escapeHtml(beat.takeawayTag)}</span>` : ''}
          </div>` : ''}
        </div>`;
    },
    update(ctx) {
      const { el, stageT, helpers } = ctx;
      const { clamp, lerp, spring, accelStagger } = helpers;
      el.querySelectorAll('[data-role^="cl-it-"]').forEach((n, i) => {
        const stg = typeof accelStagger === 'function' ? accelStagger(i, 0.15, 0.78) : i * 0.14;
        const p = clamp(spring(Math.max(0, stageT - stg), 'snappy'), 0, 1);
        n.style.opacity = String(p.toFixed(3));
        n.style.transform = `translate3d(0, ${lerp(28, 0, p).toFixed(1)}px, 0)`;
      });
      const tk = el.querySelector('[data-role="cl-take"]');
      if (tk) {
        const p = clamp(spring(Math.max(0, stageT - 0.52), 'bouncy'), 0, 1);
        tk.style.opacity = String(clamp(p * 1.4, 0, 1).toFixed(3));
      }
    },
  });

  // 2. verdict-stamp：终局金句 + 核心数字 + 斜拍印章落锤
  Stage.registerKind('D', 'verdict-stamp', {
    build(ctx) {
      const { beat, inner, isPortrait, skin, accent, helpers } = ctx;
      const { escapeHtml, renderTitleLines, renderGradientText, getSkinTitleFont } = helpers;
      const tf = getSkinTitleFont(skin);
      inner.innerHTML = `
        <div class="ks-pool-root" style="width:${isPortrait ? 920 : 1480}px; display:flex; flex-direction:column; gap:34px;">
          <div style="${cardStyle(skin, `border-radius:44px; padding:${isPortrait ? '56px 50px' : '50px 58px'}; position:relative;`, ctx)}">
            ${beat.metric ? `<div style="font-family:${tf}; font-size:${isPortrait ? 112 : 108}px; line-height:1; margin-bottom:24px;">
              ${renderGradientText(beat.metric, beat.metric, skin, accent)}
            </div>` : ''}
            <div style="font-family:${tf}; font-size:${isPortrait ? 72 : 68}px; color:${skin.ink};">
              ${renderTitleLines(beat.titleLines || beat.title, beat.highlight, skin, accent)}
            </div>
            ${beat.subline ? `<div style="margin-top:30px; font-size:30px; font-weight:400; color:${skin.inkSub}; line-height:1.6;">${escapeHtml(beat.subline)}</div>` : ''}
            ${beat.stamp ? `<div data-role="vs-stamp" style="position:absolute; right:36px; top:36px; background:${accent.hex}; color:#FFFFFF;
                 font-family:${tf}; font-size:32px; padding:12px 28px; border-radius:18px; transform:rotate(6deg); box-shadow:0 16px 36px ${accent.glow};">${escapeHtml(beat.stamp)}</div>` : ''}
          </div>
        </div>`;
    },
    update(ctx) {
      const { el, stageT, helpers } = ctx;
      const { clamp, lerp, spring } = helpers;
      const st = el.querySelector('[data-role="vs-stamp"]');
      if (st) {
        const p = spring(Math.max(0, stageT - 0.35), 'bouncy');
        st.style.opacity = String(clamp((stageT - 0.32) / 0.1, 0, 1).toFixed(3));
        st.style.transform = `rotate(6deg) scale(${lerp(1.75, 1.0, clamp(p, 0, 1.15)).toFixed(3)})`;
      }
    },
  });

  // 3. outcome-gallery：成品总览双图/三图 Bento 复盘落版
  Stage.registerKind('D', 'outcome-gallery', {
    build(ctx) {
      const { beat, inner, isPortrait, skin, accent, helpers } = ctx;
      const { escapeHtml, renderTitleLines, getSkinTitleFont } = helpers;
      const tf = getSkinTitleFont(skin);
      const shots = Array.isArray(beat.shots) ? beat.shots.slice(0, 3) : [];
      inner.innerHTML = `
        <div class="ks-pool-root" style="width:${isPortrait ? 944 : 1620}px; display:flex; flex-direction:column; gap:28px;">
          <div style="font-family:${tf}; font-size:${isPortrait ? 74 : 68}px; color:${skin.ink}; text-align:left;">
            ${renderTitleLines(beat.titleLines || beat.title, beat.highlight, skin, accent)}
          </div>
          <div style="display:grid; grid-template-columns:${isPortrait ? '1fr 1fr' : `repeat(${Math.max(1, shots.length)}, 1fr)`}; gap:22px;">
            ${shots.map((sh, i) => `
              <div data-role="og-${i}" style="${cardStyle(skin, `border-radius:34px; padding:18px; ${isPortrait && i === 0 && shots.length === 3 ? 'grid-column:span 2;' : ''}`, ctx)}">
                <img src="${escapeHtml(sh.image || '')}" style="width:100%; height:${isPortrait ? (i === 0 && shots.length === 3 ? 340 : 250) : 340}px; object-fit:cover; border-radius:22px; display:block;" alt="" />
                ${sh.label ? `<div style="margin-top:14px; font-size:24px; font-weight:600; color:${skin.ink};">${escapeHtml(sh.label)}</div>` : ''}
              </div>`).join('')}
          </div>
        </div>`;
    },
    update(ctx) {
      const { el, stageT, helpers } = ctx;
      const { clamp, lerp, spring } = helpers;
      el.querySelectorAll('[data-role^="og-"]').forEach((n, i) => {
        const p = clamp(spring(Math.max(0, stageT - i * 0.14), 'snappy'), 0, 1);
        n.style.opacity = String(p.toFixed(3));
        n.style.transform = `translate3d(0, ${lerp(30, 0, p).toFixed(1)}px, 0)`;
      });
    },
  });

  // 4. gain-summary：前后收益终局大数对照收束
  Stage.registerKind('D', 'gain-summary', {
    build(ctx) {
      const { beat, inner, isPortrait, skin, accent, helpers } = ctx;
      const { escapeHtml, renderTitleLines, renderGradientText, getSkinTitleFont } = helpers;
      const tf = getSkinTitleFont(skin);
      const rows = Array.isArray(beat.gains) ? beat.gains.slice(0, 3) : [];
      inner.innerHTML = `
        <div class="ks-pool-root" style="width:${isPortrait ? 944 : 1560}px; display:flex; flex-direction:column; gap:28px;">
          <div style="font-family:${tf}; font-size:${isPortrait ? 74 : 68}px; color:${skin.ink}; text-align:left;">
            ${renderTitleLines(beat.titleLines || beat.title, beat.highlight, skin, accent)}
          </div>
          <div style="display:flex; flex-direction:column; gap:20px;">
            ${rows.map((g, i) => `
              <div data-role="gs-${i}" style="${cardStyle(skin, 'border-radius:34px; padding:32px 38px; display:flex; align-items:center; justify-content:space-between; gap:24px;', ctx)}">
                <div style="font-size:30px; font-weight:600; color:${skin.ink};">${escapeHtml(g.label || '')}</div>
                <div style="display:flex; align-items:baseline; gap:22px;">
                  <span style="font-size:32px; color:${skin.inkMute}; text-decoration:line-through;">${escapeHtml(g.before || '')}</span>
                  <span style="font-size:30px; color:${accent.hex};">→</span>
                  <span style="font-family:${tf}; font-size:58px;">${renderGradientText(g.after || '', g.after || '', skin, accent)}</span>
                </div>
              </div>`).join('')}
          </div>
        </div>`;
    },
    update(ctx) {
      const { el, stageT, helpers } = ctx;
      const { clamp, lerp, spring } = helpers;
      el.querySelectorAll('[data-role^="gs-"]').forEach((n, i) => {
        const p = clamp(spring(Math.max(0, stageT - i * 0.16), 'snappy'), 0, 1);
        n.style.opacity = String(p.toFixed(3));
        n.style.transform = `translate3d(${lerp(32, 0, p).toFixed(1)}px, 0, 0)`;
      });
    },
  });

  // 5. cheatsheet-card：一页速查备忘卡（可截屏留存）
  Stage.registerKind('D', 'cheatsheet-card', {
    build(ctx) {
      const { beat, inner, isPortrait, skin, accent, helpers } = ctx;
      const { escapeHtml, renderTitleLines, renderBarPill, getSkinTitleFont } = helpers;
      const tf = getSkinTitleFont(skin);
      const rows = Array.isArray(beat.rows) ? beat.rows.slice(0, 4) : [];
      inner.innerHTML = `
        <div class="ks-pool-root" style="width:${isPortrait ? 944 : 1560}px; display:flex; flex-direction:column; gap:26px;">
          <div style="font-family:${tf}; font-size:${isPortrait ? 74 : 66}px; color:${skin.ink}; text-align:left;">
            ${renderTitleLines(beat.titleLines || beat.title, beat.highlight, skin, accent)}
          </div>
          <div style="${cardStyle(skin, 'border-radius:40px; padding:34px 40px; display:flex; flex-direction:column; gap:24px;', ctx)}">
            ${rows.map((r, i) => `
              <div data-role="cs-${i}" style="display:flex; align-items:flex-start; gap:18px; ${i > 0 ? `border-top:1px solid ${skin.surfaceSoft}; padding-top:24px;` : ''}">
                ${renderBarPill(accent.hex, 34)}
                <div style="flex:1;">
                  <div style="font-size:30px; font-weight:700; color:${skin.ink};">${escapeHtml(r.key || '')}</div>
                  <div style="margin-top:6px; font-size:25px; color:${skin.inkSub}; line-height:1.6;">${escapeHtml(r.val || '')}</div>
                </div>
              </div>`).join('')}
          </div>
        </div>`;
    },
    update(ctx) {
      const { el, stageT, helpers } = ctx;
      const { clamp, lerp, spring } = helpers;
      el.querySelectorAll('[data-role^="cs-"]').forEach((n, i) => {
        const p = clamp(spring(Math.max(0, stageT - i * 0.14), 'snappy'), 0, 1);
        n.style.opacity = String(p.toFixed(3));
        n.style.transform = `translate3d(0, ${lerp(20, 0, p).toFixed(1)}px, 0)`;
      });
    },
  });

  // 6. minimal-signoff：极净苹果发布会收尾落版
  Stage.registerKind('D', 'minimal-signoff', {
    exemptEmptyCheck: true,
    build(ctx) {
      const { beat, inner, isPortrait, skin, accent, helpers } = ctx;
      const { escapeHtml, renderTitleLines, getSkinTitleFont } = helpers;
      const tf = getSkinTitleFont(skin);
      inner.innerHTML = `
        <div class="ks-pool-root" style="width:${isPortrait ? 900 : 1460}px; text-align:center; display:flex; flex-direction:column; align-items:center;">
          <div data-role="ms-title" style="font-family:${tf}; font-size:${isPortrait ? 90 : 96}px; color:${skin.ink};">
            ${renderTitleLines(beat.titleLines || beat.title, beat.highlight, skin, accent)}
          </div>
          <div data-role="ms-bar" style="width:86px; height:6px; border-radius:99px; background:${accent.hex}; margin:42px 0;"></div>
          ${beat.signoff ? `<div data-role="ms-sub" style="font-size:32px; font-weight:500; color:${skin.inkSub};">${escapeHtml(beat.signoff)}</div>` : ''}
        </div>`;
    },
    update(ctx) {
      const { el, stageT, helpers } = ctx;
      const { applyEnterMotion } = helpers;
      const bar = el.querySelector('[data-role="ms-bar"]');
      const sub = el.querySelector('[data-role="ms-sub"]');
      if (bar) {
        applyEnterMotion(bar, stageT - 0.14, 'stroke-grow', { origin: 'center center' });
      }
      if (sub) {
        applyEnterMotion(sub, stageT - 0.28, 'spring-pop', { preset: 'snappy', distance: 18, fromScale: 0.96 });
      }
    },
  });
})(typeof window !== 'undefined' ? window : globalThis);
