/**
 * E 池双画幅拟物微交互插件集（6 个皮肤自适应积木）
 * 融合 2D 矢量拟物微交互质感，严格继承 7 套皮肤 3 色与抖音美好体 / 苹果同色系渐变字：
 *   1. social-proof-counter（A 池风格：热帖实证 + 滚数 + 图标微弹）
 *   2. terminal-command（C 池：zsh 逐字敲命令 + 真实回显）
 *   3. code-debug-card（C 池：代码逐行打字 + 报错行直条高亮 + 修正结论）
 *   4. notebook-shield（C/D 池：翻页手写清单 + 勾选绘制 + 可选磨砂护盾）
 *   5. phone-switches（C 池：时间快进 + 开关拨动 + 锁屏通知）
 *   6. curve-thermostat（C/D 池：温控旋钮拨动 + SVG 动态折线联动）
 *
 * 铁律：
 *   - 零顶部细条、零眉标、零弯弧 border-left（一律用 renderBarPill 内嵌直条）
 *   - 严守当前皮肤 3 色（surface / ink / solidAccent + videoGradient）
 *   - 全部微动效严格由 stageT 确定性驱动（多进程 render_fast 100% 帧一致）
 *   - 支持可选 cardElevation: "paper" 纸艺柔影，未开启时严格沿用皮肤默认卡片样式
 */
