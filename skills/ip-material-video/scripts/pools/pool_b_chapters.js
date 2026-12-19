/**
 * B 池双画幅章节与节奏重置插件集（6 个）
 * 严格遵循：Apple 发布会单句大字定音哲学，绝不堆叠大段散文小字，全部恢复苹果同色系渐变重点字。
 */
(function (global) {
  'use strict';
  const Stage = global.IPKeynoteStage;
  if (!Stage || typeof Stage.registerKind !== 'function') return;

  // 1. keynote-pause：苹果发布会单句大字定音 + 极简进度点（1.5–2.2s 呼吸重置）
  Stage.registerKind('B', 'keynote-pause', {
    exemptEmptyCheck: true,
    build(ctx) {
      const { beat, inner, isPortrait, skin, accent, helpers } = ctx;
      const { escapeHtml, renderTitleLines, getSkinTitleFont } = helpers;
      const tf = getSkinTitleFont(skin);
      const total = Math.max(1, Number(beat.totalSteps || 3));
      const curr = Math.max(1, Math.min(total, Number(beat.stepIndex || 1)));
      const dots = Array.from({ length: total }, (_, i) => {
        const on = i + 1 === curr;
        return `<span style="display:inline-block; height:14px; width:${on ? 58 : 14}px; border-radius:999px; background:${on ? accent.hex : skin.accentSoft};"></span>`;
      }).join('');

      inner.innerHTML = `
        <div class="ks-pool-root" style="width:${isPortrait ? 900 : 1440}px; display:flex; flex-direction:column; align-items:center; text-align:center;">
          <div data-role="kp-title" style="font-family:${tf}; font-size:${isPortrait ? 96 : 104}px; font-weight:700; color:${skin.ink};">
            ${renderTitleLines(beat.titleLines || beat.title, beat.highlight, skin, accent)}
          </div>
          ${beat.subline ? `<div data-role="kp-sub" style="margin-top:42px; font-size:${isPortrait ? 34 : 36}px; font-weight:400; color:${skin.inkSub}; line-height:1.5;">${escapeHtml(beat.subline)}</div>` : ''}
          <div data-role="kp-dots" style="margin-top:64px; display:flex; align-items:center; gap:14px;">${dots}</div>
        </div>`;
    },
    update(ctx) {
      const { el, stageT, helpers } = ctx;
      const { applyEnterMotion } = helpers;
      const sub = el.querySelector('[data-role="kp-sub"]');
      const dots = el.querySelector('[data-role="kp-dots"]');
      if (sub) {
        applyEnterMotion(sub, stageT - 0.22, 'spring-pop', { preset: 'snappy', distance: 22, fromScale: 0.96 });
      }
      if (dots) {
        applyEnterMotion(dots, stageT - 0.30, 'spring-pop', { preset: 'pop', distance: 16, fromScale: 0.86 });
      }
    },
  });

  // 2. chapter-num-left：超大序号左置 + 一句短标题
  Stage.registerKind('B', 'chapter-num-left', {
    exemptEmptyCheck: true,
    build(ctx) {
      const { beat, inner, isPortrait, skin, accent, helpers } = ctx;
      const { escapeHtml, renderTitleLines, renderGradientText, getSkinTitleFont } = helpers;
      const tf = getSkinTitleFont(skin);
      inner.innerHTML = `
        <div class="ks-pool-root" style="width:${isPortrait ? 900 : 1460}px; display:flex; flex-direction:${isPortrait ? 'column' : 'row'};
             align-items:${isPortrait ? 'flex-start' : 'center'}; gap:${isPortrait ? 28 : 54}px;">
          <div data-role="cn-num" style="font-family:${tf}; font-size:${isPortrait ? 180 : 210}px; font-weight:700; line-height:0.95;">
            ${renderGradientText(beat.num || '01', beat.num || '01', skin, accent)}
          </div>
          <div data-role="cn-body">
            <div style="font-family:${tf}; font-size:${isPortrait ? 80 : 84}px; font-weight:700; color:${skin.ink}; text-align:left;">
              ${renderTitleLines(beat.titleLines || beat.title, beat.highlight, skin, accent)}
            </div>
            ${beat.subline ? `<div style="margin-top:30px; font-size:32px; font-weight:400; color:${skin.inkSub}; line-height:1.5;">${escapeHtml(beat.subline)}</div>` : ''}
          </div>
        </div>`;
    },
    update(ctx) {
      const { el, stageT, helpers } = ctx;
      const { clamp, lerp, spring } = helpers;
      const num = el.querySelector('[data-role="cn-num"]');
      const body = el.querySelector('[data-role="cn-body"]');
      if (num) {
        const p = clamp(spring(stageT, 'bouncy'), 0, 1);
        num.style.opacity = String(p.toFixed(3));
        num.style.transform = `translate3d(${lerp(-36, 0, p).toFixed(1)}px, 0, 0)`;
      }
      if (body) {
        const p = clamp(spring(Math.max(0, stageT - 0.14), 'snappy'), 0, 1);
        body.style.opacity = String(p.toFixed(3));
        body.style.transform = `translate3d(${lerp(28, 0, p).toFixed(1)}px, 0, 0)`;
      }
    },
  });

  // 3. keyword-zoom：单关键词苹果渐变巨字放大定调
  Stage.registerKind('B', 'keyword-zoom', {
    exemptEmptyCheck: true,
    build(ctx) {
      const { beat, inner, isPortrait, skin, accent, helpers } = ctx;
      const { escapeHtml, renderGradientText, getSkinTitleFont } = helpers;
      const tf = getSkinTitleFont(skin);
      const word = beat.keyword || beat.title || '';
      const kzSize = isPortrait ? (String(word).trim().length <= 4 ? 186 : 164) : (String(word).trim().length <= 4 ? 184 : 162);
      inner.innerHTML = `
        <div class="ks-pool-root" style="width:${isPortrait ? 920 : 1520}px; text-align:center;">
          <div data-role="kz-word" style="font-family:${tf}; font-size:${kzSize}px; font-weight:700; line-height:1.08; letter-spacing:-0.03em;">
            ${renderGradientText(word, word, skin, accent)}
          </div>
          ${beat.subline ? `<div data-role="kz-sub" style="margin-top:38px; font-size:34px; font-weight:500; color:${skin.ink};">${escapeHtml(beat.subline)}</div>` : ''}
        </div>`;
    },
    update(ctx) {
      const { el, stageT, helpers } = ctx;
      const { clamp, lerp, spring } = helpers;
      const w = el.querySelector('[data-role="kz-word"]');
      const s = el.querySelector('[data-role="kz-sub"]');
      if (w) {
        const p = clamp(spring(stageT, 'settle'), 0, 1);
        w.style.transform = `scale(${lerp(0.78, 1.0, p).toFixed(4)})`;
        w.style.opacity = String(clamp(p * 1.4, 0, 1).toFixed(3));
      }
      if (s) {
        const p = clamp(spring(Math.max(0, stageT - 0.20), 'snappy'), 0, 1);
        s.style.opacity = String(p.toFixed(3));
      }
    },
  });

  // 4. divider-verdict：极细色条分界 + 两行翻转判断
  Stage.registerKind('B', 'divider-verdict', {
    exemptEmptyCheck: true,
    build(ctx) {
      const { beat, inner, isPortrait, skin, accent, helpers } = ctx;
      const { escapeHtml, renderGradientText, getSkinTitleFont } = helpers;
      const tf = getSkinTitleFont(skin);
      inner.innerHTML = `
        <div class="ks-pool-root" style="width:${isPortrait ? 900 : 1420}px; display:flex; flex-direction:column; align-items:flex-start; text-align:left;">
          <div data-role="dv-top" style="font-family:${tf}; font-size:${isPortrait ? 64 : 68}px; color:${skin.inkMute}; line-height:1.28;">
            ${escapeHtml(beat.topText || '')}
          </div>
          <div data-role="dv-line" style="width:120px; height:7px; border-radius:99px; background:${accent.hex}; margin:38px 0; transform-origin:left center;"></div>
          <div data-role="dv-bot" style="font-family:${tf}; font-size:${isPortrait ? 82 : 88}px; color:${skin.ink}; line-height:1.24;">
            ${renderGradientText(beat.bottomText || beat.title || '', beat.highlight || beat.bottomText, skin, accent)}
          </div>
        </div>`;
    },
    update(ctx) {
      const { el, stageT, helpers } = ctx;
      const { clamp, lerp, spring } = helpers;
      const ln = el.querySelector('[data-role="dv-line"]');
      const bot = el.querySelector('[data-role="dv-bot"]');
      if (ln) ln.style.transform = `scaleX(${clamp(spring(stageT, 'snappy'), 0, 1).toFixed(3)})`;
      if (bot) {
        const p = clamp(spring(Math.max(0, stageT - 0.24), 'bouncy'), 0, 1);
        bot.style.opacity = String(p.toFixed(3));
        bot.style.transform = `translate3d(0, ${lerp(32, 0, p).toFixed(1)}px, 0)`;
      }
    },
  });

  // 5. question-flip：反问短句 + 反转答案弹簧翻出
  Stage.registerKind('B', 'question-flip', {
    exemptEmptyCheck: true,
    build(ctx) {
      const { beat, inner, isPortrait, skin, accent, helpers } = ctx;
      const { escapeHtml, renderGradientText, getSkinTitleFont } = helpers;
      const tf = getSkinTitleFont(skin);
      inner.innerHTML = `
        <div class="ks-pool-root" style="width:${isPortrait ? 900 : 1460}px; text-align:center;">
          <div data-role="qf-q" style="font-family:${tf}; font-size:${isPortrait ? 66 : 70}px; color:${skin.inkSub}; line-height:1.3;">
            ${escapeHtml(beat.question || beat.title || '')}
          </div>
          <div data-role="qf-a" style="margin-top:46px; font-family:${tf}; font-size:${isPortrait ? 92 : 98}px; line-height:1.2;">
            ${renderGradientText(beat.answer || '', beat.answer || '', skin, accent)}
          </div>
        </div>`;
    },
    update(ctx) {
      const { el, stageT, beat, helpers } = ctx;
      const { clamp, lerp, spring } = helpers;
      const q = el.querySelector('[data-role="qf-q"]');
      const a = el.querySelector('[data-role="qf-a"]');
      const flipAt = Number(beat.flipAt != null ? beat.flipAt : 0.65);
      const pA = clamp(spring(Math.max(0, stageT - flipAt), 'bouncy'), 0, 1);
      if (q) q.style.opacity = String(lerp(1.0, 0.45, pA).toFixed(3));
      if (a) {
        a.style.opacity = String(clamp(pA * 1.4, 0, 1).toFixed(3));
        a.style.transform = `translate3d(0, ${lerp(42, 0, pA).toFixed(1)}px, 0) scale(${lerp(0.90, 1.0, pA).toFixed(3)})`;
      }
    },
  });

  // 6. contrast-beat：深板岩/纯白瞬切对比定调（1.5s 强节奏切换）
  Stage.registerKind('B', 'contrast-beat', {
    exemptEmptyCheck: true,
    build(ctx) {
      const { beat, el, inner, isPortrait, skin, accent, helpers } = ctx;
      const { escapeHtml, renderTitleLines, getSkinTitleFont } = helpers;
      const tf = getSkinTitleFont(skin);
      const invertDark = skin.mode !== 'dark';
      el.style.backgroundColor = invertDark ? (skin.propDarkSurface || '#161B22') : '#F6F8FC';
      const txtColor = invertDark ? '#F8FAFC' : '#141824';
      const subColor = invertDark ? '#94A3B8' : '#526075';
      inner.innerHTML = `
        <div class="ks-pool-root" style="width:${isPortrait ? 920 : 1460}px; text-align:center;">
          <div data-role="cb-title" style="font-family:${tf}; font-size:${isPortrait ? 104 : 106}px; font-weight:700; color:${txtColor}; letter-spacing:-0.02em;">
            ${renderTitleLines(beat.titleLines || beat.title, beat.highlight, skin, accent)}
          </div>
          ${beat.subline ? `<div data-role="cb-sub" style="margin-top:34px; font-size:34px; color:${subColor};">${escapeHtml(beat.subline)}</div>` : ''}
        </div>`;
    },
    update(ctx) {
      const { el, stageT, helpers } = ctx;
      const { applyEnterMotion } = helpers;
      const sub = el.querySelector('[data-role="cb-sub"]');
      if (sub) {
        applyEnterMotion(sub, stageT - 0.22, 'spring-pop', { preset: 'snappy', distance: 20, fromScale: 0.96 });
      }
    },
  });
  // 7. band-contrast：苹果风全幅黑白交替条带（还原 03_three_numbers_grid 强明暗撞击＋苹果多色巨字）
  Stage.registerKind('B', 'band-contrast', {
    exemptEmptyCheck: true,
    fullBleed: true,
    build(ctx) {
      const { beat, el, inner, isPortrait, skin, accent, helpers } = ctx;
      const { escapeHtml, renderGradientText, getSkinTitleFont } = helpers;
      const tf = getSkinTitleFont(skin);
      el.style.padding = '0';
      const bands = Array.isArray(beat.bands) && beat.bands.length
        ? beat.bands.slice(0, 3)
        : [
            { text: beat.topText || '旧办法硬扛', sub: beat.topSub || '', dark: false },
            { text: beat.midText || beat.title || '换一条真正顺手的路', sub: beat.midSub || '', dark: true, gradient: true },
            { text: beat.bottomText || beat.subline || '', sub: beat.bottomSub || '', dark: false },
          ].filter(x => x.text);

      inner.style.width = '100%';
      inner.innerHTML = `
        <div class="ks-pool-root" style="width:100%; display:flex; flex-direction:column; justify-content:center; margin-bottom:${isPortrait ? 190 : 80}px;">
          ${bands.map((b, i) => {
            const isDark = Boolean(b.dark);
            const bg = isDark ? '#0B0D12' : '#FFFFFF';
            const fg = isDark ? '#F8FAFC' : '#111318';
            const subCol = isDark ? '#94A3B8' : '#64748B';
            const textHtml = b.gradient
              ? renderGradientText(b.text || '', b.highlight || b.text || '', skin, accent)
              : escapeHtml(b.text || '');
            return `
              <div data-role="bc-band-${i}" style="width:100%; background:${bg}; color:${fg};
                   padding:${isPortrait ? '64px 72px' : '46px 110px'}; display:flex; flex-direction:column; gap:14px;
                   border-top:${isDark ? 'none' : '1px solid rgba(15,23,42,0.06)'};">
                <div style="font-family:${tf}; font-size:${isPortrait ? (isDark ? 82 : 66) : (isDark ? 80 : 62)}px; font-weight:700; line-height:1.15; letter-spacing:-0.02em;">
                  ${textHtml}
                </div>
                ${b.sub ? `<div style="font-size:${isPortrait ? 28 : 26}px; color:${subCol}; line-height:1.45;">${escapeHtml(b.sub)}</div>` : ''}
              </div>`;
          }).join('')}
        </div>`;
    },
    update(ctx) {
      const { beat, el, helpers } = ctx;
      const { applyEnterMotion, computeItemDt, accelStagger } = helpers;
      const bands = Array.isArray(beat.bands) ? beat.bands.slice(0, 3) : [];
      [0, 1, 2].forEach(i => {
        const band = el.querySelector(`[data-role="bc-band-${i}"]`);
        if (!band) return;
        const b = bands[i] || {};
        const stagger = typeof accelStagger === 'function' ? accelStagger(i, 0.15, 0.78) : i * 0.14;
        const dt = computeItemDt(b, stagger);
        applyEnterMotion(band, dt, b.enterAnim || beat.enterAnim || 'mask-unveil', {
          dir: i % 2 === 0 ? 'left' : 'right',
          distance: 30,
        });
      });
    },
  });
})(typeof window !== 'undefined' ? window : globalThis);
