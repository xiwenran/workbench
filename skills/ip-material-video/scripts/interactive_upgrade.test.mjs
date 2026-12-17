import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const SCRIPTS_DIR = path.dirname(fileURLToPath(import.meta.url));
const SKILL_DIR = path.resolve(SCRIPTS_DIR, '..');

function loadStageWithPoolE() {
  const ctx = {};
  ctx.globalThis = ctx;
  ctx.window = ctx;
  vm.runInNewContext(fs.readFileSync(path.join(SCRIPTS_DIR, 'skins.js'), 'utf8'), ctx);
  vm.runInNewContext(fs.readFileSync(path.join(SCRIPTS_DIR, 'keynote_stage.js'), 'utf8'), ctx);
  vm.runInNewContext(fs.readFileSync(path.join(SCRIPTS_DIR, 'pools', 'pool_e_interactive.js'), 'utf8'), ctx);
  return { stage: ctx.IPKeynoteStage, skins: ctx.IPVideoSkins };
}

test('E 池 6 个拟物微交互积木完整注册且挂载于舞台模板', () => {
  const { stage } = loadStageWithPoolE();
  const kinds = stage.listRegisteredKinds();
  assert.deepEqual(
    Array.from(kinds.E).sort(),
    [
      'code-debug-card',
      'curve-thermostat',
      'notebook-shield',
      'phone-switches',
      'social-proof-counter',
      'terminal-command',
    ],
  );
  const stageHtml = fs.readFileSync(path.join(SKILL_DIR, 'templates', 'keynote-stage.html'), 'utf8');
  assert.match(stageHtml, /pool_e_interactive\.js/);
});

test('cardElevation 默认零改动 warm-cream，仅 paper 开启纸艺柔影；morph-carry 默认 ty=0，pushUp 启用上推让位', () => {
  const { stage, skins } = loadStageWithPoolE();
  const warm = skins.SKINS['warm-cream'];
  assert.ok(warm, 'warm-cream 皮肤须存在');
  const defCss = stage.getCardStyle(warm, {}, {}, 'border-radius:32px;');
  assert.equal(defCss, `background:${warm.surface}; box-shadow:${warm.shadow};  border-radius:32px;`);
  const paperCss = stage.getCardStyle(warm, { cardElevation: 'paper' }, {}, 'border-radius:32px;');
  assert.ok(paperCss.includes('inset') && paperCss.includes('border:1px solid'));

  const spec = stage.ASPECT_SPECS['3:4'];
  const defPair = stage.computeTransitionPair('morph-carry', 0.2, 0.5, spec, {});
  const pushPair = stage.computeTransitionPair('morph-carry', 0.2, 0.5, spec, { pushUp: true });
  assert.equal(Object.is(defPair.prev.ty, 0), true);
  assert.equal(Object.is(defPair.curr.ty, 0), true);
  assert.ok(pushPair.prev.ty < -20);
  assert.ok(pushPair.curr.ty > 0);
});

test('3 个 SVG 隐喻道具水合、HTML 转义与缺文件显式报错', () => {
  const py = `
import sys
sys.path.insert(0, ${JSON.stringify(SCRIPTS_DIR)})
import build_video as bv

for name in ("snippet-retro-crash", "snippet-badge-peel", "snippet-stack-compare"):
    out = bv.hydrate_custom_snippets({
        "beats": [{"id": "b1", "kind": "custom", "snippet": name, "props": {"titleLine1": "<script>x</script>"}}]
    })
    b = out["beats"][0]
    assert b["html"] and b["css"] and b["snippetScript"] and b["layoutTag"], name
    assert "&lt;script&gt;x&lt;/script&gt;" in b["html"] and "<script>" not in b["html"]

try:
    bv.hydrate_custom_snippets({"beats": [{"id": "b2", "kind": "custom", "snippet": "snippet-not-exist"}]})
    raise SystemExit("expected FileNotFoundError")
except FileNotFoundError:
    pass
print("OK")
`;
  const res = execFileSync('python3', ['-c', py], { encoding: 'utf8' });
  assert.equal(res.trim(), 'OK');
});

test('montage 默认关闭、支持显式开关与切片范围校验，且 write_srt 正确顺延偏移', () => {
  const py = `
import argparse, sys, tempfile
from pathlib import Path
sys.path.insert(0, ${JSON.stringify(SCRIPTS_DIR)})
import build_video as bv

ns_off = argparse.Namespace(montage=False, no_montage=False, montage_sec=None)
assert bv.resolve_montage_config(ns_off, {}) is None
assert bv.resolve_montage_config(ns_off, {"montage": {"enabled": True}})["enabled"] is True

ns_force_off = argparse.Namespace(montage=True, no_montage=True, montage_sec=None)
assert bv.resolve_montage_config(ns_force_off, {"montage": {"enabled": True}}) is None

ns_on = argparse.Namespace(montage=True, no_montage=False, montage_sec=6.0)
cfg = bv.resolve_montage_config(ns_on, {})
plan = {"beats": [{"id": f"b{i}", "start": i * 4.0, "end": (i + 1) * 4.0} for i in range(7)]}
slices = bv.select_montage_slices(plan, 28.0, cfg)
assert 5 <= len(slices) <= 8
assert all(0.8 <= s["dur"] <= 1.1 for s in slices)

with tempfile.TemporaryDirectory() as td:
    srt = Path(td) / "sub.srt"
    cnt = bv.write_srt([{"start": 0.2, "end": 2.4, "text": "测试字幕"}], srt, max_dur=28.0, offset_sec=6.0)
    assert cnt == 1
    assert "00:00:06,200 --> 00:00:08,400" in srt.read_text(encoding="utf-8")
print("OK")
`;
  const res = execFileSync('python3', ['-c', py], { encoding: 'utf8' });
  assert.equal(res.trim(), 'OK');
});

