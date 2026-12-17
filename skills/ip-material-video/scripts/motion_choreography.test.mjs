import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const SCRIPTS_DIR = path.dirname(fileURLToPath(import.meta.url));
const ctx = {};
ctx.globalThis = ctx;
ctx.window = ctx;
vm.runInNewContext(fs.readFileSync(path.join(SCRIPTS_DIR, 'motion_choreography.js'), 'utf8'), ctx);
const MC = ctx.IPMotionChoreography;

function makeMockNode(tag = 'span', dataset = {}) {
  const node = {
    tagName: tag.toUpperCase(),
    dataset: { ...dataset },
    style: {},
    className: '',
    attrs: {},
    children: [],
    parentNode: null,
    setAttribute(k, v) { this.attrs[k] = v; },
    appendChild(child) {
      child.parentNode = this;
      this.children.push(child);
      return child;
    },
    after(sibling) {
      if (!this.parentNode) return;
      const arr = this.parentNode.children;
      const oldIdx = arr.indexOf(sibling);
      if (oldIdx !== -1) arr.splice(oldIdx, 1);
      const myIdx = arr.indexOf(this);
      sibling.parentNode = this.parentNode;
      arr.splice(myIdx + 1, 0, sibling);
    },
    querySelectorAll(sel) {
      const out = [];
      const walk = (n) => {
        for (const c of n.children || []) {
          if (
            (sel === '[data-ks-title-root="1"]' && c.dataset.ksTitleRoot === '1') ||
            (sel === '[data-ks-line-inner]' && c.dataset.ksLineInner != null) ||
            (sel === '[data-ks-seg]' && c.dataset.ksSeg != null)
          ) {
            out.push(c);
          }
          walk(c);
        }
      };
      walk(this);
      return out;
    },
    querySelector(sel) {
      if (sel === '.ks-t-cursor') {
        const find = (n) => {
          for (const c of n.children || []) {
            if (c.className === 'ks-t-cursor') return c;
            const hit = find(c);
            if (hit) return hit;
          }
          return null;
        };
        return find(this);
      }
      return this.querySelectorAll(sel)[0] || null;
    },
  };
  return node;
}

test('tokenizePlainText keeps ASCII/numbers intact and binds Chinese punctuation to previous chunk', () => {
  const tokens = MC.tokenizePlainText('别再花钱租显卡，A100 折合 $275！');
  assert.ok(tokens.some(t => t.includes('A100')), `expected A100 intact, got ${JSON.stringify(tokens)}`);
  assert.ok(tokens.some(t => t.includes('$275')), `expected $275 intact, got ${JSON.stringify(tokens)}`);
  for (const tok of tokens) {
    assert.ok(!/^[，。！？：；、]/.test(tok), `punctuation must never start a token: ${JSON.stringify(tok)}`);
  }
});

test('renderChoreographedTitle keeps gradient highlight as an atomic unsplit segment', () => {
  const html = MC.renderChoreographedTitle(
    ['别再花钱租显卡', '会员自带 A100 额度'],
    'A100 额度',
    { videoGradient: 'linear-gradient(90deg, #ff7a18, #af002d)' },
    { hex: '#165DFF', soft: 'rgba(22,93,255,0.16)' },
    (w) => `<span class="ks-grad-text">${w}</span>`
  );
  assert.ok(html.includes('data-ks-title-root="1"'));
  assert.ok(html.includes('data-ks-hi="1"'));
  const gradMatches = html.match(/ks-grad-text/g) || [];
  assert.equal(gradMatches.length, 1, 'highlight gradient span must stay atomic (exactly 1 span)');
  assert.ok(html.includes('<span class="ks-grad-text">A100 额度</span>'));
});

test('springPos preserves overshoot for pop preset while springAlpha strictly clamps to [0, 1]', () => {
  let maxPos = 0;
  let maxAlpha = 0;
  for (let dt = 0; dt <= 0.8; dt += 0.01) {
    const p = MC.springPos(dt, 'pop');
    const a = MC.springAlpha(dt, 'snappy');
    if (p > maxPos) maxPos = p;
    if (a > maxAlpha) maxAlpha = a;
    assert.ok(a >= 0 && a <= 1, `springAlpha out of [0,1]: ${a}`);
  }
  assert.ok(maxPos > 1.05, `expected noticeable overshoot > 1.05 for pop preset, got ${maxPos}`);
  assert.ok(maxAlpha <= 1.0);
});