(function (global) {
  'use strict';
  const Stage = global.IPKeynoteStage;
  if (!Stage || typeof Stage.registerKind !== 'function') return;

  function resolveCardCss(ctx, extra) {
    if (ctx.helpers && typeof ctx.helpers.getCardStyle === 'function') {
      return ctx.helpers.getCardStyle(ctx.skin, ctx.beat, ctx.plan, extra);
    }
    const border = ctx.skin.cardBorder && ctx.skin.cardBorder !== 'none' ? `border:${ctx.skin.cardBorder};` : '';
    return `background:${ctx.skin.surface}; box-shadow:${ctx.skin.shadow}; ${border} ${extra || ''}`;
  }

  function applyHighlightSpans(text, phrases, skin, accent, escapeHtml) {
    let html = escapeHtml(text || '');
    const list = Array.isArray(phrases) ? phrases : (phrases ? [phrases] : []);
    list.forEach(p => {
      const ep = escapeHtml(p);
      if (ep && html.includes(ep)) {
        html = html.split(ep).join(
          `<span style="background:linear-gradient(transparent 56%, ${accent.soft} 56%); padding:0 5px; font-weight:700; color:${skin.ink};">${ep}</span>`
        );
      }
    });
    return html;
  }

  function parseClockMinutes(hhmm, fallbackMin) {
    const m = String(hhmm || '').match(/^(\d{1,2})\s*:\s*(\d{2})$/);
    if (!m) return fallbackMin;
    return (parseInt(m[1], 10) % 24) * 60 + (parseInt(m[2], 10) % 60);
  }

  function formatClockMinutes(totalMin) {
    const wrapped = ((Math.round(totalMin) % 1440) + 1440) % 1440;
    const hh = Math.floor(wrapped / 60);
    const mm = wrapped % 60;
    return `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}`;
  }

  function socialIconSvg(type, color) {
    if (type === 'star') {
      return `<svg width="30" height="30" viewBox="0 0 24 24" fill="none"><path d="M12 3.2L14.75 8.78L20.9 9.68L16.45 14.02L17.5 20.14L12 17.25L6.5 20.14L7.55 14.02L3.1 9.68L9.25 8.78L12 3.2Z" stroke="${color}" stroke-width="2.1" stroke-linejoin="round" fill="none" data-role="icon-fill"/></svg>`;
    }
    if (type === 'eye') {
      return `<svg width="30" height="30" viewBox="0 0 24 24" fill="none"><path d="M2.5 12C4.7 7.8 8.1 5.8 12 5.8C15.9 5.8 19.3 7.8 21.5 12C19.3 16.2 15.9 18.2 12 18.2C8.1 18.2 4.7 16.2 2.5 12Z" stroke="${color}" stroke-width="2.1"/><circle cx="12" cy="12" r="3.2" stroke="${color}" stroke-width="2.1" fill="none" data-role="icon-fill"/></svg>`;
    }
    if (type === 'repost') {
      return `<svg width="30" height="30" viewBox="0 0 24 24" fill="none"><path d="M17 4L20 7L17 10M4 11V9C4 7.9 4.9 7 6 7H20M7 20L4 17L7 14M20 13V15C20 16.1 19.1 17 18 17H4" stroke="${color}" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
    }
    if (type === 'comment') {
      return `<svg width="30" height="30" viewBox="0 0 24 24" fill="none"><path d="M20 11.5C20 15.64 16.42 19 12 19C10.56 19 9.21 18.64 8.04 18.02L4 19.2L5.22 15.58C4.45 14.4 4 13 4 11.5C4 7.36 7.58 4 12 4C16.42 4 20 7.36 20 11.5Z" stroke="${color}" stroke-width="2.1" stroke-linejoin="round" fill="none" data-role="icon-fill"/></svg>`;
    }
    // default heart
    return `<svg width="30" height="30" viewBox="0 0 24 24" fill="none"><path d="M12 20.4C12 20.4 4 15.2 4 9.3C4 6.5 6.1 4.5 8.7 4.5C10.3 4.5 11.4 5.3 12 6.4C12.6 5.3 13.7 4.5 15.3 4.5C17.9 4.5 20 6.5 20 9.3C20 15.2 12 20.4 12 20.4Z" stroke="${color}" stroke-width="2.1" stroke-linejoin="round" fill="none" data-role="icon-fill"/></svg>`;
  }

  function buildSmoothCurvePath(pts, x0, y0, w, h) {
    if (!pts.length) return { lineD: '', areaD: '', lastX: x0, lastY: y0 + h };
    const n = pts.length;
    const coords = pts.map((v, i) => {
      const u = n === 1 ? 0 : i / (n - 1);
      const val = Math.max(0, Math.min(100, Number(v) || 0));
      return {
        x: x0 + u * w,
        y: y0 + h - (val / 100) * h,
      };
    });
    let d = `M ${coords[0].x.toFixed(1)} ${coords[0].y.toFixed(1)}`;
    for (let i = 0; i < coords.length - 1; i++) {
      const p0 = coords[Math.max(0, i - 1)];
      const p1 = coords[i];
      const p2 = coords[i + 1];
      const p3 = coords[Math.min(coords.length - 1, i + 2)];
      const cp1x = p1.x + (p2.x - p0.x) / 6;
      const cp1y = p1.y + (p2.y - p0.y) / 6;
      const cp2x = p2.x - (p3.x - p1.x) / 6;
      const cp2y = p2.y - (p3.y - p1.y) / 6;
      d += ` C ${cp1x.toFixed(1)} ${cp1y.toFixed(1)}, ${cp2x.toFixed(1)} ${cp2y.toFixed(1)}, ${p2.x.toFixed(1)} ${p2.y.toFixed(1)}`;
    }
    const last = coords[coords.length - 1];
    const first = coords[0];
    const baseY = (y0 + h).toFixed(1);
    const areaD = `${d} L ${last.x.toFixed(1)} ${baseY} L ${first.x.toFixed(1)} ${baseY} Z`;
    return { lineD: d, areaD, lastX: last.x, lastY: last.y, coords };
  }

  // ============================================================================
  // 1. social-proof-counter（热帖实证 + 滚数 + 图标微弹）
  // ============================================================================
  Stage.registerKind('E', 'social-proof-counter', {
    build(ctx) {
      const { beat, inner, isPortrait, skin, accent, helpers } = ctx;
      const { escapeHtml, renderTitleLines, renderBarPill, getSkinTitleFont } = helpers;
      const tf = getSkinTitleFont(skin);
      const post = beat.post || {};
      const counters = Array.isArray(beat.counters) && beat.counters.length
        ? beat.counters.slice(0, 3)
        : [
            { icon: 'heart', label: '点赞', value: 1280, from: 240, suffix: '+', active: true },
            { icon: 'star', label: '收藏', value: 860, from: 150, suffix: '+', active: false },
            { icon: 'eye', label: '围观', value: 4.8, from: 1.1, decimals: 1, suffix: 'w', active: false },
          ];
      const author = post.author || '一线实测反馈';
      const monogram = Array.from(author.trim())[0] || '实';
      const padW = isPortrait ? 944 : 1580;

      const cardHtml = `
        <div data-role="sp-card" style="${resolveCardCss(ctx, `border-radius:36px; padding:${isPortrait ? '36px 38px' : '34px 40px'}; display:flex; flex-direction:column; gap:${isPortrait ? 26 : 22}px;`)}">
          <div style="display:flex; align-items:center; justify-content:space-between; gap:18px;">
            <div style="display:flex; align-items:center; gap:18px;">
              <div style="width:66px; height:66px; border-radius:999px; background:${skin.accentSoft}; border:2px solid ${accent.hex};
                          display:flex; align-items:center; justify-content:center; font-family:${tf}; font-size:30px; color:${accent.hex}; flex-shrink:0;">
                ${escapeHtml(monogram)}
              </div>
              <div>
                <div style="display:flex; align-items:center; gap:10px;">
                  <span style="font-size:28px; font-weight:700; color:${skin.ink};">${escapeHtml(author)}</span>
                  <svg width="24" height="24" viewBox="0 0 24 24" fill="none">
                    <circle cx="12" cy="12" r="10" fill="${accent.hex}"/>
                    <path d="M8 12.2L10.8 15L16.2 9.4" stroke="#FFFFFF" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"/>
                  </svg>
                </div>
                <div style="font-size:22px; color:${skin.inkMute}; margin-top:4px;">${escapeHtml(post.meta || '真实留言 · 实操复现')}</div>
              </div>
            </div>
            ${post.tag ? `<div style="padding:8px 20px; border-radius:999px; background:${skin.accentSoft}; color:${accent.hex}; font-size:22px; font-weight:700; white-space:nowrap;">${escapeHtml(post.tag)}</div>` : ''}
          </div>

          <div style="font-size:${isPortrait ? 31 : 28}px; font-weight:500; line-height:1.58; color:${skin.ink};">
            ${applyHighlightSpans(post.text || '照着拆解步骤改完第一版，今天直接省下两小时返工，数据一眼对齐。', post.highlights, skin, accent, escapeHtml).replace(/\n/g, '<br/>')}
          </div>

          ${post.quoteBox ? `
            <div style="border-radius:22px; padding:20px 24px; background:${skin.surfaceSoft}; display:flex; align-items:center; gap:16px;">
              ${renderBarPill(accent.hex, 38)}
              <div style="font-size:24px; color:${skin.inkSub}; line-height:1.45;">${escapeHtml(post.quoteBox)}</div>
            </div>` : ''}

          <div style="display:grid; grid-template-columns:repeat(${counters.length}, 1fr); gap:16px; padding-top:18px; border-top:1px solid ${skin.surfaceSoft};">
            ${counters.map((c, i) => `
              <div data-role="sp-cnt-${i}" style="border-radius:22px; padding:${isPortrait ? '18px 20px' : '16px 20px'};
                   background:${c.active ? skin.accentSoft : skin.surfaceSoft}; display:flex; align-items:center; gap:14px;">
                <div data-role="sp-ico-${i}" style="position:relative; width:34px; height:34px; display:flex; align-items:center; justify-content:center; flex-shrink:0;">
                  ${socialIconSvg(c.icon, c.active ? accent.hex : skin.inkSub)}
                </div>
                <div>
                  <div data-role="sp-num-${i}" style="font-family:${tf}; font-size:${isPortrait ? 38 : 36}px; line-height:1.05; color:${c.active ? accent.hex : skin.ink}; font-variant-numeric:tabular-nums;">
                    ${escapeHtml(c.prefix || '')}${escapeHtml(c.from != null ? c.from : 0)}${escapeHtml(c.suffix || '')}
                  </div>
                  <div style="font-size:22px; color:${skin.inkSub}; margin-top:4px;">${escapeHtml(c.label || '')}</div>
                </div>
              </div>`).join('')}
          </div>
        </div>`;

      const footerHtml = beat.footerText ? `
        <div data-role="sp-foot" style="${resolveCardCss(ctx, `border-radius:28px; padding:24px 30px; display:flex; align-items:center; justify-content:space-between; gap:20px;`)}">
          <div style="display:flex; align-items:center; gap:16px;">
            ${renderBarPill(accent.hex, 42)}
            <div style="font-size:${isPortrait ? 27 : 25}px; font-weight:700; color:${skin.ink};">${escapeHtml(beat.footerText)}</div>
          </div>
          ${beat.footerMetric ? `<div style="font-family:${tf}; font-size:${isPortrait ? 34 : 32}px; color:${accent.hex}; white-space:nowrap;">${escapeHtml(beat.footerMetric)}</div>` : ''}
        </div>` : '';

      if (isPortrait) {
        inner.innerHTML = `
          <div class="ks-pool-root" style="width:${padW}px; display:flex; flex-direction:column; gap:28px;">
            <div data-role="sp-title" style="font-family:${tf}; font-size:76px; font-weight:700; color:${skin.ink}; text-align:left;">
              ${renderTitleLines(beat.titleLines || beat.title, beat.highlight, skin, accent)}
            </div>
            ${cardHtml}
            ${footerHtml}
          </div>`;
      } else {
        inner.innerHTML = `
          <div class="ks-pool-root" style="width:${padW}px; display:grid; grid-template-columns:0.86fr 1.14fr; gap:52px; align-items:center;">
            <div style="display:flex; flex-direction:column; gap:28px;">
              <div data-role="sp-title" style="font-family:${tf}; font-size:70px; font-weight:700; color:${skin.ink}; text-align:left;">
                ${renderTitleLines(beat.titleLines || beat.title, beat.highlight, skin, accent)}
              </div>
              ${footerHtml}
            </div>
            ${cardHtml}
          </div>`;
      }
    },
    update(ctx) {
      const { beat, el, stageT, accent, helpers } = ctx;
      const { clamp, lerp, spring, tickNumber } = helpers;
      const counters = Array.isArray(beat.counters) && beat.counters.length
        ? beat.counters.slice(0, 3)
        : [
            { icon: 'heart', label: '点赞', value: 1280, from: 240, suffix: '+', active: true },
            { icon: 'star', label: '收藏', value: 860, from: 150, suffix: '+', active: false },
            { icon: 'eye', label: '围观', value: 4.8, from: 1.1, decimals: 1, suffix: 'w', active: false },
          ];
      const card = el.querySelector('[data-role="sp-card"]');
      const foot = el.querySelector('[data-role="sp-foot"]');
      if (card) {
        helpers.applyEnterMotion(card, stageT - 0.10, beat.enterAnim || 'mask-unveil', { dir: 'down', distance: 22 });
      }
      counters.forEach((c, i) => {
        const startAt = 0.24 + i * 0.14;
        const numEl = el.querySelector(`[data-role="sp-num-${i}"]`);
        const icoEl = el.querySelector(`[data-role="sp-ico-${i}"]`);
        const fillEl = icoEl ? icoEl.querySelector('[data-role="icon-fill"]') : null;
        const target = Number(c.value || 0);
        const val = tickNumber(target, Math.max(0, stageT - startAt), {
          from: c.from != null ? Number(c.from) : target * 0.2,
          duration: Number(c.duration || 0.72),
          decimals: c.decimals || 0,
        });
        if (numEl) {
          const formatted = (c.decimals || 0) > 0
            ? Number(val).toFixed(c.decimals)
            : Number(val).toLocaleString('en-US');
          numEl.textContent = `${c.prefix || ''}${formatted}${c.suffix || ''}`;
        }
        if (icoEl) {
          const pI = spring(Math.max(0, stageT - (startAt + 0.18)), 'bouncy');
          const pulse = c.active ? lerp(0.84, 1.12, clamp(pI, 0, 1.15)) : lerp(0.90, 1.0, clamp(pI, 0, 1));
          icoEl.style.transform = `scale(${pulse.toFixed(3)})`;
          if (fillEl && c.active) {
            fillEl.setAttribute('fill', stageT > startAt + 0.22 ? accent.hex : 'none');
          }
        }
      });
      if (foot) {
        const p = clamp(spring(Math.max(0, stageT - 0.56), 'snappy'), 0, 1);
        foot.style.opacity = String(p.toFixed(3));
        foot.style.transform = `translate3d(0, ${lerp(24, 0, p).toFixed(1)}px, 0)`;
      }
    },
  });

  // ============================================================================
  // 2. terminal-command（zsh 逐字敲命令 + 真实回显）
  // ============================================================================
  Stage.registerKind('E', 'terminal-command', {
    build(ctx) {
      const { beat, inner, isPortrait, skin, accent, helpers } = ctx;
      const { escapeHtml, renderTitleLines, renderBarPill, getSkinTitleFont } = helpers;
      const tf = getSkinTitleFont(skin);
      const padW = isPortrait ? 944 : 1580;
      const termBg = skin.propDarkSurface || '#161C29';
      const outputs = (Array.isArray(beat.outputs) ? beat.outputs : []).slice(0, 4).map(item =>
        typeof item === 'string' ? { text: item } : (item || {})
      );

      const termHtml = `
        <div data-role="tc-win" style="background:${termBg}; color:#F1F5F9; border-radius:32px; overflow:hidden;
             box-shadow:0 30px 70px rgba(15, 23, 42, 0.22); border:1px solid rgba(255,255,255,0.09); width:100%;">
          <div style="display:flex; align-items:center; justify-content:space-between; padding:18px 28px;
                      background:rgba(255,255,255,0.04); border-bottom:1px solid rgba(255,255,255,0.07);">
            <div style="display:flex; align-items:center; gap:10px;">
              <span style="width:13px; height:13px; border-radius:999px; background:${accent.hex};"></span>
              <span style="width:13px; height:13px; border-radius:999px; background:rgba(241,245,249,0.26);"></span>
              <span style="width:13px; height:13px; border-radius:999px; background:rgba(241,245,249,0.14);"></span>
            </div>
            <div style="font-family:'SF Mono',Menlo,monospace; font-size:22px; color:#94A3B8;">
              ${escapeHtml(beat.windowTitle || 'zsh — ~/workspace')}
            </div>
            <div style="width:58px;"></div>
          </div>

          <div style="padding:${isPortrait ? '34px 34px 32px' : '30px 36px'}; font-family:'SF Mono',Menlo,monospace; display:flex; flex-direction:column; gap:18px; min-height:${isPortrait ? 390 : 340}px;">
            <div data-role="tc-cmd-row" style="display:flex; align-items:center; flex-wrap:wrap; gap:10px; font-size:${isPortrait ? 26 : 25}px; line-height:1.45;">
              <span style="color:${accent.hex}; font-weight:700;">${escapeHtml(beat.promptSymbol || '➜')}</span>
              <span style="color:#94A3B8;">${escapeHtml(beat.cwd || '~/project')}</span>
              <span data-role="tc-typed" style="color:#FFFFFF; font-weight:600;"></span><span data-role="tc-cursor" style="display:inline-block; width:13px; height:28px; background:${accent.hex}; border-radius:3px; vertical-align:middle;"></span>
            </div>

            <div style="display:flex; flex-direction:column; gap:14px; margin-top:8px;">
              ${outputs.map((out, i) => `
                <div data-role="tc-out-${i}" style="display:flex; align-items:center; justify-content:space-between; gap:16px;
                     padding:14px 18px; border-radius:16px; background:${out.accent ? accent.soft : 'rgba(255,255,255,0.045)'};
                     opacity:0;">
                  <div style="display:flex; align-items:center; gap:14px; min-width:0;">
                    <span style="color:${out.accent ? accent.hex : '#94A3B8'}; font-weight:700; flex-shrink:0;">${out.accent ? '✓' : '·'}</span>
                    <span style="font-size:${isPortrait ? 23 : 22}px; color:${out.accent ? '#FFFFFF' : '#CBD5E1'}; line-height:1.38;">${escapeHtml(out.text || '')}</span>
                  </div>
                  ${out.badge ? `<span style="font-size:22px; font-weight:700; color:${accent.hex}; white-space:nowrap;">${escapeHtml(out.badge)}</span>` : ''}
                </div>`).join('')}
            </div>

            ${beat.statusLeft ? `
              <div data-role="tc-status" style="margin-top:auto; padding-top:16px; border-top:1px solid rgba(255,255,255,0.08);
                   display:flex; align-items:center; justify-content:space-between; font-size:23px; opacity:0;">
                <span style="color:#E2E8F0; font-weight:600;">${escapeHtml(beat.statusLeft)}</span>
                <span style="padding:6px 16px; border-radius:999px; background:${accent.hex}; color:#FFFFFF; font-weight:700;">${escapeHtml(beat.statusRight || 'DONE')}</span>
              </div>` : ''}
          </div>
        </div>`;

      const takeawayHtml = beat.takeaway ? `
        <div data-role="tc-take" style="${resolveCardCss(ctx, 'border-radius:28px; padding:24px 30px; display:flex; align-items:center; gap:18px;')}">
          ${renderBarPill(accent.hex, 42)}
          <div style="font-size:${isPortrait ? 27 : 25}px; font-weight:600; color:${skin.ink}; line-height:1.45;">${escapeHtml(beat.takeaway)}</div>
        </div>` : '';

      if (isPortrait) {
        inner.innerHTML = `
          <div class="ks-pool-root" style="width:${padW}px; display:flex; flex-direction:column; gap:26px;">
            <div data-role="tc-title" style="font-family:${tf}; font-size:76px; font-weight:700; color:${skin.ink}; text-align:left;">
              ${renderTitleLines(beat.titleLines || beat.title, beat.highlight, skin, accent)}
            </div>
            ${beat.subline ? `<div style="font-size:27px; color:${skin.inkSub}; line-height:1.45;">${escapeHtml(beat.subline)}</div>` : ''}
            ${termHtml}
            ${takeawayHtml}
          </div>`;
      } else {
        inner.innerHTML = `
          <div class="ks-pool-root" style="width:${padW}px; display:grid; grid-template-columns:0.84fr 1.16fr; gap:52px; align-items:center;">
            <div style="display:flex; flex-direction:column; gap:26px;">
              <div data-role="tc-title" style="font-family:${tf}; font-size:70px; font-weight:700; color:${skin.ink}; text-align:left;">
                ${renderTitleLines(beat.titleLines || beat.title, beat.highlight, skin, accent)}
              </div>
              ${beat.subline ? `<div style="font-size:26px; color:${skin.inkSub}; line-height:1.55;">${escapeHtml(beat.subline)}</div>` : ''}
              ${takeawayHtml}
            </div>
            ${termHtml}
          </div>`;
      }
    },
    update(ctx) {
      const { beat, el, stageT, helpers } = ctx;
      const { clamp, lerp, invLerp, spring } = helpers;
      const cmd = String(beat.command || 'python3 build_video.py render --plan plan.json');
      const typeStart = Number(beat.typeStart != null ? beat.typeStart : 0.14);
      const typeDur = Math.max(0.25, Number(beat.typeDur != null ? beat.typeDur : 0.88));
      const typedEl = el.querySelector('[data-role="tc-typed"]');
      const curEl = el.querySelector('[data-role="tc-cursor"]');
      const winEl = el.querySelector('[data-role="tc-win"]');
      const takeEl = el.querySelector('[data-role="tc-take"]');
      const stEl = el.querySelector('[data-role="tc-status"]');

      if (winEl) {
        const p = clamp(spring(stageT, 'snappy'), 0, 1);
        winEl.style.opacity = String(clamp(p * 1.4, 0, 1).toFixed(3));
        winEl.style.transform = `translate3d(0, ${lerp(32, 0, p).toFixed(1)}px, 0)`;
      }
      const uType = invLerp(typeStart, typeStart + typeDur, stageT);
      const chars = Array.from(cmd);
      const shown = Math.round(chars.length * uType);
      if (typedEl) typedEl.textContent = chars.slice(0, shown).join('');
      if (curEl) {
        const typing = uType < 1;
        const blink = Math.floor(stageT * 3.5) % 2 === 0;
        curEl.style.opacity = typing ? '1' : (blink ? '0.85' : '0.18');
      }

      const outBase = typeStart + typeDur + 0.14;
      const outputs = (Array.isArray(beat.outputs) ? beat.outputs : []).slice(0, 4);
      outputs.forEach((out, i) => {
        const row = el.querySelector(`[data-role="tc-out-${i}"]`);
        if (!row) return;
        const dt = (out && typeof out === 'object' && out._resolvedLocalAt != null && Number.isFinite(Number(out._resolvedLocalAt)))
          ? (Number(ctx.local || 0) - Number(out._resolvedLocalAt))
          : (stageT - ((out && typeof out === 'object' && out.at != null) ? Number(out.at) : (outBase + i * 0.18)));
        const p = clamp(spring(Math.max(0, dt), 'snappy'), 0, 1);
        row.style.opacity = String(p.toFixed(3));
        row.style.transform = `translate3d(${lerp(22, 0, p).toFixed(1)}px, 0, 0)`;
      });
      if (stEl) {
        const at = outBase + Math.max(1, outputs.length) * 0.18;
        const p = clamp(spring(Math.max(0, stageT - at), 'bouncy'), 0, 1);
        stEl.style.opacity = String(clamp(p * 1.4, 0, 1).toFixed(3));
      }
      if (takeEl) {
        const p = clamp(spring(Math.max(0, stageT - 0.50), 'snappy'), 0, 1);
        takeEl.style.opacity = String(p.toFixed(3));
        takeEl.style.transform = `translate3d(0, ${lerp(22, 0, p).toFixed(1)}px, 0)`;
      }
    },
  });

  // ============================================================================
  // 3. code-debug-card（代码逐行打字 + 强调报错行 + 修正面板）
  // ============================================================================
  Stage.registerKind('E', 'code-debug-card', {
    build(ctx) {
      const { beat, inner, isPortrait, skin, accent, helpers } = ctx;
      const { escapeHtml, renderTitleLines, renderBarPill, getSkinTitleFont } = helpers;
      const tf = getSkinTitleFont(skin);
      const padW = isPortrait ? 944 : 1580;
      const edBg = skin.propDarkSurface || '#161C29';
      const lines = (Array.isArray(beat.lines) && beat.lines.length ? beat.lines : [
        { code: 'const skin = resolveSkin("warm-cream");' },
        { code: 'const ratio = fillHeight / usableHeight;' },
        { code: 'if (ratio < 0.62) throw "3:4 空洞过大";', error: true, note: '拦截死白空洞' },
        { code: 'return renderVerifiedFrame(stage);' },
      ]).slice(0, 6).map(item => (typeof item === 'string' ? { code: item } : (item || {})));
      const fix = beat.fix || null;

      const editorHtml = `
        <div data-role="cd-win" style="background:${edBg}; color:#F1F5F9; border-radius:32px; overflow:hidden;
             box-shadow:0 30px 70px rgba(15, 23, 42, 0.22); border:1px solid rgba(255,255,255,0.09); width:100%;">
          <div style="display:flex; align-items:center; justify-content:space-between; padding:18px 28px;
                      background:rgba(255,255,255,0.04); border-bottom:1px solid rgba(255,255,255,0.08);">
            <div style="display:flex; align-items:center; gap:12px;">
              <svg width="24" height="24" viewBox="0 0 24 24" fill="none">
                <path d="M8 7L3 12L8 17M16 7L21 12L16 17M13.5 5L10.5 19" stroke="${accent.hex}" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/>
              </svg>
              <span style="font-family:'SF Mono',Menlo,monospace; font-size:23px; font-weight:600; color:#E2E8F0;">${escapeHtml(beat.filename || 'check_stage.js')}</span>
            </div>
            <div data-role="cd-badge" style="padding:6px 18px; border-radius:999px; background:${accent.soft}; border:1px solid ${accent.glow};
                 color:#FFFFFF; font-size:22px; font-weight:700;">
              ${escapeHtml(beat.statusBadge || '定位关键行')}
            </div>
          </div>

          <div style="padding:${isPortrait ? '26px 26px 28px' : '24px 28px'}; display:flex; flex-direction:column; gap:10px; font-family:'SF Mono',Menlo,monospace;">
            ${lines.map((ln, i) => {
              const isKey = Boolean(ln.error || ln.highlight);
              return `
                <div data-role="cd-line-${i}" data-key="${isKey ? '1' : '0'}"
                     style="position:relative; display:flex; align-items:center; justify-content:space-between; gap:14px;
                            padding:12px 16px; border-radius:14px; background:transparent;">
                  <div style="display:flex; align-items:center; gap:14px; min-width:0; flex:1;">
                    ${isKey ? `<span data-role="cd-bar-${i}" style="opacity:0; display:inline-flex;">${renderBarPill(accent.hex, 30)}</span>` : '<span style="width:6px; flex-shrink:0;"></span>'}
                    <span style="font-size:22px; color:#64748B; width:34px; text-align:right; flex-shrink:0;">0${i + 1}</span>
                    <div style="position:relative; min-width:0; flex:1;">
                      <span data-role="cd-code-${i}" data-full="${escapeHtml(ln.code || '')}" style="font-size:${isPortrait ? 23 : 22}px; color:${isKey ? '#FFFFFF' : '#CBD5E1'}; white-space:pre-wrap; word-break:break-all;"></span>
                      ${isKey ? `
                        <svg viewBox="0 0 320 12" preserveAspectRatio="none" style="display:block; width:100%; height:10px; margin-top:2px;">
                          <path data-role="cd-wave-${i}" d="M 2 6 Q 12 1, 22 6 T 42 6 T 62 6 T 82 6 T 102 6 T 122 6 T 142 6 T 162 6 T 182 6 T 202 6 T 222 6 T 242 6 T 262 6 T 282 6 T 302 6 T 318 6"
                                fill="none" stroke="${accent.hex}" stroke-width="3" stroke-linecap="round"
                                stroke-dasharray="360" stroke-dashoffset="360"/>
                        </svg>` : ''}
                    </div>
                  </div>
                  ${ln.note ? `<span data-role="cd-note-${i}" style="padding:6px 14px; border-radius:10px; background:${accent.hex}; color:#FFFFFF; font-family:'PingFang SC',sans-serif; font-size:22px; font-weight:700; white-space:nowrap; opacity:0;">${escapeHtml(ln.note)}</span>` : ''}
                </div>`;
            }).join('')}
          </div>
        </div>`;

      const fixHtml = fix ? `
        <div data-role="cd-fix" style="${resolveCardCss(ctx, 'border-radius:28px; padding:24px 30px; display:flex; align-items:center; justify-content:space-between; gap:20px;')}">
          <div style="display:flex; align-items:center; gap:18px; min-width:0;">
            ${renderBarPill(accent.hex, 48)}
            <div style="min-width:0;">
              <div style="font-size:26px; font-weight:700; color:${skin.ink};">${escapeHtml(fix.label || '一行修正')}</div>
              ${fix.desc ? `<div style="font-size:23px; color:${skin.inkSub}; margin-top:4px; line-height:1.4;">${escapeHtml(fix.desc)}</div>` : ''}
            </div>
          </div>
          ${fix.badge ? `<div style="padding:10px 20px; border-radius:14px; background:${skin.accentSoft}; color:${accent.hex}; font-family:${tf}; font-size:25px; white-space:nowrap;">${escapeHtml(fix.badge)}</div>` : ''}
        </div>` : '';

      if (isPortrait) {
        inner.innerHTML = `
          <div class="ks-pool-root" style="width:${padW}px; display:flex; flex-direction:column; gap:26px;">
            <div data-role="cd-title" style="font-family:${tf}; font-size:76px; font-weight:700; color:${skin.ink}; text-align:left;">
              ${renderTitleLines(beat.titleLines || beat.title, beat.highlight, skin, accent)}
            </div>
            ${editorHtml}
            ${fixHtml}
          </div>`;
      } else {
        inner.innerHTML = `
          <div class="ks-pool-root" style="width:${padW}px; display:grid; grid-template-columns:0.82fr 1.18fr; gap:50px; align-items:center;">
            <div style="display:flex; flex-direction:column; gap:26px;">
              <div data-role="cd-title" style="font-family:${tf}; font-size:68px; font-weight:700; color:${skin.ink}; text-align:left;">
                ${renderTitleLines(beat.titleLines || beat.title, beat.highlight, skin, accent)}
              </div>
              ${fixHtml}
            </div>
            ${editorHtml}
          </div>`;
      }
    },
    update(ctx) {
      const { el, stageT, accent, helpers } = ctx;
      const { clamp, lerp, invLerp, spring, EASE } = helpers;
      const win = el.querySelector('[data-role="cd-win"]');
      if (win) {
        const p = clamp(spring(stageT, 'snappy'), 0, 1);
        win.style.opacity = String(clamp(p * 1.4, 0, 1).toFixed(3));
        win.style.transform = `translate3d(0, ${lerp(30, 0, p).toFixed(1)}px, 0)`;
      }

      const lineEls = el.querySelectorAll('[data-role^="cd-line-"]');
      lineEls.forEach((row, i) => {
        const codeEl = row.querySelector(`[data-role="cd-code-${i}"]`);
        const full = codeEl ? (codeEl.getAttribute('data-full') || '') : '';
        const stAt = 0.14 + i * 0.18;
        const u = invLerp(stAt, stAt + 0.34, stageT);
        if (codeEl) {
          const chars = Array.from(full);
          codeEl.textContent = chars.slice(0, Math.round(chars.length * u)).join('');
        }
        const isKey = row.getAttribute('data-key') === '1';
        if (isKey) {
          const hiAt = stAt + 0.28;
          const pHi = clamp(spring(Math.max(0, stageT - hiAt), 'snappy'), 0, 1);
          row.style.background = pHi > 0.05 ? accent.soft : 'transparent';
          const bar = row.querySelector(`[data-role="cd-bar-${i}"]`);
          if (bar) bar.style.opacity = String(pHi.toFixed(3));
          const wave = row.querySelector(`[data-role="cd-wave-${i}"]`);
          if (wave) {
            const wu = EASE.cubicOut(invLerp(hiAt, hiAt + 0.42, stageT));
            wave.setAttribute('stroke-dashoffset', String((360 * (1 - wu)).toFixed(1)));
          }
          const note = row.querySelector(`[data-role="cd-note-${i}"]`);
          if (note) {
            const pN = spring(Math.max(0, stageT - (hiAt + 0.12)), 'bouncy');
            note.style.opacity = String(clamp(pN * 1.5, 0, 1).toFixed(3));
            note.style.transform = `scale(${lerp(0.80, 1.0, clamp(pN, 0, 1.12)).toFixed(3)})`;
          }
        }
      });

      const fixEl = el.querySelector('[data-role="cd-fix"]');
      if (fixEl) {
        const p = clamp(spring(Math.max(0, stageT - 0.85), 'snappy'), 0, 1);
        fixEl.style.opacity = String(p.toFixed(3));
        fixEl.style.transform = `translate3d(0, ${lerp(28, 0, p).toFixed(1)}px, 0)`;
      }
    },
  });

  // ============================================================================
  // 4. notebook-shield（翻页手写清单 + 可选磨砂护盾）
  // ============================================================================
  Stage.registerKind('E', 'notebook-shield', {
    build(ctx) {
      const { beat, inner, isPortrait, skin, accent, helpers } = ctx;
      const { escapeHtml, renderTitleLines, getSkinTitleFont } = helpers;
      const tf = getSkinTitleFont(skin);
      const padW = isPortrait ? 944 : 1580;
      const items = (Array.isArray(beat.items) && beat.items.length ? beat.items : [
        { title: '先写验收标准，再让 AI 动手', desc: '省掉三轮返工' },
        { title: '把规则存进项目文件，不靠每次重说', desc: '下次直接复用' },
        { title: '关键步骤留自动校验，不靠肉眼兜底', desc: '一次跑稳上线' },
      ]).slice(0, 4);
      const shield = beat.shield && beat.shield.enabled === false ? null : (beat.shield || {
        title: '规则护盾已开启',
        desc: '高频流程固进模板，换项目照样稳跑',
        badge: '已锁死',
      });
      const isDark = skin.mode === 'dark';
      const ruleLine = isDark ? 'rgba(255,255,255,0.06)' : 'rgba(15,23,42,0.055)';
      const ringCount = isPortrait ? 10 : 9;

      const ringsSvg = Array.from({ length: ringCount }, (_, i) => {
        const cx = 42 + i * (isPortrait ? 86 : 82);
        return `
          <rect x="${cx - 7}" y="2" width="14" height="30" rx="7" fill="${skin.surfaceSoft}" stroke="${skin.inkMute}" stroke-width="2"/>
          <circle cx="${cx}" cy="30" r="5" fill="${skin.ground}" stroke="${skin.inkMute}" stroke-width="1.8"/>`;
      }).join('');

      const shieldHtml = shield ? `
        <div data-role="ns-shield" style="margin-top:${isPortrait ? 22 : 0}px; border-radius:28px; padding:${isPortrait ? '24px 28px' : '32px 30px'};
             background:${isDark ? 'rgba(31, 39, 51, 0.82)' : 'rgba(255, 255, 255, 0.84)'};
             backdrop-filter:blur(12px); -webkit-backdrop-filter:blur(12px);
             border:1.5px solid ${accent.glow}; box-shadow:0 20px 44px ${skin.accentSoft};
             display:flex; ${isPortrait ? 'align-items:center; justify-content:space-between;' : 'flex-direction:column; align-items:flex-start; justify-content:center;'} gap:18px;">
          <div style="display:flex; align-items:center; gap:18px;">
            <div style="width:68px; height:68px; border-radius:20px; background:${skin.accentSoft}; display:flex; align-items:center; justify-content:center; flex-shrink:0;">
              <svg width="42" height="42" viewBox="0 0 42 42" fill="none">
                <path data-role="ns-shield-ring" d="M21 4L35 9.5V20.5C35 29.2 29.1 35.6 21 38.5C12.9 35.6 7 29.2 7 20.5V9.5L21 4Z"
                      stroke="${accent.hex}" stroke-width="3" fill="${skin.accentSoft}" stroke-linejoin="round"
                      stroke-dasharray="140" stroke-dashoffset="140"/>
                <path data-role="ns-shield-chk" d="M15 21.2L19.2 25.4L27.5 16.8"
                      stroke="${accent.hex}" stroke-width="3.2" stroke-linecap="round" stroke-linejoin="round"
                      stroke-dasharray="32" stroke-dashoffset="32"/>
              </svg>
            </div>
            <div>
              <div style="font-family:${tf}; font-size:28px; color:${skin.ink};">${escapeHtml(shield.title || '规则护盾已开启')}</div>
              ${shield.desc ? `<div style="font-size:22px; color:${skin.inkSub}; margin-top:4px; line-height:1.4;">${escapeHtml(shield.desc)}</div>` : ''}
            </div>
          </div>
          ${shield.badge ? `<div style="padding:8px 18px; border-radius:999px; background:${accent.hex}; color:#FFFFFF; font-size:22px; font-weight:700; white-space:nowrap;">${escapeHtml(shield.badge)}</div>` : ''}
        </div>` : '';

      const notebookHtml = `
        <div data-role="ns-book" style="${resolveCardCss(ctx, `border-radius:36px; padding:0; overflow:hidden; position:relative;`)};
             background-image:repeating-linear-gradient(180deg, transparent 0px, transparent 62px, ${ruleLine} 62px, ${ruleLine} 64px);">
          <div style="position:relative; padding:12px 24px 0; display:flex; align-items:center; justify-content:space-between;">
            <svg width="100%" height="38" viewBox="0 0 ${isPortrait ? 860 : 780} 38" preserveAspectRatio="xMidYMid meet">
              ${ringsSvg}
            </svg>
          </div>
          <div style="padding:${isPortrait ? '16px 36px 34px' : '16px 34px 32px'};">
            <div style="display:flex; align-items:center; justify-content:space-between; margin-bottom:22px;">
              <div style="font-family:${tf}; font-size:32px; color:${skin.ink};">${escapeHtml(beat.sheetTitle || '实战自检清单')}</div>
              ${beat.pageLabel ? `<div style="font-family:'SF Mono',Menlo,monospace; font-size:22px; color:${accent.hex}; font-weight:700;">${escapeHtml(beat.pageLabel)}</div>` : ''}
            </div>
            <div style="display:flex; flex-direction:column; gap:${isPortrait ? 18 : 16}px;">
              ${items.map((it, i) => `
                <div data-role="ns-item-${i}" style="display:flex; align-items:flex-start; gap:18px; padding:16px 20px; border-radius:20px; background:${skin.surfaceSoft};">
                  <div style="width:40px; height:40px; border-radius:12px; background:${skin.surface}; border:2.5px solid ${accent.hex};
                              display:flex; align-items:center; justify-content:center; flex-shrink:0; margin-top:2px;">
                    <svg width="26" height="26" viewBox="0 0 26 26" fill="none">
                      <path data-role="ns-chk-${i}" d="M6 13.5L11 18.5L20 8.5" stroke="${accent.hex}" stroke-width="3.2"
                            stroke-linecap="round" stroke-linejoin="round" stroke-dasharray="30" stroke-dashoffset="30"/>
                    </svg>
                  </div>
                  <div>
                    <div style="font-size:${isPortrait ? 28 : 26}px; font-weight:700; color:${skin.ink}; line-height:1.3;">${escapeHtml(it.title || '')}</div>
                    ${it.desc ? `<div style="font-size:22px; color:${skin.inkSub}; margin-top:4px; line-height:1.4;">${escapeHtml(it.desc)}</div>` : ''}
                  </div>
                </div>`).join('')}
            </div>
            ${isPortrait ? shieldHtml : ''}
          </div>
        </div>`;

      if (isPortrait) {
        inner.innerHTML = `
          <div class="ks-pool-root" style="width:${padW}px; display:flex; flex-direction:column; gap:26px;">
            <div data-role="ns-title" style="font-family:${tf}; font-size:74px; font-weight:700; color:${skin.ink}; text-align:left;">
              ${renderTitleLines(beat.titleLines || beat.title, beat.highlight, skin, accent)}
            </div>
            ${notebookHtml}
          </div>`;
      } else {
        inner.innerHTML = `
          <div class="ks-pool-root" style="width:${padW}px; display:flex; flex-direction:column; gap:24px;">
            <div data-role="ns-title" style="font-family:${tf}; font-size:66px; font-weight:700; color:${skin.ink}; text-align:left;">
              ${renderTitleLines(beat.titleLines || beat.title, beat.highlight, skin, accent)}
            </div>
            <div style="display:grid; grid-template-columns:${shield ? '1.35fr 0.65fr' : '1fr'}; gap:28px; align-items:stretch;">
              ${notebookHtml}
              ${shieldHtml}
            </div>
          </div>`;
      }
    },
    update(ctx) {
      const { beat, el, stageT, helpers } = ctx;
      const { clamp, lerp, invLerp, spring, EASE } = helpers;
      const book = el.querySelector('[data-role="ns-book"]');
      if (book) {
        const p = clamp(spring(stageT, 'settle'), 0, 1);
        book.style.opacity = String(clamp(p * 1.4, 0, 1).toFixed(3));
        book.style.transform = `translate3d(0, ${lerp(32, 0, p).toFixed(1)}px, 0) scale(${lerp(0.97, 1.0, p).toFixed(4)})`;
      }
      el.querySelectorAll('[data-role^="ns-item-"]').forEach((row, i) => {
        const at = 0.16 + i * 0.22;
        const p = clamp(spring(Math.max(0, stageT - at), 'snappy'), 0, 1);
        row.style.opacity = String(p.toFixed(3));
        row.style.transform = `translate3d(${lerp(24, 0, p).toFixed(1)}px, 0, 0)`;
        const chk = row.querySelector(`[data-role="ns-chk-${i}"]`);
        if (chk) {
          const u = EASE.cubicOut(invLerp(at + 0.14, at + 0.42, stageT));
          chk.setAttribute('stroke-dashoffset', String((30 * (1 - u)).toFixed(1)));
        }
      });
      const shieldEl = el.querySelector('[data-role="ns-shield"]');
      if (shieldEl) {
        const hasWordSh = beat.shield && beat.shield._resolvedLocalAt != null && Number.isFinite(Number(beat.shield._resolvedLocalAt));
        const shAxis = hasWordSh ? Number(ctx.local || 0) : stageT;
        const shAt = hasWordSh ? Number(beat.shield._resolvedLocalAt) : Number((beat.shield && beat.shield.at) || 0.96);
        const p = spring(Math.max(0, shAxis - shAt), 'bouncy');
        shieldEl.style.opacity = String(clamp(p * 1.5, 0, 1).toFixed(3));
        shieldEl.style.transform = `translate3d(0, ${lerp(28, 0, clamp(p, 0, 1.1)).toFixed(1)}px, 0) scale(${lerp(0.92, 1.0, clamp(p, 0, 1.1)).toFixed(4)})`;
        const ring = shieldEl.querySelector('[data-role="ns-shield-ring"]');
        const chk = shieldEl.querySelector('[data-role="ns-shield-chk"]');
        if (ring) {
          const u = EASE.cubicOut(invLerp(shAt + 0.06, shAt + 0.44, shAxis));
          ring.setAttribute('stroke-dashoffset', String((140 * (1 - u)).toFixed(1)));
        }
        if (chk) {
          const u = EASE.cubicOut(invLerp(shAt + 0.32, shAt + 0.60, shAxis));
          chk.setAttribute('stroke-dashoffset', String((32 * (1 - u)).toFixed(1)));
        }
      }
    },
  });

  // ============================================================================
  // 5. phone-switches（时间快进 + 拨开关 + 锁屏通知）
  // ============================================================================
  Stage.registerKind('E', 'phone-switches', {
    build(ctx) {
      const { beat, inner, isPortrait, skin, accent, helpers } = ctx;
      const { escapeHtml, renderTitleLines, renderBarPill, getSkinTitleFont } = helpers;
      const tf = getSkinTitleFont(skin);
      const padW = isPortrait ? 944 : 1580;
      const switches = (Array.isArray(beat.switches) && beat.switches.length ? beat.switches : [
        { label: '自动避坑检查', desc: '出片前先跑静态门禁', defaultOn: false, targetOn: true },
        { label: '三色皮肤锁定', desc: '全片统一单一强调色', defaultOn: false, targetOn: true },
        { label: '重复字幕隐藏', desc: '重合超 60% 自动退让', defaultOn: false, targetOn: true },
      ]).slice(0, 3);
      const notif = beat.notification || {
        app: '自动化完成',
        time: '刚刚',
        title: '全流程校验已通过',
        body: '0 越界 · 0 压字幕 · 可直接导出',
      };
      const isDark = skin.mode === 'dark';
      const bezelBg = isDark ? '#0B0F17' : skin.ink;
      const screenBg = skin.ground;

      const phoneHtml = `
        <div data-role="ps-phone" style="width:${isPortrait ? '100%' : '760px'}; border-radius:46px; background:${bezelBg}; padding:14px;
             box-shadow:0 34px 76px rgba(15, 23, 42, 0.22);">
          <div style="border-radius:34px; background:${screenBg}; padding:${isPortrait ? '24px 30px 28px' : '22px 28px 26px'};
                      display:flex; flex-direction:column; gap:${isPortrait ? 20 : 16}px; position:relative; overflow:hidden;">
            <div style="width:128px; height:24px; border-radius:999px; background:${bezelBg}; margin:0 auto;"></div>

            <div style="display:flex; align-items:baseline; justify-content:space-between; padding:4px 6px;">
              <div style="display:flex; align-items:center; gap:12px;">
                <span style="width:12px; height:12px; border-radius:999px; background:${accent.hex};"></span>
                <span style="font-size:23px; font-weight:600; color:${skin.inkSub};">${escapeHtml(beat.dateLabel || '设置自动生效')}</span>
              </div>
              <div data-role="ps-clock" style="font-family:'SF Mono',Menlo,monospace; font-size:${isPortrait ? 52 : 46}px; font-weight:800;
                   color:${skin.ink}; letter-spacing:-0.02em; font-variant-numeric:tabular-nums;">
                ${escapeHtml(beat.clockFrom || '09:00')}
              </div>
            </div>

            <div style="display:flex; flex-direction:column; gap:14px;">
              ${switches.map((sw, i) => `
                <div data-role="ps-row-${i}" style="${resolveCardCss(ctx, 'border-radius:24px; padding:18px 24px; display:flex; align-items:center; justify-content:space-between; gap:18px;')}">
                  <div>
                    <div style="font-size:${isPortrait ? 27 : 25}px; font-weight:700; color:${skin.ink};">${escapeHtml(sw.label || '')}</div>
                    ${sw.desc ? `<div style="font-size:22px; color:${skin.inkSub}; margin-top:4px;">${escapeHtml(sw.desc)}</div>` : ''}
                  </div>
                  <div data-role="ps-track-${i}" style="width:88px; height:48px; border-radius:999px; padding:5px;
                       background:${sw.defaultOn ? accent.hex : skin.surfaceSoft}; flex-shrink:0; display:flex; align-items:center;">
                    <div data-role="ps-knob-${i}" style="width:38px; height:38px; border-radius:999px; background:#FFFFFF;
                         box-shadow:0 4px 12px rgba(0,0,0,0.18);"></div>
                  </div>
                </div>`).join('')}
            </div>

            <div data-role="ps-notif" style="border-radius:26px; padding:20px 24px;
                 background:${isDark ? 'rgba(31,39,51,0.92)' : 'rgba(255,255,255,0.94)'};
                 border:1.5px solid ${accent.glow}; box-shadow:0 18px 40px ${skin.accentSoft};
                 display:flex; align-items:center; gap:18px; opacity:0;">
              <div style="width:52px; height:52px; border-radius:16px; background:${accent.hex}; color:#FFFFFF;
                          display:flex; align-items:center; justify-content:center; flex-shrink:0;">
                <svg width="28" height="28" viewBox="0 0 24 24" fill="none">
                  <path d="M5 12.5L9.8 17.3L19 7.5" stroke="#FFFFFF" stroke-width="2.8" stroke-linecap="round" stroke-linejoin="round"/>
                </svg>
              </div>
              <div style="min-width:0; flex:1;">
                <div style="display:flex; align-items:center; justify-content:space-between; gap:12px;">
                  <span style="font-size:22px; font-weight:700; color:${accent.hex};">${escapeHtml(notif.app || '系统通知')}</span>
                  <span style="font-size:22px; color:${skin.inkMute};">${escapeHtml(notif.time || '刚刚')}</span>
                </div>
                <div style="font-size:25px; font-weight:700; color:${skin.ink}; margin-top:4px;">${escapeHtml(notif.title || '')}</div>
                ${notif.body ? `<div style="font-size:22px; color:${skin.inkSub}; margin-top:2px;">${escapeHtml(notif.body)}</div>` : ''}
              </div>
            </div>
          </div>
        </div>`;

      if (isPortrait) {
        inner.innerHTML = `
          <div class="ks-pool-root" style="width:${padW}px; display:flex; flex-direction:column; gap:24px;">
            <div data-role="ps-title" style="font-family:${tf}; font-size:74px; font-weight:700; color:${skin.ink}; text-align:left;">
              ${renderTitleLines(beat.titleLines || beat.title, beat.highlight, skin, accent)}
            </div>
            ${phoneHtml}
          </div>`;
      } else {
        inner.innerHTML = `
          <div class="ks-pool-root" style="width:${padW}px; display:grid; grid-template-columns:0.84fr 1.16fr; gap:50px; align-items:center;">
            <div style="display:flex; flex-direction:column; gap:26px;">
              <div data-role="ps-title" style="font-family:${tf}; font-size:70px; font-weight:700; color:${skin.ink}; text-align:left;">
                ${renderTitleLines(beat.titleLines || beat.title, beat.highlight, skin, accent)}
              </div>
              ${beat.subline ? `<div style="font-size:27px; color:${skin.inkSub}; line-height:1.55;">${escapeHtml(beat.subline)}</div>` : ''}
              ${beat.footerText ? `<div style="${resolveCardCss(ctx, 'border-radius:26px; padding:22px 26px; display:flex; align-items:center; gap:16px;')}">${renderBarPill(accent.hex, 38)}<span style="font-size:24px; font-weight:700; color:${skin.ink};">${escapeHtml(beat.footerText)}</span></div>` : ''}
            </div>
            <div style="display:flex; justify-content:center;">${phoneHtml}</div>
          </div>`;
      }
    },
    update(ctx) {
      const { beat, el, stageT, skin, accent, helpers } = ctx;
      const { clamp, lerp, invLerp, spring, EASE } = helpers;
      const phone = el.querySelector('[data-role="ps-phone"]');
      if (phone) {
        const p = clamp(spring(stageT, 'settle'), 0, 1);
        phone.style.opacity = String(clamp(p * 1.4, 0, 1).toFixed(3));
        phone.style.transform = `translate3d(0, ${lerp(34, 0, p).toFixed(1)}px, 0)`;
      }
      const clockEl = el.querySelector('[data-role="ps-clock"]');
      if (clockEl) {
        const fromMin = parseClockMinutes(beat.clockFrom || '09:00', 540);
        const toMin = parseClockMinutes(beat.clockTo || '09:03', 543);
        const uClk = EASE.expoOut(invLerp(0.18, 1.05, stageT));
        clockEl.textContent = formatClockMinutes(lerp(fromMin, toMin, uClk));
      }
      const switches = (Array.isArray(beat.switches) && beat.switches.length ? beat.switches : [
        { defaultOn: false, targetOn: true },
        { defaultOn: false, targetOn: true },
        { defaultOn: false, targetOn: true },
      ]).slice(0, 3);
      switches.forEach((sw, i) => {
        const track = el.querySelector(`[data-role="ps-track-${i}"]`);
        const knob = el.querySelector(`[data-role="ps-knob-${i}"]`);
        if (!track || !knob) return;
        const hasWordFlip = sw && sw._resolvedLocalAt != null && Number.isFinite(Number(sw._resolvedLocalAt));
        const flipDt = hasWordFlip
          ? (Number(ctx.local || 0) - Number(sw._resolvedLocalAt))
          : (stageT - (sw.at != null ? Number(sw.at) : (0.26 + i * 0.24)));
        const sp = clamp(spring(Math.max(0, flipDt), 'snappy'), 0, 1);
        const fromPos = sw.defaultOn ? 1 : 0;
        const toPos = sw.targetOn === false ? 0 : 1;
        const pos = lerp(fromPos, toPos, sp);
        knob.style.transform = `translateX(${(pos * 40).toFixed(1)}px)`;
        track.style.background = pos > 0.45 ? accent.hex : skin.surfaceSoft;
      });
      const notifEl = el.querySelector('[data-role="ps-notif"]');
      if (notifEl) {
        const hasWordNotif = beat.notification && beat.notification._resolvedLocalAt != null && Number.isFinite(Number(beat.notification._resolvedLocalAt));
        const notifDt = hasWordNotif
          ? (Number(ctx.local || 0) - Number(beat.notification._resolvedLocalAt))
          : (stageT - Number((beat.notification && beat.notification.at) || 1.02));
        const p = spring(Math.max(0, notifDt), 'bouncy');
        notifEl.style.opacity = String(clamp(p * 1.6, 0, 1).toFixed(3));
        notifEl.style.transform = `translate3d(0, ${lerp(28, 0, clamp(p, 0, 1.12)).toFixed(1)}px, 0) scale(${lerp(0.93, 1.0, clamp(p, 0, 1.12)).toFixed(4)})`;
      }
    },
  });

  // ============================================================================
  // 6. curve-thermostat（控件拨动 + SVG 动态折线）
  // ============================================================================
  Stage.registerKind('E', 'curve-thermostat', {
    build(ctx) {
      const { beat, inner, isPortrait, skin, accent, helpers } = ctx;
      const { escapeHtml, renderTitleLines, renderBarPill, getSkinTitleFont } = helpers;
      const tf = getSkinTitleFont(skin);
      const padW = isPortrait ? 944 : 1580;
      const ctrl = beat.control || { label: '模板命中率', from: 22, to: 86, unit: '%', fromTag: '手写摸索', toTag: '稳定复用' };
      const curve = beat.curve || {
        points: [18, 26, 32, 54, 72, 88],
        peakLabel: '效率 ×4.2',
        yLabel: '产出稳定度',
        xLabels: ['第 1 周', '第 2 周', '第 3 周', '第 4 周'],
      };
      const pts = Array.isArray(curve.points) && curve.points.length >= 2 ? curve.points : [18, 26, 32, 54, 72, 88];
      const xLabels = Array.isArray(curve.xLabels) && curve.xLabels.length ? curve.xLabels : ['起步', '磨合', '固化', '复利'];
      const chartW = isPortrait ? 820 : 860;
      const chartH = isPortrait ? 210 : 300;
      const geom = buildSmoothCurvePath(pts, 28, 22, chartW - 56, chartH - 36);
      const clipId = `ct-clip-${ctx.idx || 0}`;
      const gradId = `ct-grad-${ctx.idx || 0}`;
      const isDark = skin.mode === 'dark';
      const gridStroke = isDark ? 'rgba(255,255,255,0.10)' : 'rgba(15,23,42,0.08)';

      // 240° 精确圆弧温控表几何参数（圆心 120,116 半径 92，起角 150° 扫 240° 至 390°）
      const dialRadius = 92;
      const dialArcLen = Number((dialRadius * (240 * Math.PI / 180)).toFixed(1));

      const dialCardHtml = `
        <div data-role="ct-dial-card" style="${resolveCardCss(ctx, `border-radius:34px; padding:${isPortrait ? '24px 32px' : '34px 34px'}; display:flex; ${isPortrait ? 'align-items:center; justify-content:space-between;' : 'flex-direction:column; align-items:center; justify-content:center;'} gap:22px;`)}">
          <div style="position:relative; width:${isPortrait ? 236 : 260}px; height:${isPortrait ? 196 : 216}px; display:flex; align-items:center; justify-content:center; flex-shrink:0;">
            <svg viewBox="0 0 240 206" style="width:100%; height:100%; overflow:visible;">
              <path d="M 40.3 162 A 92 92 0 1 1 199.7 162" fill="none" stroke="${skin.surfaceSoft}" stroke-width="18" stroke-linecap="round"/>
              <path data-role="ct-arc" data-len="${dialArcLen}" d="M 40.3 162 A 92 92 0 1 1 199.7 162" fill="none"
                    stroke="${accent.hex}" stroke-width="18" stroke-linecap="round"
                    stroke-dasharray="${dialArcLen}" stroke-dashoffset="${dialArcLen}"/>
              <circle data-role="ct-knob" cx="40.3" cy="162" r="14" fill="#FFFFFF" stroke="${accent.hex}" stroke-width="5"/>
            </svg>
            <div style="position:absolute; top:${isPortrait ? 66 : 74}px; text-align:center;">
              <div data-role="ct-val" style="font-family:${tf}; font-size:${isPortrait ? 58 : 64}px; line-height:1; color:${skin.ink}; font-variant-numeric:tabular-nums;">
                ${escapeHtml(ctrl.from != null ? ctrl.from : 20)}${escapeHtml(ctrl.unit || '%')}
              </div>
              <div style="font-size:22px; color:${skin.inkSub}; margin-top:6px;">${escapeHtml(ctrl.label || '控制指标')}</div>
            </div>
          </div>

          <div style="display:flex; flex-direction:column; gap:14px; ${isPortrait ? 'flex:1; align-items:flex-start;' : 'width:100%; align-items:center;'}">
            <div style="display:flex; align-items:center; gap:14px; flex-wrap:wrap;">
              <span data-role="ct-from-tag" style="padding:8px 18px; border-radius:999px; background:${skin.surfaceSoft}; color:${skin.inkSub}; font-size:22px; font-weight:600;">${escapeHtml(ctrl.fromTag || '调整前')}</span>
              <span style="font-size:24px; font-weight:700; color:${accent.hex};">→</span>
              <span data-role="ct-to-tag" style="padding:8px 18px; border-radius:999px; background:${accent.hex}; color:#FFFFFF; font-size:22px; font-weight:700;">${escapeHtml(ctrl.toTag || '调优后')}</span>
            </div>
            ${ctrl.desc ? `<div style="font-size:23px; color:${skin.inkSub}; line-height:1.45; text-align:${isPortrait ? 'left' : 'center'};">${escapeHtml(ctrl.desc)}</div>` : ''}
          </div>
        </div>`;

      const chartCardHtml = `
        <div data-role="ct-chart-card" style="${resolveCardCss(ctx, `border-radius:34px; padding:${isPortrait ? '26px 30px' : '30px 34px'}; display:flex; flex-direction:column; gap:14px;`)}">
          <div style="display:flex; align-items:center; justify-content:space-between; gap:16px;">
            <div style="display:flex; align-items:center; gap:14px;">
              ${renderBarPill(accent.hex, 30)}
              <span style="font-size:26px; font-weight:700; color:${skin.ink};">${escapeHtml(curve.yLabel || '趋势变化曲线')}</span>
            </div>
            ${curve.peakLabel ? `<div data-role="ct-peak" style="padding:8px 20px; border-radius:999px; background:${skin.accentSoft}; color:${accent.hex}; font-family:${tf}; font-size:26px; opacity:0;">${escapeHtml(curve.peakLabel)}</div>` : ''}
          </div>

          <div style="position:relative; width:100%;">
            <svg viewBox="0 0 ${chartW} ${chartH}" style="width:100%; height:auto; display:block; overflow:visible;">
              <defs>
                <linearGradient id="${gradId}" x1="0" y1="0" x2="0" y2="1">
                  <stop offset="0%" stop-color="${accent.hex}" stop-opacity="0.24"/>
                  <stop offset="100%" stop-color="${accent.hex}" stop-opacity="0.0"/>
                </linearGradient>
                <clipPath id="${clipId}">
                  <rect data-role="ct-clip" x="0" y="0" width="0" height="${chartH}"/>
                </clipPath>
              </defs>
              ${[0.2, 0.5, 0.8].map(r => `<line x1="20" y1="${(r * chartH).toFixed(1)}" x2="${chartW - 20}" y2="${(r * chartH).toFixed(1)}" stroke="${gridStroke}" stroke-width="1.5" stroke-dasharray="6 8"/>`).join('')}
              <g clip-path="url(#${clipId})">
                <path d="${geom.areaD}" fill="url(#${gradId})"/>
                <path d="${geom.lineD}" fill="none" stroke="${accent.hex}" stroke-width="7" stroke-linecap="round" stroke-linejoin="round"/>
              </g>
              <circle data-role="ct-dot-glow" cx="${geom.lastX.toFixed(1)}" cy="${geom.lastY.toFixed(1)}" r="16" fill="${skin.accentSoft}" opacity="0"/>
              <circle data-role="ct-dot" cx="${geom.lastX.toFixed(1)}" cy="${geom.lastY.toFixed(1)}" r="8" fill="${accent.hex}" stroke="#FFFFFF" stroke-width="3" opacity="0"/>
            </svg>
          </div>

          <div style="display:flex; justify-content:space-between; padding:0 16px;">
            ${xLabels.map(xl => `<span style="font-size:22px; color:${skin.inkMute}; font-weight:500;">${escapeHtml(xl)}</span>`).join('')}
          </div>
        </div>`;

      const takeawayHtml = beat.takeaway ? `
        <div data-role="ct-take" style="${resolveCardCss(ctx, 'border-radius:26px; padding:20px 28px; display:flex; align-items:center; justify-content:space-between; gap:18px;')}">
          <div style="display:flex; align-items:center; gap:14px;">
            ${renderBarPill(accent.hex, 36)}
            <span style="font-size:25px; font-weight:700; color:${skin.ink};">${escapeHtml(beat.takeaway)}</span>
          </div>
          ${beat.takeawayRight ? `<span style="font-family:${tf}; font-size:28px; color:${accent.hex}; white-space:nowrap;">${escapeHtml(beat.takeawayRight)}</span>` : ''}
        </div>` : '';

      if (isPortrait) {
        inner.innerHTML = `
          <div class="ks-pool-root" style="width:${padW}px; display:flex; flex-direction:column; gap:24px;">
            <div data-role="ct-title" style="font-family:${tf}; font-size:74px; font-weight:700; color:${skin.ink}; text-align:left;">
              ${renderTitleLines(beat.titleLines || beat.title, beat.highlight, skin, accent)}
            </div>
            ${dialCardHtml}
            ${chartCardHtml}
            ${takeawayHtml}
          </div>`;
      } else {
        inner.innerHTML = `
          <div class="ks-pool-root" style="width:${padW}px; display:flex; flex-direction:column; gap:24px;">
            <div data-role="ct-title" style="font-family:${tf}; font-size:66px; font-weight:700; color:${skin.ink}; text-align:left;">
              ${renderTitleLines(beat.titleLines || beat.title, beat.highlight, skin, accent)}
            </div>
            <div style="display:grid; grid-template-columns:0.78fr 1.22fr; gap:28px; align-items:stretch;">
              ${dialCardHtml}
              ${chartCardHtml}
            </div>
            ${takeawayHtml}
          </div>`;
      }
    },
    update(ctx) {
      const { beat, el, isPortrait, stageT, helpers } = ctx;
      const { clamp, lerp, invLerp, spring, EASE } = helpers;
      const ctrl = beat.control || { from: 22, to: 86, unit: '%', decimals: 0 };
      const dialCard = el.querySelector('[data-role="ct-dial-card"]');
      const chartCard = el.querySelector('[data-role="ct-chart-card"]');
      if (dialCard) {
        const p = clamp(spring(stageT, 'snappy'), 0, 1);
        dialCard.style.opacity = String(clamp(p * 1.4, 0, 1).toFixed(3));
        dialCard.style.transform = `translate3d(0, ${lerp(28, 0, p).toFixed(1)}px, 0)`;
      }
      if (chartCard) {
        const p = clamp(spring(Math.max(0, stageT - 0.12), 'snappy'), 0, 1);
        chartCard.style.opacity = String(clamp(p * 1.4, 0, 1).toFixed(3));
        chartCard.style.transform = `translate3d(0, ${lerp(28, 0, p).toFixed(1)}px, 0)`;
      }

      const uSweep = EASE.expoInOut(invLerp(0.22, 1.18, stageT));
      const fromV = Number(ctrl.from != null ? ctrl.from : 22);
      const toV = Number(ctrl.to != null ? ctrl.to : 86);
      const minV = Number(ctrl.min != null ? ctrl.min : 0);
      const maxV = Number(ctrl.max != null ? ctrl.max : Math.max(100, toV));
      const curV = lerp(fromV, toV, uSweep);
      const ratio = clamp((curV - minV) / Math.max(1e-6, maxV - minV), 0.04, 1);

      const valEl = el.querySelector('[data-role="ct-val"]');
      if (valEl) {
        const dec = Number(ctrl.decimals || 0);
        valEl.textContent = `${dec > 0 ? curV.toFixed(dec) : Math.round(curV)}${ctrl.unit || '%'}`;
      }
      const arc = el.querySelector('[data-role="ct-arc"]');
      const knob = el.querySelector('[data-role="ct-knob"]');
      if (arc) {
        const arcLen = Number(arc.getAttribute('data-len') || 385.4);
        arc.setAttribute('stroke-dashoffset', String((arcLen * (1 - ratio)).toFixed(1)));
      }
      if (knob) {
        // 弧起点 150°（左下），顺时针扫 240° 至 390°（右下），圆心 (120, 116) 半径 92
        const deg = 150 + ratio * 240;
        const rad = (deg * Math.PI) / 180;
        const cx = 120 + 92 * Math.cos(rad);
        const cy = 116 + 92 * Math.sin(rad);
        knob.setAttribute('cx', cx.toFixed(1));
        knob.setAttribute('cy', cy.toFixed(1));
      }

      const clipRect = el.querySelector('[data-role="ct-clip"]');
      if (clipRect) {
        const chartW = isPortrait ? 820 : 860;
        clipRect.setAttribute('width', String((chartW * uSweep).toFixed(1)));
      }
      const dot = el.querySelector('[data-role="ct-dot"]');
      const glow = el.querySelector('[data-role="ct-dot-glow"]');
      const peak = el.querySelector('[data-role="ct-peak"]');
      const pPeak = spring(Math.max(0, stageT - 1.05), 'bouncy');
      if (dot) dot.setAttribute('opacity', String(clamp(pPeak * 1.5, 0, 1).toFixed(3)));
      if (glow) glow.setAttribute('opacity', String(clamp(pPeak * 1.2, 0, 1).toFixed(3)));
      if (peak) {
        peak.style.opacity = String(clamp(pPeak * 1.5, 0, 1).toFixed(3));
        peak.style.transform = `scale(${lerp(0.76, 1.0, clamp(pPeak, 0, 1.12)).toFixed(3)})`;
      }
    },
  });
})(typeof window !== 'undefined' ? window : globalThis);
