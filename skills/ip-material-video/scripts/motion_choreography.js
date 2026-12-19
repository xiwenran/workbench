/**
 * ip-material-video 通用文字动力学与纯 2D 物理元素入场编排模块（v3 音画同步双轨模型）
 * 唯一动效编排真源：
 *   - 复用 keynote_stage.js 内的 swiftSpring，绝不另起重复弹簧库
 *   - 严格纯 2D 变换（transform / opacity / clip-path / stroke-dashoffset），严禁 3D 倾斜与文字 blur
 *   - 严格区分双轨标题：
 *       1) 页眉提炼轨（默认 mask-rise）：≤0.24s 极速干脆落位，无词表时不自动微弹高亮词；
 *          仅当声明 highlightTrigger 时在真实口播帧对 .ks-t-hi 做扫色＋轻弹
 *       2) 口播同步轨（chunk-pop / type-cursor / slam-scale）：按编译期 _resolvedLineWindows
 *          直接沿 local 轴按真实语速逐行/逐块驱动，彻底告别自说自话蹦字
 *   - 词级卡点 computeItemDt：有 _resolvedLocalAt 时直接走 local 轴绕开 stageDelay；无则走 stageT
 */
(function (global) {
  'use strict';

  const VALID_TITLE_ANIMS = new Set([
    'mask-rise',
    'chunk-pop',
    'type-cursor',
    'highlight-sweep',
    'slam-scale',
    'none',
  ]);

  const VALID_ENTER_ANIMS = new Set([
    'spring-pop',
    'mask-unveil',
    'stamp-slam',
    'stroke-grow',
  ]);

  const TRAILING_PUNCT_RE = /^[，。！？：；、…—～）】》」』”’,.!?:;)\]%]+$/;
  const ASCII_TOKEN_RE = /^[A-Za-z0-9$¥€£+\-./:_@#%]+/;

  function clamp(v, lo, hi) {
    return Math.max(lo, Math.min(hi, v));
  }

  function lerp(a, b, t) {
    return a + (b - a) * t;
  }

  function invLerp(a, b, v) {
    if (Math.abs(b - a) < 1e-6) return v >= b ? 1 : 0;
    return clamp((v - a) / (b - a), 0, 1);
  }

  function cubicOut(t) {
    const u = clamp(t, 0, 1);
    return 1 - Math.pow(1 - u, 3);
  }

  function fallbackSwiftSpring(dt, duration, bounce) {
    if (dt <= 0) return 0;
    const d = Math.max(0.10, duration || 0.30);
    const b = clamp(bounce == null ? 0.14 : bounce, -0.5, 0.55);
    const w0 = (2 * Math.PI) / d;
    const zeta = Math.max(0.25, 1 - b);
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

  function resolveSpringFn(helpers) {
    if (helpers && typeof helpers.swiftSpring === 'function') return helpers.swiftSpring;
    return fallbackSwiftSpring;
  }

  /**
   * 几何位置/缩放弹簧（保留真实物理微过冲，短行程利落落位，仅用于 translate/scale/rotate）
   */
  function springPos(dt, preset, helpers) {
    if (dt <= 0) return 0;
    const fn = resolveSpringFn(helpers);
    if (preset === 'pop') return fn(dt, 0.30, 0.38);
    if (preset === 'bouncy') return fn(dt, 0.34, 0.28);
    if (preset === 'snappy') return fn(dt, 0.26, 0.14);
    if (preset === 'crisp') return fn(dt, 0.18, 0.04);
    if (preset === 'settle') return fn(dt, 0.38, 0.06);
    return fn(dt, 0.30, 0.10);
  }

  /**
   * 透明/遮罩/描边弹簧（快速收敛且严格钳制在 [0, 1]）
   */
  function springAlpha(dt, preset, helpers) {
    if (dt <= 0) return 0;
    const fn = resolveSpringFn(helpers);
    const dur = preset === 'crisp' ? 0.14 : (preset === 'settle' ? 0.24 : 0.18);
    return clamp(fn(dt, dur, 0.0), 0, 1);
  }

  function escapeHtml(str) {
    return String(str == null ? '' : str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  /**
   * 将普通中英混排字符串拆成 2~4 字语义短块：
   * - 连续英文/数字/金额（如 A100、$275、Google）作为完整原子，不拦腰劈开
   * - 中文/英文尾标点强制绑定到前一个块，杜绝孤立标点掉行首
   */
  function tokenizePlainText(text) {
    const raw = String(text || '');
    if (!raw) return [];
    const atoms = [];
    let i = 0;
    while (i < raw.length) {
      const ch = raw[i];
      if (/\s/.test(ch)) {
        let j = i + 1;
        while (j < raw.length && /\s/.test(raw[j])) j++;
        if (atoms.length) atoms[atoms.length - 1] += raw.slice(i, j);
        else atoms.push(raw.slice(i, j));
        i = j;
        continue;
      }
      const m = raw.slice(i).match(ASCII_TOKEN_RE);
      if (m) {
        atoms.push(m[0]);
        i += m[0].length;
        continue;
      }
      if (TRAILING_PUNCT_RE.test(ch) && atoms.length) {
        atoms[atoms.length - 1] += ch;
        i += 1;
        continue;
      }
      atoms.push(ch);
      i += 1;
    }

    const chunks = [];
    let buf = '';
    let bufCount = 0;
    const flush = () => {
      if (buf) {
        chunks.push(buf);
        buf = '';
        bufCount = 0;
      }
    };
    for (let k = 0; k < atoms.length; k++) {
      const a = atoms[k];
      const trimmed = a.trim();
      const isAsciiAtom = ASCII_TOKEN_RE.test(trimmed) && trimmed.length >= 2;
      if (isAsciiAtom) {
        flush();
        chunks.push(a);
      } else {
        buf += a;
        bufCount += 1;
        const endsWithPunct = TRAILING_PUNCT_RE.test(trimmed.slice(-1));
        const rem = atoms.length - 1 - k;
        if (endsWithPunct || (bufCount >= 2 && rem !== 1) || bufCount >= 3) {
          flush();
        }
      }
    }
    flush();
    return chunks;
  }

  /**
   * 按高亮词切分一行文本，高亮词锁定为不可拆分的原子段
   */
  function splitLineWithHighlights(line, highlight) {
    const raw = String(line || '');
    const keys = (Array.isArray(highlight) ? highlight : (highlight ? [String(highlight)] : []))
      .map(s => String(s || ''))
      .filter(Boolean)
      .sort((a, b) => b.length - a.length);
    if (!keys.length) return [{ text: raw, hi: false }];

    const parts = [];
    let idx = 0;
    while (idx < raw.length) {
      let matched = null;
      for (const k of keys) {
        if (raw.startsWith(k, idx)) {
          matched = k;
          break;
        }
      }
      if (matched) {
        parts.push({ text: matched, hi: true });
        idx += matched.length;
      } else {
        let nextHit = raw.length;
        for (const k of keys) {
          const pos = raw.indexOf(k, idx + 1);
          if (pos !== -1 && pos < nextHit) nextHit = pos;
        }
        parts.push({ text: raw.slice(idx, nextHit), hi: false });
        idx = nextHit;
      }
    }
    return parts;
  }

  /**
   * 渲染支持字效编排的标题 HTML（兼容原有 .ks-title-line 与 .ks-grad-text）
   */
  function renderChoreographedTitle(titleOrLines, highlight, skinObj, accentObj, renderGradientTextFn) {
    const lines = Array.isArray(titleOrLines)
      ? titleOrLines.filter(Boolean)
      : String(titleOrLines || '').split('\n').filter(Boolean);
    if (!lines.length) return '';

    const accentSoft = (accentObj && accentObj.soft) || (skinObj && skinObj.accentSoft) || 'rgba(22,93,255,0.16)';
    let segIdx = 0;

    const lineHtml = lines.map((line, li) => {
      const parts = splitLineWithHighlights(line, highlight);
      const segsHtml = parts.map(part => {
        if (part.hi) {
          const innerHtml = typeof renderGradientTextFn === 'function'
            ? renderGradientTextFn(part.text, part.text, skinObj, accentObj)
            : escapeHtml(part.text);
          const idx = segIdx++;
          return `<span class="ks-t-seg ks-t-hi" data-ks-seg="${idx}" data-ks-line="${li}" data-ks-hi="1" data-ks-text="${escapeHtml(part.text)}" style="--ks-sweep-bg:${accentSoft};">${innerHtml}</span>`;
        }
        const chunks = tokenizePlainText(part.text);
        return chunks.map(ch => {
          const idx = segIdx++;
          return `<span class="ks-t-seg" data-ks-seg="${idx}" data-ks-line="${li}" data-ks-text="${escapeHtml(ch)}">${escapeHtml(ch)}</span>`;
        }).join('');
      }).join('');

      return `<div class="ks-title-line" data-ks-title-line="${li}"><span class="ks-t-line-clip"><span class="ks-t-line-inner" data-ks-line-inner="${li}">${segsHtml}</span></span></div>`;
    }).join('');

    return `<div class="ks-t-root" data-ks-title-root="1">${lineHtml}</div>`;
  }

  /**
   * 计算无词表回退模式下的标题时间预算（仅无旁白豁免拍使用），确保 52% 前 100% 落稳
   */
  function computeTitleBudget(beatDur, stageDelay) {
    const active = Math.max(0.45, (Number(beatDur) || 3.0) - (Number(stageDelay) || 0));
    const maxFinish = Math.min(0.85, active * 0.42);
    const staggerSpan = Math.min(0.42, maxFinish * 0.54);
    return { maxFinish, staggerSpan };
  }

  function resetTitleRoot(root) {
    root.querySelectorAll('.ks-t-line-clip').forEach(cl => {
      cl.style.overflow = 'visible';
    });
    const inners = root.querySelectorAll('[data-ks-line-inner]');
    inners.forEach(el => {
      el.style.opacity = '1';
      el.style.transform = 'none';
      el.style.clipPath = 'none';
    });
    const segs = root.querySelectorAll('[data-ks-seg]');
    segs.forEach(seg => {
      seg.style.display = 'inline-block';
      seg.style.opacity = '1';
      seg.style.transform = 'none';
      seg.style.clipPath = 'none';
      seg.style.backgroundImage = 'none';
    });
    const cur = root.querySelector('.ks-t-cursor');
    if (cur) cur.style.display = 'none';
  }

  function ensureCursor(root, accentHex) {
    let cur = root.querySelector('.ks-t-cursor');
    if (!cur) {
      cur = document.createElement('span');
      cur.className = 'ks-t-cursor';
      cur.style.background = accentHex || '#165DFF';
      root.appendChild(cur);
    }
    return cur;
  }

  function normSegText(str) {
    return String(str || '').replace(/[\s，。！？：；、,.!?:;"'“”‘’（）()\[\]【】《》—…\-]+/g, '').toLowerCase();
  }

  /**
   * 基于编译期 charMap（逐字真实声学秒数）为每个显示词块分配精准发声秒数，彻底告别整行平摊错拍
   */
  function resolveRowSegStarts(rowSegs, win) {
    const n = rowSegs.length;
    if (!n) return [];
    const wStart = Number(win.startLocal || 0);
    const wEnd = Math.max(wStart + 0.16, Number(win.endLocal || wStart + 0.5));
    const cmap = Array.isArray(win.charMap) ? win.charMap : null;

    if (!cmap || !cmap.length) {
      if (n === 1) return [wStart];
      const step = (wEnd - wStart) / n;
      return rowSegs.map((_, i) => Number((wStart + i * step).toFixed(4)));
    }

    const joined = cmap.map(p => String(p[0] || '')).join('');
    const matched = new Array(n).fill(null);
    let cursor = 0;

    for (let i = 0; i < n; i++) {
      const segTxt = normSegText(rowSegs[i].textContent || rowSegs[i].dataset.ksText || '');
      if (!segTxt) continue;
      let hit = -1;
      // 优先匹配整块，再退而匹配前 2 字、再匹配首字（单调推进 cursor，防重字倒退）
      const probes = [segTxt, segTxt.slice(0, 2), segTxt.slice(0, 1)].filter(Boolean);
      for (const probe of probes) {
        const idx = joined.indexOf(probe, cursor);
        if (idx !== -1) {
          hit = idx;
          break;
        }
      }
      if (hit !== -1) {
        matched[i] = Number(cmap[hit][1]);
        cursor = Math.min(cmap.length, hit + Math.max(1, Math.min(segTxt.length, 2)));
      }
    }

    // 对未直接命中的少量缩写/数字块，用前后已知锚点做保序线性插值
    if (matched[0] == null) matched[0] = wStart;
    for (let i = 1; i < n; i++) {
      if (matched[i] != null) continue;
      let nextIdx = i + 1;
      while (nextIdx < n && matched[nextIdx] == null) nextIdx++;
      const prevT = matched[i - 1];
      const nextT = nextIdx < n ? matched[nextIdx] : wEnd;
      const frac = 1 / (nextIdx - (i - 1));
      matched[i] = Number((prevT + (nextT - prevT) * frac).toFixed(4));
    }
    // 保证单调不递减
    for (let i = 1; i < n; i++) {
      if (matched[i] < matched[i - 1]) matched[i] = matched[i - 1];
    }
    return matched;
  }

  function applyHighlightCue(segs, cueDt, helpers) {
    const sweepU = cubicOut(invLerp(0, 0.28, cueDt));
    const hiPop = springPos(cueDt, 'pop', helpers);
    segs.forEach(seg => {
      seg.style.display = 'inline-block';
      seg.style.opacity = '1';
      seg.style.clipPath = 'none';
      const hasSolidTape = Boolean(seg.querySelector && seg.querySelector('.ks-solid-tape'));
      if (seg.dataset.ksHi === '1' && cueDt >= 0) {
        if (hasSolidTape) {
          seg.style.backgroundImage = 'none';
        } else {
          const pct = (sweepU * 100).toFixed(1);
          seg.style.backgroundImage = sweepU > 0.01
            ? `linear-gradient(90deg, var(--ks-sweep-bg) 0%, var(--ks-sweep-bg) ${pct}%, transparent ${pct}%)`
            : 'none';
          seg.style.backgroundRepeat = 'no-repeat';
          seg.style.backgroundSize = '100% 34%';
          seg.style.backgroundPosition = '0 88%';
        }
        const pulse = sweepU >= 0.99
          ? 1.0
          : 1.0 + Math.sin(clamp(sweepU, 0, 1) * Math.PI) * 0.045 + Math.max(0, hiPop - 1) * 0.35;
        seg.style.transform = Math.abs(pulse - 1) > 0.002 ? `scale(${pulse.toFixed(4)})` : 'none';
      } else {
        seg.style.backgroundImage = 'none';
        seg.style.transform = 'none';
      }
    });
  }

  /**
   * 在 updateBeatInternals 统一驱动该拍内所有 data-ks-title-root 的字效
   *   - 轨道 1（mask-rise / highlight-sweep）：≤0.24s 极速干脆落位，无 highlightTrigger 时高亮词静止不乱弹
   *   - 轨道 2（chunk-pop / type-cursor / slam-scale）：优先按 beat._resolvedLineWindows 走 local 轴贴合真实语速
   */
  function updateBeatTitle(beatEl, ctx) {
    if (!beatEl) return;
    const roots = beatEl.querySelectorAll('[data-ks-title-root="1"]');
    if (!roots.length) return;

    const beat = ctx.beat || {};
    const modeRaw = beat.titleAnim || 'mask-rise';
    const mode = VALID_TITLE_ANIMS.has(modeRaw) ? modeRaw : 'mask-rise';
    const local = Math.max(0, Number(ctx.local != null ? ctx.local : (ctx.stageT || 0)));
    const stageT = Math.max(0, Number(ctx.stageT || 0));
    const { staggerSpan, maxFinish } = computeTitleBudget(ctx.beatDur, ctx.stageDelay);
    const helpers = ctx.helpers || {};
    const accentHex = (ctx.accent && ctx.accent.hex) || '#165DFF';
    const lineWins = Array.isArray(beat._resolvedLineWindows) ? beat._resolvedLineWindows : null;
    const hiTrigger = beat.highlightTrigger && beat.highlightTrigger._resolvedLocalAt != null
      ? Number(beat.highlightTrigger._resolvedLocalAt)
      : null;

    roots.forEach(root => {
      if (mode === 'none') {
        resetTitleRoot(root);
        return;
      }

      const inners = Array.from(root.querySelectorAll('[data-ks-line-inner]'));
      const segs = Array.from(root.querySelectorAll('[data-ks-seg]'));
      const curEl = root.querySelector('.ks-t-cursor');
      if (curEl) curEl.style.display = 'none';

      // 轨道 1：页眉提炼轨（mask-rise 默认极速落稳 ≤0.24s，绝不无词表自动微弹）
      if (mode === 'mask-rise' || mode === 'highlight-sweep') {
        const lineGap = inners.length > 1 ? 0.05 : 0;
        inners.forEach((inner, li) => {
          const dt = stageT - li * lineGap;
          const p = springPos(dt, 'crisp', helpers);
          const op = springAlpha(dt, 'crisp', helpers);
          const tyPct = lerp(104, 0, p);
          const settled = Math.abs(tyPct) < 0.05;
          inner.style.opacity = String(op.toFixed(3));
          inner.style.transform = settled ? 'none' : `translate3d(0, ${tyPct.toFixed(2)}%, 0)`;
          inner.style.clipPath = 'none';
          const clipEl = inner.parentElement;
          if (clipEl && clipEl.classList && clipEl.classList.contains('ks-t-line-clip')) {
            clipEl.style.overflow = settled ? 'visible' : 'hidden';
          }
        });

        if (hiTrigger != null) {
          applyHighlightCue(segs, local - hiTrigger, helpers);
        } else if (mode === 'highlight-sweep') {
          applyHighlightCue(segs, stageT - 0.22, helpers);
        } else {
          // 默认 mask-rise 无 highlightTrigger：彻底静止，杜绝提前自嗨微弹
          segs.forEach(seg => {
            seg.style.display = 'inline-block';
            seg.style.opacity = '1';
            seg.style.clipPath = 'none';
            seg.style.backgroundImage = 'none';
            seg.style.transform = 'none';
          });
        }
        return;
      }

      root.querySelectorAll('.ks-t-line-clip').forEach(cl => {
        cl.style.overflow = 'visible';
      });

      // 轨道 2：chunk-pop（有 _resolvedLineWindows 时严格按 local 轴行级语音窗口触发）
      if (mode === 'chunk-pop') {
        inners.forEach(inner => {
          inner.style.opacity = '1';
          inner.style.transform = 'none';
          inner.style.clipPath = 'none';
        });
        if (lineWins && lineWins.length === inners.length) {
          inners.forEach((inner, li) => {
            const win = lineWins[li];
            const rowSegs = Array.from(inner.querySelectorAll('[data-ks-seg]'));
            const segStarts = resolveRowSegStarts(rowSegs, win);
            rowSegs.forEach((seg, si) => {
              const isHi = seg.dataset.ksHi === '1';
              const dt = local - segStarts[si];
              const p = springPos(dt, isHi ? 'pop' : 'bouncy', helpers);
              const op = springAlpha(dt, 'snappy', helpers);
              const ty = lerp(isHi ? 30 : 22, 0, p);
              const sc = lerp(isHi ? 0.82 : 0.90, 1.0, p);
              seg.style.display = 'inline-block';
              seg.style.opacity = String(op.toFixed(3));
              seg.style.clipPath = 'none';
              seg.style.backgroundImage = 'none';
              seg.style.transform = (Math.abs(ty) < 0.08 && Math.abs(sc - 1) < 0.002)
                ? 'none'
                : `translate3d(0, ${ty.toFixed(2)}px, 0) scale(${sc.toFixed(4)})`;
            });
          });
        } else {
          const gap = segs.length > 1 ? Math.min(0.06, staggerSpan / Math.max(1, segs.length - 1)) : 0;
          let accDelay = 0;
          segs.forEach((seg, si) => {
            if (si > 0) accDelay += gap * Math.pow(0.86, si - 1);
            const isHi = seg.dataset.ksHi === '1';
            const dt = stageT - accDelay;
            const p = springPos(dt, isHi ? 'pop' : 'bouncy', helpers);
            const op = springAlpha(dt, 'snappy', helpers);
            const ty = lerp(isHi ? 30 : 22, 0, p);
            const sc = lerp(isHi ? 0.82 : 0.90, 1.0, p);
            seg.style.display = 'inline-block';
            seg.style.opacity = String(op.toFixed(3));
            seg.style.clipPath = 'none';
            seg.style.backgroundImage = 'none';
            seg.style.transform = (Math.abs(ty) < 0.08 && Math.abs(sc - 1) < 0.002)
              ? 'none'
              : `translate3d(0, ${ty.toFixed(2)}px, 0) scale(${sc.toFixed(4)})`;
          });
        }
        return;
      }

      // 轨道 2：type-cursor（有 _resolvedLineWindows 时打字速度严格贴合每行真实口播起止）
      if (mode === 'type-cursor') {
        inners.forEach(inner => {
          inner.style.opacity = '1';
          inner.style.transform = 'none';
          inner.style.clipPath = 'none';
        });
        let lastVisible = null;
        let finishAt = 0;

        if (lineWins && lineWins.length === inners.length) {
          inners.forEach((inner, li) => {
            const win = lineWins[li];
            const rowSegs = Array.from(inner.querySelectorAll('[data-ks-seg]'));
            const segStarts = resolveRowSegStarts(rowSegs, win);
            const wEnd = Math.max(Number(win.startLocal || 0) + 0.18, Number(win.endLocal || 0));
            if (wEnd > finishAt) finishAt = wEnd;
            rowSegs.forEach((seg, si) => {
              const isHi = seg.dataset.ksHi === '1';
              const segStart = segStarts[si];
              if (local >= segStart) {
                seg.style.display = 'inline-block';
                seg.style.opacity = '1';
                seg.style.clipPath = 'none';
                const p = isHi ? springPos(local - segStart, 'pop', helpers) : springPos(local - segStart, 'snappy', helpers);
                const fromSc = isHi ? 0.86 : 0.94;
                seg.style.transform = Math.abs(p - 1) > 0.002
                  ? `scale(${lerp(fromSc, 1.0, p).toFixed(4)})`
                  : 'none';
                lastVisible = seg;
              } else {
                seg.style.display = 'none';
                seg.style.opacity = '0';
                seg.style.transform = 'none';
                seg.style.clipPath = 'none';
              }
            });
          });
          const cursor = ensureCursor(root, accentHex);
          if (lastVisible && local <= finishAt + 0.22) {
            const blinkOn = Math.floor(local * 5) % 2 === 0;
            cursor.style.display = 'inline-block';
            cursor.style.opacity = blinkOn ? '1' : '0.18';
            lastVisible.after(cursor);
          } else {
            cursor.style.display = 'none';
          }
        } else {
          const typeDur = Math.min(0.56, maxFinish * 0.78);
          const u = invLerp(0, typeDur, stageT);
          const count = segs.length;
          const shown = stageT > 0.005 ? Math.max(1, Math.min(count, Math.ceil(u * count))) : 0;
          segs.forEach((seg, si) => {
            const isHi = seg.dataset.ksHi === '1';
            if (si < shown) {
              seg.style.display = 'inline-block';
              seg.style.opacity = '1';
              seg.style.clipPath = 'none';
              const localDt = stageT - (si / Math.max(1, count)) * typeDur;
              const p = isHi ? springPos(localDt, 'pop', helpers) : springPos(localDt, 'snappy', helpers);
              const fromSc = isHi ? 0.86 : 0.94;
              seg.style.transform = Math.abs(p - 1) > 0.002
                ? `scale(${lerp(fromSc, 1.0, p).toFixed(4)})`
                : 'none';
              lastVisible = seg;
            } else {
              seg.style.display = 'none';
              seg.style.opacity = '0';
              seg.style.transform = 'none';
              seg.style.clipPath = 'none';
            }
          });
          const cursor = ensureCursor(root, accentHex);
          if (lastVisible && stageT <= typeDur + 0.24) {
            const blinkOn = Math.floor(stageT * 5) % 2 === 0;
            cursor.style.display = 'inline-block';
            cursor.style.opacity = blinkOn ? '1' : '0.18';
            lastVisible.after(cursor);
          } else {
            cursor.style.display = 'none';
          }
        }
        return;
      }

      // 轨道 2：slam-scale（有 _resolvedLineWindows 时每行在真实语音起点砸落）
      if (mode === 'slam-scale') {
        const lineGap = inners.length > 1 ? Math.min(0.11, staggerSpan / Math.max(1, inners.length - 1)) : 0;
        const shakeFn = helpers.impactShake || (() => ({ dx: 0, dy: 0 }));
        inners.forEach((inner, li) => {
          const dt = (lineWins && lineWins.length === inners.length)
            ? (local - Number(lineWins[li].startLocal))
            : (stageT - li * lineGap);
          const p = springPos(dt, 'snappy', helpers);
          const op = springAlpha(dt, 'snappy', helpers);
          const sc = lerp(1.15, 1.0, p);
          const sh = dt > 0.06 ? shakeFn(dt - 0.06, 3.0, 16, 15) : { dx: 0, dy: 0 };
          inner.style.opacity = String(op.toFixed(3));
          inner.style.clipPath = 'none';
          inner.style.transform = (Math.abs(sc - 1) < 0.002 && Math.abs(sh.dy) < 0.08)
            ? 'none'
            : `translate3d(${sh.dx.toFixed(2)}px, ${sh.dy.toFixed(2)}px, 0) scale(${sc.toFixed(4)})`;
        });
        segs.forEach(seg => {
          seg.style.display = 'inline-block';
          seg.style.opacity = '1';
          seg.style.transform = 'none';
          seg.style.clipPath = 'none';
          seg.style.backgroundImage = 'none';
        });
      }
    });
  }

  /**
   * 4 套纯 2D 合规物理元素入场原语（严禁 perspective / rotateX / rotateY）：
   *   - spring-pop  : 短行程弹性落位（snappy 0.26s / pop 0.30s）
   *   - mask-unveil : 纯 2D clip-path 窗帘揭露（唯一默认时长 0.26s，默认 dir='down' 自顶向下）
   *   - stamp-slam  : 2D 盖章砸落（scale 1.50→1 + rotate -4.5deg→0 + 轻震）
   *   - stroke-grow : SVG stroke-dashoffset 生长或横条 scaleX 生长（默认 0.28s）
   */
  function applyEnterMotion(el, dt, kind, opts) {
    if (!el) return;
    const cfg = opts || {};
    const helpers = cfg.helpers || {};
    const mode = VALID_ENTER_ANIMS.has(kind) ? kind : 'spring-pop';

    if (mode === 'stroke-grow') {
      const dur = Math.max(0.12, Number(cfg.duration || 0.28));
      const u = cubicOut(invLerp(0, dur, dt));
      if (cfg.dashLen != null) {
        el.setAttribute('stroke-dashoffset', String((Number(cfg.dashLen) * (1 - u)).toFixed(1)));
      } else {
        el.style.transformOrigin = cfg.origin || 'left center';
        el.style.transform = `scaleX(${u.toFixed(4)})`;
        el.style.opacity = u > 0.01 ? '1' : '0';
      }
      return;
    }

    if (mode === 'mask-unveil') {
      const dur = Math.max(0.14, Number(cfg.duration || 0.26));
      const u = cubicOut(invLerp(0, dur, dt));
      const dir = cfg.dir || 'down';
      const cut = (1 - u) * 100;
      let clip = 'none';
      if (u < 0.998) {
        if (dir === 'right') clip = `inset(0 0 0 ${cut.toFixed(1)}%)`;
        else if (dir === 'up') clip = `inset(${cut.toFixed(1)}% 0 0 0)`;
        else if (dir === 'down') clip = `inset(0 0 ${cut.toFixed(1)}% 0)`;
        else clip = `inset(0 ${cut.toFixed(1)}% 0 0)`;
      }
      const shift = lerp(Number(cfg.distance != null ? cfg.distance : 16), 0, u);
      const tx = dir === 'left' ? -shift : (dir === 'right' ? shift : 0);
      const ty = dir === 'up' ? shift : (dir === 'down' ? -shift : 0);
      el.style.opacity = String(clamp(u * 2.4, 0, 1).toFixed(3));
      el.style.clipPath = clip;
      el.style.transform = (Math.abs(tx) < 0.1 && Math.abs(ty) < 0.1)
        ? 'none'
        : `translate3d(${tx.toFixed(1)}px, ${ty.toFixed(1)}px, 0)`;
      return;
    }

    if (mode === 'stamp-slam') {
      const p = springPos(dt, cfg.preset || 'pop', helpers);
      const op = springAlpha(dt, 'snappy', helpers);
      const sc = lerp(Number(cfg.fromScale || 1.50), 1.0, p);
      const rot = lerp(Number(cfg.fromRot != null ? cfg.fromRot : -4.5), 0, p);
      const shakeFn = helpers.impactShake || (() => ({ dx: 0, dy: 0 }));
      const sh = dt > 0.06 ? shakeFn(dt - 0.06, 3.4, 16, 14) : { dx: 0, dy: 0 };
      el.style.opacity = String(op.toFixed(3));
      el.style.clipPath = 'none';
      el.style.transform = `translate3d(${sh.dx.toFixed(1)}px, ${sh.dy.toFixed(1)}px, 0) scale(${sc.toFixed(4)}) rotate(${rot.toFixed(2)}deg)`;
      return;
    }

    // spring-pop (default)
    const preset = cfg.preset || 'bouncy';
    const p = springPos(dt, preset, helpers);
    const op = springAlpha(dt, 'snappy', helpers);
    const dist = Number(cfg.distance != null ? cfg.distance : 40);
    const dir = cfg.dir || 'up';
    const tx = dir === 'left' ? lerp(dist, 0, p) : (dir === 'right' ? lerp(-dist, 0, p) : 0);
    const ty = dir === 'up' ? lerp(dist, 0, p) : (dir === 'down' ? lerp(-dist, 0, p) : 0);
    const fromSc = Number(cfg.fromScale != null ? cfg.fromScale : 0.90);
    const sc = lerp(fromSc, 1.0, p);
    el.style.opacity = String(op.toFixed(3));
    el.style.clipPath = 'none';
    el.style.transform = `translate3d(${tx.toFixed(1)}px, ${ty.toFixed(1)}px, 0) scale(${sc.toFixed(4)})`;
  }

  /**
   * 统一计算元素已流逝时间 dt（三分支）：
   *   1. 有编译期 _resolvedLocalAt（词级卡点）：直接用 local - _resolvedLocalAt，彻底绕开 stageDelay 拖延
   *   2. 有手写显式 at：走 stageT - at，保留切页 65% 防抢跑保护
   *   3. 二者皆无（默认错峰）：沿用 stageT - defaultStageAt
   */
  function computeItemDt(item, local, stageT, defaultStageAt) {
    if (item && typeof item === 'object') {
      if (item._resolvedLocalAt != null && Number.isFinite(Number(item._resolvedLocalAt))) {
        return Number((Number(local || 0) - Number(item._resolvedLocalAt)).toFixed(4));
      }
      if (item.at != null && Number.isFinite(Number(item.at))) {
        return Number((Number(stageT || 0) - Number(item.at)).toFixed(4));
      }
    }
    return Number((Number(stageT || 0) - Number(defaultStageAt || 0)).toFixed(4));
  }

  const CSS_RULES = `
    .ks-t-root { display: block; width: 100%; }
    .ks-t-line-clip { display: inline-block; max-width: 100%; overflow: hidden; vertical-align: bottom; padding: 0.20em 0.26em 0.28em; margin: -0.20em -0.26em -0.28em; }
    .ks-t-line-inner { display: inline-block; will-change: transform, opacity; }
    .ks-t-seg { display: inline-block; white-space: pre-wrap; will-change: transform, opacity; }
    .ks-t-hi { border-radius: 6px; padding: 0; }
    .ks-t-cursor { display: none; width: 0.09em; height: 0.92em; margin-left: 0.08em; border-radius: 3px; vertical-align: -0.10em; }
  `;

  const api = {
    VALID_TITLE_ANIMS,
    VALID_ENTER_ANIMS,
    CSS_RULES,
    springPos,
    springAlpha,
    tokenizePlainText,
    splitLineWithHighlights,
    renderChoreographedTitle,
    computeTitleBudget,
    updateBeatTitle,
    resolveRowSegStarts,
    applyEnterMotion,
    computeItemDt,
  };

  if (global) {
    global.IPMotionChoreography = api;
  }
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
})(typeof window !== 'undefined' ? window : globalThis);