test('applyEnterMotion uses strictly 2D transforms and 0.26s crisp mask-unveil default', () => {
  for (const kind of ['spring-pop', 'mask-unveil', 'stamp-slam', 'stroke-grow']) {
    const el = makeMockNode('div');
    MC.applyEnterMotion(el, 0.14, kind, { dashLen: 400 });
    const tr = String(el.style.transform || '');
    assert.ok(!/perspective|rotateX|rotateY/i.test(tr), `forbidden 3D transform in ${kind}: ${tr}`);
  }
  const unveiled = makeMockNode('div');
  MC.applyEnterMotion(unveiled, 0.27, 'mask-unveil', {});
  assert.equal(unveiled.style.clipPath, 'none', 'mask-unveil must finish by 0.26s default duration');
});

test('computeItemDt bypasses stageDelay for compiled triggerWord and falls back to stageT otherwise', () => {
  // 开拍 0.08s（尚未过 stageDelay=0.33s，stageT=0），带 _resolvedLocalAt=0.0 必须已启动 dt=0.08
  assert.equal(MC.computeItemDt({ _resolvedLocalAt: 0.0 }, 0.08, 0.0, 0.20), 0.08);
  assert.equal(MC.computeItemDt({ _resolvedLocalAt: 1.10 }, 1.42, 1.09, 0.20), 0.32);
  // 无词级绑定时走 stageT - defaultStageAt，保留切页 65% 防抢跑
  assert.equal(MC.computeItemDt({}, 0.20, 0.0, 0.24), -0.24);
  assert.equal(MC.computeItemDt({}, 0.92, 0.60, 0.24), 0.36);
});