test('lint_flow.py 放行 E 池与合法可选参数，拦截非法 subtitleStyle/cardElevation 与超限开关', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lint-pool-e-'));
  try {
    const goodPath = path.join(tmp, 'good.json');
    fs.writeFileSync(
      goodPath,
      JSON.stringify({
        aspect: '3:4',
        skin: 'warm-cream',
        subtitleStyle: 'soft',
        cardElevation: 'paper',
        beats: [
          { id: 'b1', kind: 'social-proof-counter', start: 0, end: 2.5, transition: 'none' },
          { id: 'b2', kind: 'terminal-command', start: 2.5, end: 6.5, transition: 'ribbon-slide' },
          { id: 'b3', kind: 'custom', snippet: 'snippet-badge-peel', start: 6.5, end: 10.0, transition: 'morph-carry' },
        ],
      }),
    );
    const okOut = execFileSync('python3', [path.join(SCRIPTS_DIR, 'lint_flow.py'), '--plan', goodPath, '--is-sample'], {
      encoding: 'utf8',
    });
    assert.match(okOut, /静态质检通过/);

    const badPath = path.join(tmp, 'bad.json');
    fs.writeFileSync(
      badPath,
      JSON.stringify({
        aspect: '3:4',
        skin: 'warm-cream',
        subtitleStyle: 'glow',
        cardElevation: 'foil',
        beats: [
          { id: 'b1', kind: 'social-proof-counter', start: 0, end: 2.5, transition: 'none' },
          {
            id: 'b2',
            kind: 'phone-switches',
            start: 2.5,
            end: 6.5,
            transition: 'ribbon-slide',
            switches: [{}, {}, {}, {}],
          },
          {
            id: 'b3',
            kind: 'code-debug-card',
            start: 6.5,
            end: 10.0,
            transition: 'mask-wipe',
            lines: [{}, {}, {}, {}, {}, {}, {}],
          },
        ],
      }),
    );
    let failed = false;
    try {
      execFileSync('python3', [path.join(SCRIPTS_DIR, 'lint_flow.py'), '--plan', badPath, '--is-sample'], {
        encoding: 'utf8',
        stdio: 'pipe',
      });
    } catch (err) {
      failed = true;
      const stderr = String(err.stderr || '');
      assert.match(stderr, /subtitleStyle/);
      assert.match(stderr, /cardElevation/);
      assert.match(stderr, /超过 3 组/);
      assert.match(stderr, /超过 6 行/);
    }
    assert.equal(failed, true, '非法配置应被 lint_flow.py 拒绝');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('苹果 7 行多色渐变预设、皮肤派生校验、破格新拍型与未知拍型硬阻断生效', () => {
  const syncOut = execFileSync('python3', [path.join(SCRIPTS_DIR, 'sync_skins.py'), '--check'], {
    encoding: 'utf8',
    stdio: 'pipe',
  });
  assert.match(syncOut, /完全一致/);

  const skinsCode = fs.readFileSync(path.join(SCRIPTS_DIR, 'skins.js'), 'utf8');
  const skinsSandbox = { window: {} };
  vm.runInNewContext(skinsCode, skinsSandbox);
  const skinsApi = skinsSandbox.window.IPVideoSkins;
  assert.equal(Object.keys(skinsApi.GRADIENT_PRESETS).length, 7);
  assert.notEqual(skinsApi.RECOMMENDED_SKINS[0], 'bright-blue');
  const resolved = skinsApi.resolveSkinForBeat(null, 'warm-cream', 'focus-me');
  assert.match(resolved.videoGradient, /#398FFE/);

  const poolA = fs.readFileSync(path.join(SCRIPTS_DIR, 'pools', 'pool_a_openers.js'), 'utf8');
  const poolB = fs.readFileSync(path.join(SCRIPTS_DIR, 'pools', 'pool_b_chapters.js'), 'utf8');
  assert.match(poolA, /registerKind\('A',\s*'soundwave-opener'/);
  assert.match(poolB, /registerKind\('B',\s*'band-contrast'/);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ip-v2-gate-'));
  try {
    const unknownKindPath = path.join(tmp, 'unknown.json');
    fs.writeFileSync(
      unknownKindPath,
      JSON.stringify({
        aspect: '3:4',
        skin: 'warm-cream',
        gradientPreset: 'high-energy',
        beats: [
          { id: 'b1', kind: 'soundwave-opener', start: 0, end: 3.0, transition: 'none' },
          { id: 'b2', kind: 'nonexistent-kind', start: 3.0, end: 5.5, transition: 'iris-open' },
        ],
      }),
    );
    let blocked = false;
    try {
      execFileSync('python3', [path.join(SCRIPTS_DIR, 'lint_flow.py'), '--plan', unknownKindPath, '--is-sample'], {
        encoding: 'utf8',
        stdio: 'pipe',
      });
    } catch (err) {
      blocked = true;
      assert.match(String(err.stderr || ''), /未知内置拍型/);
    }
    assert.equal(blocked, true, '未知 kind 必须硬阻断，严禁静默降级为 seal');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
