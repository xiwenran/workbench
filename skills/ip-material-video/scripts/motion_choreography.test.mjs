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

test('type-cursor places cursor right after lastVisible via after() and follows charMap per-segment speech times', () => {
  const beatEl = makeMockNode('section');
  const root = beatEl.appendChild(makeMockNode('div', { ksTitleRoot: '1' }));
  const inner0 = root.appendChild(makeMockNode('span', { ksLineInner: '0' }));
  const seg0 = inner0.appendChild(makeMockNode('span', { ksSeg: '0', ksText: '省事' }));
  const seg1 = inner0.appendChild(makeMockNode('span', { ksSeg: '1', ksText: '办法' }));
  const seg2 = inner0.appendChild(makeMockNode('span', { ksSeg: '2', ksText: '不用自己背命令', ksHi: '1' }));

  ctx.document = { createElement: (t) => makeMockNode(t) };

  // 模拟口播「最省事的办法，其实根本不用自己背命令」，中间 2.6-3.4s 在念「其实根本」
  const beat = {
    titleAnim: 'type-cursor',
    _resolvedLineWindows: [{
      startLocal: 2.00,
      endLocal: 4.30,
      charMap: [
        ['最', 2.00], ['省', 2.15], ['事', 2.30], ['的', 2.40], ['办', 2.50], ['法', 2.62],
        ['其', 2.85], ['实', 2.98], ['根', 3.12], ['本', 3.25],
        ['不', 3.55], ['用', 3.68], ['自', 3.80], ['己', 3.92], ['背', 4.05], ['命', 4.16], ['令', 4.25],
      ],
    }],
  };

  // local=3.10s（嘴里正在念「其实根本」）：屏幕必须停在「省事办法|」，绝不能提前打出「不用自己背命令」
  MC.updateBeatTitle(beatEl, { beat, local: 3.10, stageT: 2.78, stageDelay: 0.32, beatDur: 4.7, accent: { hex: '#165DFF' }, helpers: {} });
  assert.equal(seg0.style.display, 'inline-block');
  assert.equal(seg1.style.display, 'inline-block');
  assert.equal(seg2.style.display, 'none', 'must wait until speech reaches 不(3.55s), not uniform linear split');
  const curIdx = inner0.children.findIndex(c => c.className === 'ks-t-cursor');
  assert.equal(curIdx, 2, 'cursor must sit immediately after seg1');

  // local=3.60s（嘴里刚念出「不用」）：seg2 立即显示
  MC.updateBeatTitle(beatEl, { beat, local: 3.60, stageT: 3.28, stageDelay: 0.32, beatDur: 4.7, accent: { hex: '#165DFF' }, helpers: {} });
  assert.equal(seg2.style.display, 'inline-block');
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
assert abs(wins[0]["startLocal"] - 0.10) < 1e-4 and abs(wins[0]["endLocal"] - 0.90) < 1e-4
assert abs(wins[1]["startLocal"] - 2.10) < 1e-4 and abs(wins[1]["endLocal"] - 2.80) < 1e-4
assert len(wins[0]["charMap"]) == 6 and wins[0]["charMap"][0][0] == "问"
assert abs(compiled["beats"][0]["highlightTrigger"]["_resolvedLocalAt"] - 2.10) < 1e-4

# 声学静音槽校准测试：造一个 [0.0-0.25 有声, 0.25-0.55 纯静音, 0.55-0.90 有声] 的真实 WAV
import math, struct, wave
wav_test = Path(${JSON.stringify(tmpDir)}) / "sil_test.wav"
sr = 16000
buf = []
for i in range(int(sr * 1.0)):
  t = i / sr
  amp = 0.0 if (0.25 <= t < 0.55) else 8000.0 * math.sin(2 * math.pi * 440 * t)
  buf.append(int(amp))
with wave.open(str(wav_test), "wb") as wf:
  wf.setnchannels(1); wf.setsampwidth(2); wf.setframerate(sr)
  wf.writeframes(struct.pack(f"<{len(buf)}h", *buf))

raw_toks = [
  {"text": "前", "start": 0.05, "end": 0.22},
  {"text": "后", "start": 0.23, "end": 0.62},  # 模拟 MiniMax 吞进 [0.25, 0.55] 静音槽
]
cal_toks, fixed_n, gaps = bv.calibrate_tokens_with_audio(raw_toks, wav_test)
assert fixed_n == 1, f"expected 1 calibrated token, got {fixed_n}"
assert 0.52 <= cal_toks[1]["start"] <= 0.58, f"expected onset snapped to ~0.55s, got {cal_toks[1]['start']}"

sub_plan = {"subtitles": [{"start": 0.05, "end": 0.24, "text": "前"}, {"start": 0.24, "end": 0.90, "text": "后"}]}
sub_fixed = bv.calibrate_subtitles_with_silences(sub_plan, gaps)
assert sub_fixed == 1 and 0.52 <= sub_plan["subtitles"][1]["start"] <= 0.58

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

test('10 active skins across 3 archetypes pass schema, invertSkin isolation, and legacy apple-light/apple-dark rejection', () => {
  const skinsJson = JSON.parse(fs.readFileSync(path.resolve(SCRIPTS_DIR, '..', 'assets', 'skins', 'skins.json'), 'utf8'));
  const keys = Object.keys(skinsJson.skins || {});
  assert.equal(keys.length, 10, `expected exactly 10 active skins, got ${JSON.stringify(keys)}`);
  assert.ok(!keys.includes('apple-light') && !keys.includes('apple-dark'));
  assert.equal(skinsJson.legacyCompatSkins, undefined);
  const archetypes = new Set(keys.map(k => skinsJson.skins[k].archetype));
  assert.deepEqual([...archetypes].sort(), ['bento-soft', 'dark-tech', 'editorial-sharp']);

  const skinsCode = fs.readFileSync(path.join(SCRIPTS_DIR, 'skins.js'), 'utf8');
  const sb = { window: {} };
  vm.runInNewContext(skinsCode, sb);
  const invEditorial = sb.window.IPVideoSkins.resolveSkinForBeat('dark', 'paper-brutalist', 'focus-me');
  assert.equal(invEditorial.archetype, 'editorial-sharp');
  assert.equal(invEditorial.highlightStyle, 'solid-tape');
  assert.equal(invEditorial.radiusScale, 0.14);
  assert.equal(invEditorial.titleFont, 'EditorialSerif');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ip-skin-cleanup-'));
  const lintScript = path.join(SCRIPTS_DIR, 'lint_flow.py');
  for (const [name, payload] of [
    ['missing-skin.json', { aspect: '3:4', duration: 6.0, beats: [{ id: 'b1', kind: 'soundwave-opener', start: 0, end: 3.0, title: '标题' }, { id: 'b2', kind: 'minimal-signoff', start: 3.0, end: 6.0, transition: 'ribbon-slide', title: '收尾' }] }],
    ['legacy-top.json', { aspect: '3:4', skin: 'apple-light', duration: 6.0, beats: [{ id: 'b1', kind: 'soundwave-opener', start: 0, end: 3.0, title: '标题' }, { id: 'b2', kind: 'minimal-signoff', start: 3.0, end: 6.0, transition: 'ribbon-slide', title: '收尾' }] }],
    ['legacy-beat.json', { aspect: '3:4', skin: 'warm-cream', duration: 6.0, beats: [{ id: 'b1', kind: 'soundwave-opener', skin: 'apple-dark', start: 0, end: 3.0, title: '标题' }, { id: 'b2', kind: 'minimal-signoff', start: 3.0, end: 6.0, transition: 'ribbon-slide', title: '收尾' }] }],
  ]) {
    const f = path.join(tmpDir, name);
    fs.writeFileSync(f, JSON.stringify(payload));
    let failed = false;
    try {
      execFileSync('python3', [lintScript, '--plan', f, '--is-sample', '--allow-text-heavy'], { encoding: 'utf8', stdio: 'pipe' });
    } catch {
      failed = true;
    }
    assert.equal(failed, true, `lint_flow must reject ${name}`);
  }
});