test('default mask-rise does NOT pulse highlight without highlightTrigger, and triggers on local when highlightTrigger exists', () => {
  const beatEl = makeMockNode('section');
  const root = beatEl.appendChild(makeMockNode('div', { ksTitleRoot: '1' }));
  const inner = root.appendChild(makeMockNode('span', { ksLineInner: '0' }));
  const hiSeg = inner.appendChild(makeMockNode('span', { ksSeg: '0', ksHi: '1' }));

  // 无 highlightTrigger：在 stageT=0.14s 绝不自动微弹
  MC.updateBeatTitle(beatEl, {
    beat: { titleAnim: 'mask-rise' },
    local: 0.46,
    stageT: 0.14,
    stageDelay: 0.32,
    beatDur: 3.0,
    accent: { hex: '#165DFF' },
    helpers: {},
  });
  assert.equal(hiSeg.style.transform, 'none', 'default mask-rise without highlightTrigger must not pulse .ks-t-hi');

  // 有 highlightTrigger._resolvedLocalAt=1.20：在 local=1.32 时扫色并轻弹
  MC.updateBeatTitle(beatEl, {
    beat: { titleAnim: 'mask-rise', highlightTrigger: { _resolvedLocalAt: 1.20 } },
    local: 1.32,
    stageT: 1.00,
    stageDelay: 0.32,
    beatDur: 3.0,
    accent: { hex: '#165DFF' },
    helpers: {},
  });
  assert.match(hiSeg.style.backgroundImage, /linear-gradient/);
  assert.match(hiSeg.style.transform, /scale\(/);
});

test('type-cursor places cursor right after lastVisible via after() and follows _resolvedLineWindows on local axis', () => {
  const beatEl = makeMockNode('section');
  const root = beatEl.appendChild(makeMockNode('div', { ksTitleRoot: '1' }));
  const inner0 = root.appendChild(makeMockNode('span', { ksLineInner: '0' }));
  const seg0 = inner0.appendChild(makeMockNode('span', { ksSeg: '0' }));
  const seg1 = inner0.appendChild(makeMockNode('span', { ksSeg: '1' }));
  const inner1 = root.appendChild(makeMockNode('span', { ksLineInner: '1' }));
  const seg2 = inner1.appendChild(makeMockNode('span', { ksSeg: '2' }));

  // 伪造 document.createElement 供 ensureCursor 使用
  ctx.document = { createElement: (t) => makeMockNode(t) };

  const beat = {
    titleAnim: 'type-cursor',
    _resolvedLineWindows: [
      { startLocal: 0.10, endLocal: 0.80 },
      { startLocal: 1.20, endLocal: 2.00 },
    ],
  };

  // local=0.30s：仅第 1 行第 1 块显示，第 2 行完全隐藏，光标紧跟 seg0 之后
  MC.updateBeatTitle(beatEl, { beat, local: 0.30, stageT: 0.0, stageDelay: 0.32, beatDur: 3.0, accent: { hex: '#165DFF' }, helpers: {} });
  assert.equal(seg0.style.display, 'inline-block');
  assert.equal(seg1.style.display, 'none');
  assert.equal(seg2.style.display, 'none');
  const curIdx = inner0.children.findIndex(c => c.className === 'ks-t-cursor');
  assert.equal(curIdx, 1, 'cursor must sit immediately after seg0, not after hidden seg1');
});

test('build_video.py compiles lineTriggers & highlightTrigger across dual schemas and stills_sheet adapts late-trigger settle time', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ip-motion-v3-'));
  const flatPath = path.join(tmpDir, 'flat.json');
  const nestedPath = path.join(tmpDir, 'nested.json');
  fs.writeFileSync(flatPath, JSON.stringify([
    { id: 'w1', text: '问', start: 0.10, end: 0.25 },
    { id: 'w2', text: '一句', start: 0.25, end: 0.55 },
    { id: 'w3', text: '答一句', start: 0.55, end: 0.90 },
    { id: 'w4', text: '锁屏', start: 2.10, end: 2.40 },
    { id: 'w5', text: '就停了', start: 2.40, end: 2.80 },
  ]));
  fs.writeFileSync(nestedPath, JSON.stringify({
    segments: [{
      text: '90天自动过期',
      start: 6.48,
      end: 8.2,
      words: [
        { word: '90', start: 6.48, end: 7.056 },
        { word: '天', start: 7.056, end: 7.22 },
      ],
    }],
  }));

  const pyScript = `
import json, sys
from pathlib import Path
sys.path.insert(0, ${JSON.stringify(SCRIPTS_DIR)})
import build_video as bv
import stills_sheet as ss

flat_toks = bv.load_word_tokens(Path(${JSON.stringify(flatPath)}))
nested_toks = bv.load_word_tokens(Path(${JSON.stringify(nestedPath)}))
assert len(flat_toks) == 5 and len(nested_toks) == 2

plan = {
  "duration": 3.6,
  "beats": [{
    "id": "b1",
    "start": 0.0,
    "end": 3.6,
    "titleLines": ["问一句答一句", "锁屏就停了"],
    "titleAnim": "type-cursor",
    "lineTriggers": ["问一句答一句", "锁屏就停了"],
    "highlightTrigger": {"triggerWord": "锁屏"},
  }]
}
compiled, n = bv.compile_trigger_words(plan, flat_toks)
assert n == 3
wins = compiled["beats"][0]["_resolvedLineWindows"]
assert len(wins) == 2
assert abs(wins[0]["startLocal"] - 0.04) < 1e-4 and abs(wins[0]["endLocal"] - 0.90) < 1e-4
assert abs(wins[1]["startLocal"] - 2.04) < 1e-4 and abs(wins[1]["endLocal"] - 2.80) < 1e-4
assert abs(compiled["beats"][0]["highlightTrigger"]["_resolvedLocalAt"] - 2.04) < 1e-4

# stills_sheet 必须把晚触发拍的核心落稳帧从 62%(2.23s) 顺延至 >= 2.80 + 0.32 = 3.12s
times = ss.pick_default_times(compiled)
assert times[0] >= 3.10, f"expected late-trigger settle >= 3.10s, got {times}"

# 嵌套 schema 跨 token 命中 "90天"
c2, n2 = bv.compile_trigger_words({"beats": [{"id": "b2", "start": 6.4, "end": 9.5, "metrics": [{"triggerWord": "90天", "triggerOffset": 0.0}]}]}, nested_toks)
assert n2 == 1 and abs(c2["beats"][0]["metrics"][0]["_resolvedLocalAt"] - 0.08) < 1e-4

# 缺词失败即停
try:
  bv.compile_trigger_words({"beats": [{"id": "b3", "start": 0.0, "end": 2.0, "lineTriggers": ["不存在"], "title": "不存在"}]}, flat_toks)
  raise AssertionError("expected ValueError for missing lineTrigger")
except ValueError as e:
  assert "未命中" in str(e)

print("PY_V3_OK")
`;
  const out = execFileSync('python3', ['-c', pyScript], { encoding: 'utf8' });
  assert.match(out, /PY_V3_OK/);
});

