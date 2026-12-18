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

test('manbo 透亮档位动态派生、brief frontmatter 路由、全片审样硬闸门与 4.5s/5.0s 自洽门禁生效', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ip-v3-gates-'));
  try {
    // 1. voice-presets.json 含 manbo，且 build_video.py 动态派生 choices 与 brief voice_profile 路由正常
    const py = `
import sys, tempfile
from pathlib import Path
sys.path.insert(0, ${JSON.stringify(SCRIPTS_DIR)})
import build_video as bv
import sfx_mixer as sm

choices = bv.load_voice_profile_choices()
assert "manbo" in choices and "auto" in choices, choices
chain, ln = sm.build_voice_chain("manbo", 10.0)
assert "highpass=f=85" in chain and "equalizer=" not in chain and "highshelf=" not in chain, chain
assert ln["I"] == -16

with tempfile.TemporaryDirectory() as td:
    brief = Path(td) / "brief.md"
    brief.write_text("---\\ncontent_line: 商业变现\\nvoice_profile: manbo\\n---\\n# test\\n", encoding="utf-8")
    prof, _ = bv.resolve_voice_profile("auto", plan={"aspect": "3:4"}, brief_arg=str(brief))
    assert prof == "manbo", prof
    prof2, _ = bv.resolve_voice_profile("auto", plan={"aspect": "3:4", "voiceProfile": "short"}, brief_arg=str(brief))
    assert prof2 == "short", prof2
    brief_biz = Path(td) / "brief-biz.md"
    brief_biz.write_text("---\\ncontent_line: 商业变现\\n---\\n# biz without explicit voice_profile\\n", encoding="utf-8")
    prof3, _ = bv.resolve_voice_profile("auto", plan={"aspect": "3:4"}, brief_arg=str(brief_biz))
    assert prof3 == "manbo", prof3
print("OK")
`;
    const pyOut = execFileSync('python3', ['-c', py], { encoding: 'utf8' });
    assert.equal(pyOut.trim(), 'OK');

    // 2. 全片精渲审样硬闸门：未传 --approved-by-user 必拦；传了但无样片产物也必拦
    const planPath = path.join(tmp, 'plan.json');
    const outDir = path.join(tmp, 'out');
    fs.mkdirSync(outDir, { recursive: true });
    fs.writeFileSync(
      planPath,
      JSON.stringify({
        aspect: '3:4',
        skin: 'warm-cream',
        beats: [
          { id: 'b1', kind: 'prop-pain-card', start: 0, end: 4.4, transition: 'none', titleLines: ['第一镜', '测试四点四秒静态放行'] },
          { id: 'b2', kind: 'checklist-close', start: 4.4, end: 7.4, transition: 'ribbon-slide', titleLines: ['第二镜', '干脆收束总结动作'] },
        ],
      }),
    );

    let blockedNoFlag = false;
    try {
      execFileSync(
        'python3',
        [path.join(SCRIPTS_DIR, 'build_video.py'), 'render', '--plan', planPath, '--out-dir', outDir],
        { encoding: 'utf8', stdio: 'pipe' },
      );
    } catch (err) {
      blockedNoFlag = true;
      assert.match(String(err.stderr || ''), /审样门禁拦截/);
    }
    assert.equal(blockedNoFlag, true, '全片精渲未传 --approved-by-user 必须被拦截');

    let blockedNoArtifact = false;
    try {
      execFileSync(
        'python3',
        [path.join(SCRIPTS_DIR, 'build_video.py'), 'render', '--plan', planPath, '--out-dir', outDir, '--approved-by-user'],
        { encoding: 'utf8', stdio: 'pipe' },
      );
    } catch (err) {
      blockedNoArtifact = true;
      assert.match(String(err.stderr || ''), /未找到任何已生成的联系表/);
    }
    assert.equal(blockedNoArtifact, true, '无联系表或短样产物时传 --approved-by-user 必须被拦截');

    // 2.5 防 --sample 0 / 负数 / >= 全片时长绕过审样闸门
    for (const badSample of ['0', '-5']) {
      let blockedNonPos = false;
      try {
        execFileSync(
          'python3',
          [path.join(SCRIPTS_DIR, 'build_video.py'), 'render', '--plan', planPath, '--out-dir', outDir, '--sample', badSample],
          { encoding: 'utf8', stdio: 'pipe' },
        );
      } catch (err) {
        blockedNonPos = true;
        assert.match(String(err.stderr || ''), /--sample 必须为正数秒/);
      }
      assert.equal(blockedNonPos, true, `--sample ${badSample} 必须被拒绝`);
    }

    let blockedFullSample = false;
    try {
      execFileSync(
        'python3',
        [path.join(SCRIPTS_DIR, 'build_video.py'), 'render', '--plan', planPath, '--out-dir', outDir, '--sample', '999'],
        { encoding: 'utf8', stdio: 'pipe' },
      );
    } catch (err) {
      blockedFullSample = true;
      assert.match(String(err.stderr || ''), /审样门禁拦截/);
    }
    assert.equal(blockedFullSample, true, '--sample >= 全片时长时必须触发全片审样门禁');

    // 3. lint_flow.py 放行 4.4s 静态拍，同时拦截相邻近义文案复读与相邻撞图
    const ok44 = execFileSync('python3', [path.join(SCRIPTS_DIR, 'lint_flow.py'), '--plan', planPath, '--is-sample'], {
      encoding: 'utf8',
    });
    assert.match(ok44, /静态质检通过/);

    const dummyPng = path.join(tmp, 'sample.png');
    execFileSync(
      'python3',
      ['-c', `from PIL import Image; Image.new("RGB", (600, 600), (240, 240, 240)).save(${JSON.stringify(dummyPng)})`],
    );
    const dupPlanPath = path.join(tmp, 'dup.json');
    fs.writeFileSync(
      dupPlanPath,
      JSON.stringify({
        aspect: '3:4',
        skin: 'warm-cream',
        beats: [
          {
            id: 'b1',
            kind: 'hero-stage',
            start: 0,
            end: 3.0,
            transition: 'none',
            image: dummyPng,
            titleLines: ['教室没网走路线 A', '一键唤浏览器全屏跑'],
          },
          {
            id: 'b2',
            kind: 'spotlight-focus',
            start: 3.0,
            end: 6.0,
            transition: 'mask-wipe',
            image: dummyPng,
            titleLines: ['教室没网走路线 A', '一键唤浏览器全屏跑不卡顿'],
          },
        ],
      }),
    );
    let dupBlocked = false;
    try {
      execFileSync('python3', [path.join(SCRIPTS_DIR, 'lint_flow.py'), '--plan', dupPlanPath, '--is-sample'], {
        encoding: 'utf8',
        stdio: 'pipe',
      });
    } catch (err) {
      dupBlocked = true;
      const stderr = String(err.stderr || '');
      assert.match(stderr, /相邻两拍主文案重合度过高/);
      assert.match(stderr, /相邻两拍连续撞用同一素材/);
    }
    assert.equal(dupBlocked, true, '相邻近义文案与相邻撞图必须被硬拦截');

    // 4. keynote_stage.js 默认不再给全体舞台和图片施加持续放大
    const stageSrc = fs.readFileSync(path.join(SCRIPTS_DIR, 'keynote_stage.js'), 'utf8');
    assert.doesNotMatch(stageSrc, /lerp\(1\.0,\s*1\.055,\s*lifeU\)/);
    assert.match(stageSrc, /beat\.ambientPush === true && !selfZoomKind/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('OpenFilm/Shotcraft 融合特性：pageFile 确定性校验、video-clip 注册、无音轨关小人与连发防机枪递减生效', () => {
  const ctx = {};
  ctx.globalThis = ctx;
  ctx.window = ctx;
  vm.runInNewContext(fs.readFileSync(path.join(SCRIPTS_DIR, 'skins.js'), 'utf8'), ctx);
  vm.runInNewContext(fs.readFileSync(path.join(SCRIPTS_DIR, 'keynote_stage.js'), 'utf8'), ctx);
  vm.runInNewContext(fs.readFileSync(path.join(SCRIPTS_DIR, 'pools', 'pool_c_bodies.js'), 'utf8'), ctx);
  const kinds = ctx.IPKeynoteStage.listRegisteredKinds();
  assert.ok(Array.from(kinds.C).includes('video-clip'), 'video-clip 必须注册进舞台 C 池内置拍型');

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ip-openfilm-test-'));
  try {
    const pyCheck = `
import json, sys
from pathlib import Path
sys.path.insert(0, ${JSON.stringify(SCRIPTS_DIR)})
import build_video, sfx_mixer

tmp = Path(${JSON.stringify(tmp)})
brief = tmp / "brief.md"
brief.write_text("---\\ncontent_line: 个人 IP\\naccount: 西里Talk\\nvoice_profile: short\\n---\\n", encoding="utf-8")

# 1. 无旁白音轨时 --avatar auto 自动关闭小人；有旁白时正常开启
en_no_vo, reason_no_vo = build_video.resolve_avatar_enabled("auto", str(brief), {}, has_voice=False)
assert en_no_vo is False and "无旁白音轨" in reason_no_vo, reason_no_vo
en_vo, _ = build_video.resolve_avatar_enabled("auto", str(brief), {}, has_voice=True)
assert en_vo is True

# 2. pageFile 水合、多镜 CSS [data-beat-id] 作用域隔离、@keyframes 命名空间化与 CSS url(...) 相对路径解析
sub = tmp / "sub"
sub.mkdir()
(sub / "bg.png").write_bytes(b"fake")
page1 = sub / "shot01.html"
page1.write_text("<style>@keyframes spin{to{opacity:1}} .x{color:red; background:url('./bg.png'); animation:spin 1s}</style><div class='x'>hello</div><script>function frame(t, inner){ inner.dataset.t = String(t); }</script>", encoding="utf-8")
page2 = sub / "shot02.html"
page2.write_text("<style>@keyframes spin{to{opacity:0.5}} .x{color:blue; animation:spin 2s}</style><div class='x'>world</div>", encoding="utf-8")
hydrated = build_video.normalize_plan_media_uris({"beats": [
    {"id": "s1", "kind": "custom", "pageFile": "./sub/shot01.html", "start": 0, "end": 3},
    {"id": "s2", "kind": "custom", "pageFile": "./sub/shot02.html", "start": 3, "end": 6},
]}, tmp)
b0, b1 = hydrated["beats"][0], hydrated["beats"][1]
assert '[data-beat-id="s1"]' in b0["css"] and "pf_s1_spin" in b0["css"] and "sub/bg.png" in b0["css"], b0["css"]
assert '[data-beat-id="s2"]' in b1["css"] and "pf_s2_spin" in b1["css"], b1["css"]
assert "hello" in b0["html"] and "ctx.local" in b0["snippetScript"]

# 3. video-clip #t=in,out 解析
vp, fin, fout = build_video.parse_video_clip_ref("./demo.mp4#t=1.25,4.75", tmp)
assert vp.name == "demo.mp4" and abs(fin - 1.25) < 1e-6 and abs(fout - 4.75) < 1e-6

# 4. sfx_mixer 高频连发防机枪阶梯递减 + 零人声零 BGM 纯材质拟音直出不炸麦
buf, receipt = sfx_mixer.render_sfx_track({
    "skin": "warm-cream",
    "seed": 42,
    "events": [
        {"t": 0.50, "sfx": "key_tap", "tier": "t2", "beat_id": "b1"},
        {"t": 0.70, "sfx": "key_tap", "tier": "t2", "beat_id": "b1"},
        {"t": 0.90, "sfx": "key_tap", "tier": "t2", "beat_id": "b1"},
    ],
}, duration=2.0)
assert receipt["placed"] == 3 and receipt["burst_damped"] == 2, receipt

# 5. drive_mode 与 voice_profile: none 解析及有声兜底不报错
brief_none = tmp / "brief_none.md"
brief_none.write_text("---\\ncontent_line: 商业变现\\naccount: 西里同学\\ndrive_mode: action_flow\\nvoice_profile: none\\n---\\n", encoding="utf-8")
meta_none = build_video.parse_brief_meta(brief_none)
assert meta_none["drive_mode"] == "action_flow" and meta_none["voice_profile"] == "none"
prof_fallback, _ = build_video.resolve_voice_profile("auto", plan={"aspect": "3:4"}, brief_arg=str(brief_none))
assert prof_fallback == "manbo", prof_fallback

# 6. sfx_mixer CLI 无 --voice 且无 --bgm 直出纯拟音轨峰值安全校验
import subprocess, wave, numpy as np
ev_file = tmp / "pure_sfx.json"
out_wav = tmp / "pure_sfx.wav"
ev_file.write_text(json.dumps({
    "skin": "warm-cream", "seed": 7, "duration": 3.0,
    "events": [{"t": 0.4, "sfx": "key_tap", "tier": "t2", "beat_id": "b1"}, {"t": 1.6, "sfx": "stamp_thud", "tier": "t3", "beat_id": "b2"}]
}), encoding="utf-8")
subprocess.run([sys.executable, "-B", str(Path(${JSON.stringify(SCRIPTS_DIR)}) / "sfx_mixer.py"), "--events", str(ev_file), "--out", str(out_wav)], check=True)
with wave.open(str(out_wav), "rb") as wf:
    pcm = np.frombuffer(wf.readframes(wf.getnframes()), dtype=np.int16).astype(np.float32) / 32768.0
peak = float(np.max(np.abs(pcm)))
silent_tail = float(np.max(np.abs(pcm[-8000:])))
assert 0.08 < peak <= 0.92 and silent_tail < 0.002, f"peak={peak}, silent_tail={silent_tail}"
print("ALL_PY_ASSERTIONS_OK")
`;
    const out = execFileSync('python3', ['-B', '-c', pyCheck], { encoding: 'utf8' });
    assert.match(out, /ALL_PY_ASSERTIONS_OK/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