test('lint_flow.py enforces --has-audio sync-track gate: checks single-line title, rejects missing or mismatched lineTriggers, passes synced ones', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ip-motion-lint-v3-'));
  const lintScript = path.join(SCRIPTS_DIR, 'lint_flow.py');

  // Case 1: 单行无换行 title + type-cursor，配音前 subtitles=[] 但传了 --has-audio，缺 lineTriggers 必须硬拦截
  const pMissing = path.join(tmpDir, 'missing.json');
  fs.writeFileSync(pMissing, JSON.stringify({
    aspect: '3:4',
    skin: 'warm-cream',
    duration: 6.0,
    beats: [
      { id: 'b1', kind: 'soundwave-opener', start: 0, end: 3.0, title: '单行标题无换行', titleAnim: 'type-cursor' },
      { id: 'b2', kind: 'minimal-signoff', start: 3.0, end: 6.0, transition: 'ribbon-slide', title: '结束' },
    ],
  }));
  let err1 = '';
  try {
    execFileSync('python3', [lintScript, '--plan', pMissing, '--is-sample', '--allow-text-heavy', '--has-audio'], { encoding: 'utf8', stdio: 'pipe' });
    assert.fail('expected lint_flow to block missing lineTriggers under --has-audio');
  } catch (e) {
    err1 = String(e.stderr || '') + String(e.stdout || '');
  }
  assert.match(err1, /lineTriggers/);
  assert.match(err1, /标题行数\(1\)/);

  // Case 2: lineTriggers 长度对但与标题不同文（把无关总结页眉塞进同步字效）必须硬拦截
  const pMismatch = path.join(tmpDir, 'mismatch.json');
  fs.writeFileSync(pMismatch, JSON.stringify({
    aspect: '3:4',
    skin: 'warm-cream',
    duration: 6.0,
    beats: [
      { id: 'b1', kind: 'soundwave-opener', start: 0, end: 3.0, titleLines: ['别再花钱租显卡', '会员自带额度'], titleAnim: 'chunk-pop', lineTriggers: ['今天天气很好', '我们去吃饭'] },
      { id: 'b2', kind: 'minimal-signoff', start: 3.0, end: 6.0, transition: 'ribbon-slide', title: '结束' },
    ],
  }));
  let err2 = '';
  try {
    execFileSync('python3', [lintScript, '--plan', pMismatch, '--is-sample', '--allow-text-heavy', '--has-audio'], { encoding: 'utf8', stdio: 'pipe' });
    assert.fail('expected lint_flow to block non-synced lineTriggers');
  } catch (e) {
    err2 = String(e.stderr || '') + String(e.stdout || '');
  }
  assert.match(err2, /不同文/);

  // Case 3: 同文 lineTriggers 放行通过
  const pSynced = path.join(tmpDir, 'synced.json');
  fs.writeFileSync(pSynced, JSON.stringify({
    aspect: '3:4',
    skin: 'warm-cream',
    duration: 6.0,
    beats: [
      { id: 'b1', kind: 'soundwave-opener', start: 0, end: 3.0, titleLines: ['问一句答一句', '手机一锁屏它就停了'], titleAnim: 'type-cursor', lineTriggers: ['问一句答一句', '锁屏它就停了'] },
      { id: 'b2', kind: 'minimal-signoff', start: 3.0, end: 6.0, transition: 'ribbon-slide', title: '结束' },
    ],
  }));
  const okOut = execFileSync('python3', [lintScript, '--plan', pSynced, '--is-sample', '--allow-text-heavy', '--has-audio'], { encoding: 'utf8' });
  assert.match(okOut, /静态质检通过/);
});
