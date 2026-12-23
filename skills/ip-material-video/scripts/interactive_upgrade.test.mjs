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
  assert.ok(paperCss.includes('inset') && !paperCss.includes('solid'));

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

test('极净纯色无框皮肤契约、跨文档防漂移校验、破格新拍型与未知拍型硬阻断生效', () => {
  const syncOut = execFileSync('python3', [path.join(SCRIPTS_DIR, 'sync_skins.py'), '--check'], {
    encoding: 'utf8',
    stdio: 'pipe',
  });
  assert.match(syncOut, /完全一致/);

  const skinsCode = fs.readFileSync(path.join(SCRIPTS_DIR, 'skins.js'), 'utf8');
  const skinsSandbox = { window: {} };
  vm.runInNewContext(skinsCode, skinsSandbox);
  const skinsApi = skinsSandbox.window.IPVideoSkins;
  assert.equal(Object.keys(skinsApi.GRADIENT_PRESETS).length, 0);
  assert.equal(skinsApi.CRAFT_TOKENS.allowGradientsInStage, false);
  assert.equal(skinsApi.CRAFT_TOKENS.allowPillBadges, false);
  assert.notEqual(skinsApi.RECOMMENDED_SKINS[0], 'bright-blue');
  const resolved = skinsApi.resolveSkinForBeat(null, 'obsidian-amber', null);
  assert.equal(resolved.videoGradient, null);
  assert.equal(resolved.ambientGlow, 'none');
  assert.equal(resolved.cardBorder, 'none');
  assert.equal(resolved.highlightStyle, 'solid-color');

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

test('字幕 2-gram 门禁、>20% 隐藏比例硬阻断、--fix 写盘保护与创作期 triggerWord 预检生效', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ip-sub-gate-'));
  try {
    const pyCheck = `
import json, subprocess, sys
from pathlib import Path
sys.path.insert(0, ${JSON.stringify(SCRIPTS_DIR)})
import lint_flow

# 1. 短串零除零安全 + 单字散落不误杀 + 2-gram 复读精准命中
assert lint_flow.overlap_ratio("", ["任意文本"]) == 0.0
assert lint_flow.overlap_ratio("省", ["综合配额直降"]) == 0.0
assert lint_flow.overlap_ratio("省", ["省配额"]) == 1.0
assert lint_flow.overlap_ratio("按Tab直接调执行模型和思考档位", ["同一菜单内独立锁定主脑与执行侧推理强度"]) < 0.30
assert lint_flow.overlap_ratio("结果烧得反而更狠", ["直接开 /swarm 结果烧得反而更狠"]) == 1.0

tmp = Path(${JSON.stringify(tmp)})
lint_py = str(Path(${JSON.stringify(SCRIPTS_DIR)}) / "lint_flow.py")

# 2. 内容拍（含 band-contrast）高重合传 --fix 也拒绝打 hide_sub，且绝不写脏原文件
p_content = tmp / "content_dup.json"
raw_plan = {
    "aspect": "3:4", "skin": "warm-cream", "duration": 6.0,
    "subtitles": [
        {"start": 0.2, "end": 2.4, "text": "单线多步任务光开双核就够了"},
        {"start": 2.6, "end": 5.5, "text": "第二句正常互补口播不重复"},
    ],
    "beats": [
        {
            "id": "b1", "kind": "band-contrast", "start": 0.0, "end": 2.5, "transition": "none",
            "bands": [{"text": "单线多步任务光开双核就够了", "sub": "无需拉起小队", "dark": False}, {"text": "多模块工程", "sub": "再拆小队", "dark": True}],
        },
        {
            "id": "b2", "kind": "left-anchor", "start": 2.5, "end": 6.0, "transition": "ribbon-slide",
            "anchor": "核心分工", "title": "高低算力按步拆解",
            "points": [{"title": "摸底规划", "desc": "强脑定路线", "triggerWord": "第二"}, {"title": "执行测试", "desc": "快手改代码", "triggerWord": "互补"}],
        },
    ],
}
orig_bytes = (json.dumps(raw_plan, ensure_ascii=False, indent=2) + "\\n").encode("utf-8")
p_content.write_bytes(orig_bytes)
res_dup = subprocess.run([sys.executable, lint_py, "--plan", str(p_content), "--allow-text-heavy", "--fix"], capture_output=True, text=True)
assert res_dup.returncode != 0 and "禁止隐藏正片内容拍字幕" in (res_dup.stdout + res_dup.stderr), res_dup.stdout + res_dup.stderr
assert p_content.read_bytes() == orig_bytes, "--fix 在报错时不得覆写写脏原 plan.json"

# 3. 纯大字拍（chapter-num-left）允许 --fix，且创作期 >4.5s left-anchor 只填 triggerWord 不填 at 正常放行
p_ok = tmp / "ok_plan.json"
ok_plan = {
    "aspect": "3:4", "skin": "warm-cream", "duration": 7.2,
    "subtitles": [
        {"start": 0.2, "end": 1.6, "text": "先看双模型怎么省"},
        {"start": 1.9, "end": 3.4, "text": "平时拿旗舰从头跑到底"},
        {"start": 3.5, "end": 4.9, "text": "查文件改代码全硬扛"},
        {"start": 5.0, "end": 6.1, "text": "轮次一多额度掉极快"},
        {"start": 6.2, "end": 7.1, "text": "必须把轻重活拆开"},
    ],
    "beats": [
        {
            "id": "b1", "kind": "chapter-num-left", "start": 0.0, "end": 1.8, "transition": "none",
            "num": "01", "titleLines": ["先看双模型", "先看双模型怎么省"],
        },
        {
            "id": "b2", "kind": "left-anchor", "start": 1.8, "end": 7.2, "transition": "mask-wipe",
            "anchor": "算力错配", "title": "体力琐事占满顶配单价",
            "points": [
                {"title": "01 · 目录检索", "desc": "长上下文逐轮高单价", "triggerWord": "平时"},
                {"title": "02 · 样板修改", "desc": "简单替换耗费重推理", "triggerWord": "查文件"},
                {"title": "03 · 循环排障", "desc": "反复试错拖慢交付", "triggerWord": "轮次"},
            ],
        },
    ],
}
p_ok.write_text(json.dumps(ok_plan, ensure_ascii=False, indent=2) + "\\n", encoding="utf-8")
res_ok = subprocess.run([sys.executable, lint_py, "--plan", str(p_ok), "--allow-text-heavy", "--fix"], capture_output=True, text=True)
assert res_ok.returncode == 0, res_ok.stderr
saved_ok = json.loads(p_ok.read_text(encoding="utf-8"))
assert saved_ok["subtitles"][0].get("hide_sub") is True

# 4. 全片 hide_sub > 20%（5 条隐藏 2 条 = 40%）硬阻断
saved_ok["subtitles"][1]["hide_sub"] = True
p_ok.write_text(json.dumps(saved_ok, ensure_ascii=False, indent=2) + "\\n", encoding="utf-8")
res_over = subprocess.run([sys.executable, lint_py, "--plan", str(p_ok), "--allow-text-heavy"], capture_output=True, text=True)
assert res_over.returncode != 0 and "超过 20% 硬上限" in (res_over.stdout + res_over.stderr), res_over.stdout + res_over.stderr
print("SUB_GATE_OK")
`;
    const out = execFileSync('python3', ['-B', '-c', pyCheck], { encoding: 'utf8' });
    assert.match(out, /SUB_GATE_OK/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('三分支 _resolvedLocalAt、metric-tick 字符串滚数防 NaN 与浏览器 inspect 脏词硬阻断生效', () => {
  // 1. motion_choreography.computeItemDt 三分支验证
  const mcCtx = {};
  mcCtx.globalThis = mcCtx;
  vm.runInNewContext(fs.readFileSync(path.join(SCRIPTS_DIR, 'motion_choreography.js'), 'utf8'), mcCtx);
  const MC = mcCtx.IPMotionChoreography;
  assert.equal(MC.computeItemDt({ _resolvedLocalAt: 0.12, at: 0.80 }, 0.30, 0.0, 0.20), 0.18);
  assert.equal(MC.computeItemDt({ at: 0.40 }, 0.90, 0.55, 0.20), 0.15);
  assert.equal(MC.computeItemDt({}, 0.90, 0.55, 0.20), 0.35);

  // 2. Playwright 真浏览器运行态：metric-tick "-24%"/"+19%" 零 NaN 通过，可见 NaN 脏词返回码 2 硬阻断（且不误伤 finance）
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ip-nan-gate-'));
  try {
    const pyBrowser = `
import json, subprocess, sys
from pathlib import Path

tmp = Path(${JSON.stringify(tmp)})
stills_py = str(Path(${JSON.stringify(SCRIPTS_DIR)}) / "stills_sheet.py")
stage_html = str(Path(${JSON.stringify(SKILL_DIR)}) / "templates" / "keynote-stage.html")

# A. metric-tick 传字符串 "-24%" / "+19%" + annotations 传 _resolvedLocalAt：0 告警通过
good_plan = {
    "aspect": "3:4", "skin": "warm-cream", "duration": 3.5,
    "beats": [{
        "id": "m1", "kind": "metric-tick", "start": 0.0, "end": 3.5, "transition": "none",
        "titleLines": ["官方基准", "配额直降且finance正常"],
        "metrics": [
            {"value": "-24%", "label": "综合配额直降", "_resolvedLocalAt": 0.20},
            {"value": "+19%", "label": "端到端交付提速", "_resolvedLocalAt": 0.90},
        ],
        "annotations": [{"type": "stamp", "_resolvedLocalAt": 0.35, "x": 80, "y": 14, "text": "实测"}],
    }],
}
p_good = tmp / "good.json"
p_good.write_text(json.dumps(good_plan, ensure_ascii=False), encoding="utf-8")
r_good = subprocess.run([sys.executable, stills_py, stage_html, "--plan", str(p_good), "--out", str(tmp / "good.png")], capture_output=True, text=True)
assert r_good.returncode == 0, f"good failed: {r_good.stdout}\\n{r_good.stderr}"

# B. 画面包含独立脏词 NaN 时必须返回退出码 2 硬阻断
bad_plan = {
    "aspect": "3:4", "skin": "warm-cream", "duration": 3.0,
    "beats": [{
        "id": "bad1", "kind": "custom", "start": 0.0, "end": 3.0, "transition": "none",
        "html": "<div style='width:900px;height:960px;display:flex;align-items:center;justify-content:center;font-size:80px;'>节省额度 NaN</div>",
    }],
}
p_bad = tmp / "bad.json"
p_bad.write_text(json.dumps(bad_plan, ensure_ascii=False), encoding="utf-8")
r_bad = subprocess.run([sys.executable, stills_py, stage_html, "--plan", str(p_bad), "--out", str(tmp / "bad.png")], capture_output=True, text=True)
assert r_bad.returncode == 2 and "异常渲染脏词 NaN" in (r_bad.stdout + r_bad.stderr), f"bad not blocked: {r_bad.returncode} {r_bad.stdout} {r_bad.stderr}"
print("BROWSER_NAN_GATE_OK")
`;
    const out = execFileSync('python3', ['-B', '-c', pyBrowser], { encoding: 'utf8' });
    assert.match(out, /BROWSER_NAN_GATE_OK/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('v3 双层多样性门禁（style-ledger 跨期母型/封面域/叙事弧线/分章冷却 + 片内构图族/标题重心/气口 + 保干音冷归档）闭环生效', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ip-v3-anti-homo-'));
  try {
    const py = `
import json, subprocess, sys
from pathlib import Path
from PIL import Image

sys.path.insert(0, ${JSON.stringify(SCRIPTS_DIR)})
import build_video as bv

root = Path(${JSON.stringify(tmp)})
lint_py = str(Path(${JSON.stringify(SCRIPTS_DIR)}) / "lint_flow.py")
cover_py = str(Path(${JSON.stringify(SCRIPTS_DIR)}) / "cover_gen.py")
build_py = str(Path(${JSON.stringify(SCRIPTS_DIR)}) / "build_video.py")

# 1. 准备跨期账本（上一期为 bento-soft + compare-bento(D_CARD) + chapter_essay + chapter-num-left + 3 个装饰拍）
ledger_p = root / "style-ledger.json"
ledger_p.write_text(json.dumps({
    "schemaVersion": 1,
    "entries": [{
        "projectId": "prev-proj-3x4-20261219",
        "archivedAt": "2026-12-19T13:00:00+08:00",
        "aspect": "3x4".replace("x", ":"),
        "driveMode": "narrative_voice",
        "narrativeArc": "chapter_essay",
        "archetype": "bento-soft",
        "skin": "warm-cream",
        "skinMode": "light",
        "coverLayout": "compare-bento",
        "coverDomain": "D_CARD",
        "openerKind": "prop-pain-card",
        "transitionsHead3": ["none", "iris-open", "ribbon-slide"],
        "usedChapterNumLeft": True,
        "aceDecorKinds": ["phone-switches", "pitfall-compare", "annotate-doc", "terminal-command"],
    }]
}, ensure_ascii=False), encoding="utf-8")

# 2. 构造撞脸新工程：撞 bento-soft(alert-red)、撞 D_CARD(metric-shot)、撞 chapter_essay、撞 chapter-num-left、撞 >=3 装饰拍、F1 连排、4 连顶左标题、有 mp4 却 0 video-clip、voiced_ratio > 94%
cur_dir = root / "cur-proj-3x4-20261220"
(cur_dir / "assets").mkdir(parents=True)
Image.new("RGB", (1200, 900), (40, 60, 90)).save(cur_dir / "assets" / "shot1.png")
(cur_dir / "assets" / "demo.mp4").write_bytes(b"fake-mp4-marker")
(cur_dir / "brief.md").write_text("---\\ndrive_mode: action_flow\\nnarrative_arc: chapter_essay\\n---\\n# brief\\n", encoding="utf-8")
(cur_dir / "cover.json").write_text(json.dumps({
    "skin": "alert-red", "layout": "metric-shot",
    "titleLines": ["测试", "撞构图域封面拦截"], "image": "assets/shot1.png",
    "metrics": [{"value": "99%", "label": "指标"}]
}, ensure_ascii=False), encoding="utf-8")

bad_plan = {
    "aspect": "3:4", "skin": "alert-red", "duration": 34.0,
    "subtitles": [{"start": 0.1, "end": 33.2, "text": "全程无气口满格语音测试"}],
    "beats": [
        {"id": "b1", "kind": "phone-switches", "start": 0.0, "end": 3.5, "transition": "none", "titleLines": ["短", "顶左标题第一拍"]},
        {"id": "b2", "kind": "pitfall-compare", "start": 3.5, "end": 7.0, "transition": "iris-open", "titleLines": ["短", "顶左标题第二拍"]},
        {"id": "b3", "kind": "annotate-doc", "start": 7.0, "end": 10.5, "transition": "ribbon-slide", "titleLines": ["短", "顶左标题第三拍"]},
        {"id": "b4", "kind": "terminal-command", "start": 10.5, "end": 14.5, "transition": "mask-wipe", "titleLines": ["短", "顶左标题第四拍触发焊死拦截"]},
        {"id": "b5", "kind": "left-anchor", "start": 14.5, "end": 17.5, "transition": "camera-pan", "title": "纵向列表拍一", "points": [{"title": "A"}]},
        {"id": "b6", "kind": "flow-relay", "start": 17.5, "end": 20.5, "transition": "morph-carry", "title": "纵向列表连排拍二", "steps": [{"title": "B"}]},
        {"id": "b7", "kind": "chapter-num-left", "start": 20.5, "end": 23.0, "transition": "iris-open", "num": "01", "titleLines": ["第一部分", "跨期连用编号分章"]},
        {"id": "b8", "kind": "crop-callout", "start": 23.0, "end": 27.0, "transition": "ribbon-slide", "image": "assets/shot1.png", "title": "单张截图"},
        {"id": "b9", "kind": "minimal-signoff", "start": 27.0, "end": 34.0, "transition": "mask-wipe", "title": "结束", "annotations": [{"type": "circle", "at": 0.4}, {"type": "stamp", "at": 2.0}]},
    ]
}
bad_p = cur_dir / "plan.json"
bad_p.write_text(json.dumps(bad_plan, ensure_ascii=False), encoding="utf-8")

res = subprocess.run([sys.executable, lint_py, "--plan", str(bad_p), "--ledger", str(ledger_p)], capture_output=True, text=True)
err_txt = res.stdout + res.stderr
assert res.returncode != 0, "八股讲义分章与无图装饰卡堆砌剧本必须被 lint_flow 硬阻断"
for expected_kw in (
    "跨期分章八股拦截",
    "跨期装饰组件高度重合",
    "F1_STACK_LIST 严禁相邻连排",
    "连续 4 拍全部停留在顶左双行标题母版",
    "video-clip 拍数为 0",
    "正式片缺少高潮视觉锤",
):
    assert expected_kw in err_txt, f"missing '{expected_kw}' in:\\n{err_txt}"
# 品牌视觉家族（母型 / 封面域）改为非阻断观察提示，不再误杀统一品牌视觉
assert "跨片母型观察" in err_txt or "跨片皮肤观察" in err_txt, err_txt

# 3. cover_gen 同品牌家族封面版式改为非阻断观察提示（0 退出码生成），且高亮强调色(#F59E0B/#2DD4BF)自动切换深墨字(#0B0D11)保对比度
res_cov = subprocess.run([sys.executable, cover_py, "--spec", str(cur_dir / "cover.json"), "--out", str(cur_dir / "c.png"), "--ledger", str(ledger_p)], capture_output=True, text=True)
assert res_cov.returncode == 0 and "跨期封面" in (res_cov.stdout + res_cov.stderr), res_cov.stderr

import cover_gen as cg  # type: ignore
assert cg.pick_on_solid_ink("#F59E0B") == "#0B0D11"
assert cg.pick_on_solid_ink("#2DD4BF") == "#0B0D11"
assert cg.pick_on_solid_ink("#C83E2B") == "#FFFFFF"
amber_html = cg.build_cover_card_html(
    {"layout": "typo-giant", "titleLines": ["测试", "琥珀贴条"], "highlight": "琥珀贴条", "stamp": "印章"},
    skins_raw_early := json.loads((Path(${JSON.stringify(SCRIPTS_DIR)}).parent / "assets/skins/skins.json").read_text(encoding="utf-8"))["skins"]["obsidian-amber"],
    cur_dir,
)
assert "background:#F59E0B; color:#0B0D11;" in amber_html, amber_html

# 3b. 同品牌视觉家族跨期合法复用放行 + 新增防字中切镜（MID-WORD）硬拦截 + 原稿低分对齐阻断测试
bypass_dir = root / "bypass-proj-3x4-20261220"
bypass_dir.mkdir()
only_cross_plan = {
    "aspect": "3:4", "skin": "alert-red", "duration": 6.0,
    "beats": [
        {"id": "b1", "kind": "crop-callout", "start": 0.0, "end": 3.0, "transition": "none", "title": "首拍", "image": str(cur_dir / "assets/shot1.png"), "focusRect": {"x": 0.1, "y": 0.1, "w": 0.5, "h": 0.4}},
        {"id": "b2", "kind": "crop-callout", "start": 3.0, "end": 6.0, "transition": "cut", "title": "次拍异焦区连用放行", "image": str(cur_dir / "assets/shot1.png"), "focusRect": {"x": 0.3, "y": 0.5, "w": 0.5, "h": 0.4}},
    ]
}
oc_p = bypass_dir / "plan.json"
oc_p.write_text(json.dumps(only_cross_plan, ensure_ascii=False), encoding="utf-8")
res_allow_family = subprocess.run([sys.executable, lint_py, "--plan", str(oc_p), "--is-sample"], capture_output=True, text=True)
assert res_allow_family.returncode == 0, res_allow_family.stdout + res_allow_family.stderr

words_mid_p = bypass_dir / "words.json"
words_mid_p.write_text(json.dumps({
    "alignmentSource": "local-mlx-whisper",
    "words": [
        {"id": "w1", "text": "前句", "start": 0.2, "end": 1.2},
        {"id": "w2", "text": "反重力", "start": 2.85, "end": 3.25},
    ]
}, ensure_ascii=False), encoding="utf-8")
res_midword = subprocess.run([sys.executable, lint_py, "--plan", str(oc_p), "--is-sample", "--words", str(words_mid_p)], capture_output=True, text=True)
assert res_midword.returncode != 0 and "劈在发音词 '反重力'" in (res_midword.stdout + res_midword.stderr), res_midword.stdout + res_midword.stderr

# 校验 align_whisper_to_script 高对齐通过与低对齐率(<0.80)硬阻断，以及 format_ocr_box_presets 三格式坐标
fake_whisper = {"segments": [{"start": 0.1, "end": 1.8, "words": [{"word": "刚装好", "start": 0.1, "end": 0.8}, {"word": "反重力", "start": 0.85, "end": 1.75}]}]}
aligned_ok = bv.align_whisper_to_script(fake_whisper, "刚装好反重力。", [(0.0, 0.12)])
assert aligned_ok["alignmentSource"] == "local-mlx-whisper" and aligned_ok["scriptAligned"] is True and aligned_ok["matchRatio"] >= 0.95
try:
    bv.align_whisper_to_script(fake_whisper, "完全不相关的另一篇苹果转区文章正文内容测试。", [])
    raise AssertionError("低对齐率必须抛错阻断")
except ValueError as exc_align:
    assert "对齐率过低" in str(exc_align)

ocr_p = bv.format_ocr_box_presets(0.2, 0.3, 0.4, 0.1, "Invalid Status Code", query="Invalid")
assert ocr_p["focusRect"] == {"x": 0.2, "y": 0.3, "w": 0.4, "h": 0.1}
assert ocr_p["annotationCircle"]["space"] == "media" and ocr_p["annotationCircle"]["x"] == 40.0 and ocr_p["annotationCircle"]["y"] == 35.0
assert ocr_p["annotationHighlight"]["space"] == "media"

# 4. derive_sfx_events：cut/dissolve 与静态 bleed 零盲塞噪音，仅真实物理动作(focusSteps/contrast-beat/annotations)精准发声
sfx_ev = bv.derive_sfx_events({
    "skin": "obsidian-amber",
    "beats": [
        {"id": "x1", "kind": "crop-callout", "bleed": True, "start": 0.0, "end": 4.0, "focusSteps": [{"at": 0.0}, {"at": 1.6}], "annotations": [{"type": "circle", "at": 0.8}]},
        {"id": "x2", "kind": "crop-callout", "bleed": True, "start": 4.0, "end": 5.2, "transition": "cut"},
        {"id": "x3", "kind": "contrast-beat", "start": 5.2, "end": 6.0, "transition": "mask-wipe"},
    ]
}, 6.0)
sfx_names = [e["sfx"] for e in sfx_ev["events"]]
assert "slider_glide" in sfx_names and "marker_stroke" in sfx_names and "sub_impact" in sfx_names, sfx_names
assert not any(e["beat_id"] == "x2" for e in sfx_ev["events"]), f"cut 静态真机切镜不应盲塞噪音: {sfx_ev['events']}"

# 5. archive 完结态校验（防 sample-*.mp4 误归档 & cold_dst 前置无副作用拦截）、旧皮肤 apple-dark 安全映射与保唯一人声干音 dry-run
half_dir = root / "half-proj-3x4-20261220"
half_dir.mkdir()
(half_dir / "plan.json").write_text(json.dumps({"aspect": "3:4", "skin": "obsidian-amber", "beats": [{"id": "a", "kind": "seal", "start": 0, "end": 2}]}), encoding="utf-8")
fake_dl = root / "fake-dl"
fake_dl.mkdir()
(fake_dl / "sample-20s.mp4").write_bytes(b"fake-sample-only")
r_half = subprocess.run([sys.executable, build_py, "archive", "--project-dir", str(half_dir), "--deliver-dir", str(fake_dl)], capture_output=True, text=True)
assert r_half.returncode != 0 and "缺少正式精渲成片" in (r_half.stdout + r_half.stderr)

done_dir = root / "legacy-done-3x4-20261215"
(done_dir / "video").mkdir(parents=True)
(done_dir / "narration.wav").write_bytes(b"RIFF-paid-voice")
(done_dir / "video" / "final.mp4").write_bytes(b"fake-final-mp4-content")
(done_dir / "video" / "sample-20s.mp4").write_bytes(b"sample")
(done_dir / "video" / "mix-final.wav").write_bytes(b"mix")
(done_dir / "video" / "mix-final.sfx.wav").write_bytes(b"sfx")
assert len(bv._safe_trash([done_dir / "video" / "mix-final.sfx.wav", done_dir / "video" / "mix-final.sfx.wav"], dry_run=True)) == 1
(done_dir / "video" / ".stage-plan-final.json").write_text(json.dumps({
    "aspect": "3:4", "skin": "apple-dark",
    "beats": [{"id": "b1", "kind": "hero-stage", "start": 0, "end": 3}]
}), encoding="utf-8")
# 若 _archive/<proj> 已存在，必须 0 副作用拒绝，严禁先清 final.mp4
clash_cold = root / "_archive" / done_dir.name
clash_cold.mkdir(parents=True)
r_clash = subprocess.run([sys.executable, build_py, "archive", "--project-dir", str(done_dir), "--deliver-dir", str(root / "dl")], capture_output=True, text=True)
assert r_clash.returncode != 0 and "冷归档目标已存在" in (r_clash.stdout + r_clash.stderr)
assert (done_dir / "video" / "final.mp4").is_file(), "前置拦截不得产生任何删文件副作用"
clash_cold.rmdir()
skins_raw = json.loads((Path(${JSON.stringify(SCRIPTS_DIR)}).parent / "assets/skins/skins.json").read_text(encoding="utf-8"))
ent = bv.extract_style_ledger_entry(done_dir, skins_raw)
assert ent["archetype"] == "dark-tech" and ent["legacySkin"] is True, ent
r_arc = subprocess.run([sys.executable, build_py, "archive", "--project-dir", str(done_dir), "--deliver-dir", str(root / "dl"), "--dry-run"], capture_output=True, text=True)
assert r_arc.returncode == 0 and "已保留主干音" in r_arc.stdout, r_arc.stdout + r_arc.stderr
assert (done_dir / "narration.wav").is_file(), "唯一人声干音绝不可丢失"

# 6. 发布文案纯净度与落位硬拦截（根目录错位 / 元标签脏样本 / 正向放行）
bad_root_proj = root / "copy-bad-root-3x4-20261221"
(bad_root_proj / "video").mkdir(parents=True)
(bad_root_proj / "发布文案.txt").write_text("正常标题\\n\\n正常正文\\n\\n#测试\\n", encoding="utf-8")
_, errs_root = bv.validate_publish_copy(bad_root_proj)
assert any("工程根目录存在错位文案" in e for e in errs_root), errs_root

bad_meta_proj = root / "copy-bad-meta-3x4-20261221"
(bad_meta_proj / "video").mkdir(parents=True)
(bad_meta_proj / "video" / "发布文案.txt").write_text(
    "【视频号（西里Talk）发布文案】\\n"
    "【标题】\\n"
    "**正文**：\\n"
    "## 候选标题\\n"
    "标题 / 首行钩子：\\n"
    "标题备选：\\n"
    "备选 A（偏痛点）：\\n"
    "标题（≤20字）：测试\\n"
    "正文（视频号通用）：\\n"
    "标签：\\n"
    "---\\n"
    "======\\n",
    encoding="utf-8",
)
_, errs_meta = bv.validate_publish_copy(bad_meta_proj)
assert len(errs_meta) >= 11, errs_meta

# CLI 端到端拦截脏文案：非 0 退出且零副作用（不建交付目录、不删工程文件）
(bad_meta_proj / "plan.json").write_text(json.dumps({"aspect": "3:4", "skin": "obsidian-amber", "beats": [{"id": "b1", "kind": "hero-stage", "start": 0, "end": 3}]}), encoding="utf-8")
(bad_meta_proj / "video" / "final.mp4").write_bytes(b"mp4-untouched")
bad_cli_dl = root / "bad-cli-dl"
r_bad_cli = subprocess.run([sys.executable, build_py, "archive", "--project-dir", str(bad_meta_proj), "--deliver-dir", str(bad_cli_dl)], capture_output=True, text=True)
assert r_bad_cli.returncode != 0 and "发布文案门禁未通过" in (r_bad_cli.stdout + r_bad_cli.stderr)
assert not bad_cli_dl.exists() and (bad_meta_proj / "video" / "final.mp4").is_file()

good_proj = root / "copy-good-3x4-20261221"
(good_proj / "video").mkdir(parents=True)
(good_proj / "video" / "发布文案.txt").write_text(
    "Antigravity 越用越慢？装这 4 个免费插件省额度又省事\\n\\n"
    "正文里提到标题和标签这两个词完全不会被误杀，比如给卡片加个清晰标题、按步骤配齐插件：\\n"
    "1. 提速省额度：直接装官方插件。\\n\\n"
    "#Antigravity #效率工具 #西里Talk\\n",
    encoding="utf-8",
)
good_files, errs_good = bv.validate_publish_copy(good_proj)
assert len(good_files) == 1 and not errs_good, (good_files, errs_good)

# 7. 同选题目录精确匹配（~/Downloads/IP内容/{YYYY-MM-DD}-{slug}/视频/）+ 多日期歧义硬停 + 复用 mp4 仍同步多平台文案与 16:9 封面
fake_dl_root = root / "ip-dl-root"
existing_topic = fake_dl_root / "2026-12-18-demo-topic"
(existing_topic / "长文").mkdir(parents=True)
p_same = root / "demo-topic-3x4-20261221"
(p_same / "video").mkdir(parents=True)
td, vd = bv._resolve_deliver_dirs(p_same, None, downloads_root=fake_dl_root)
assert td == existing_topic.resolve() and vd == (existing_topic / "视频").resolve(), (td, vd)

# 多日期同 slug 歧义必须报错停机
(fake_dl_root / "2026-12-19-demo-topic").mkdir(parents=True)
ambig_hit = False
try:
    bv._resolve_deliver_dirs(p_same, None, downloads_root=fake_dl_root)
except ValueError as exc:
    ambig_hit = "多个同 slug" in str(exc)
assert ambig_hit, "多日期同 slug 必须报错消歧"

# brief.md 显式写 topic_date 后准确消歧
(p_same / "brief.md").write_text("---\\ntopic_date: 2026-12-18\\nslug: demo-topic\\n---\\n", encoding="utf-8")
td2, vd2 = bv._resolve_deliver_dirs(p_same, None, downloads_root=fake_dl_root)
assert td2 == existing_topic.resolve() and vd2 == (existing_topic / "视频").resolve(), (td2, vd2)

# 复用同哈希 mp4 时，仍须同步更新多平台文案与 16:9 封面到 视频/ 子目录
reuse_proj = root / "reuse-extra-16x9-20261221"
(reuse_proj / "video").mkdir(parents=True)
(reuse_proj / "plan.json").write_text(json.dumps({
    "aspect": "16:9", "skin": "obsidian-amber",
    "beats": [{"id": "b1", "kind": "hero-stage", "start": 0, "end": 3}]
}), encoding="utf-8")
mp4_bytes = b"same-final-mp4-bytes-123456"
(reuse_proj / "video" / "final.mp4").write_bytes(mp4_bytes)
(reuse_proj / "video" / "cover-16x9.png").write_bytes(b"fake-16x9-cover")
(reuse_proj / "video" / "发布文案-视频号.txt").write_text("视频号纯净标题\\n\\n更新后的正文。\\n\\n#测试\\n", encoding="utf-8")
(reuse_proj / "video" / "发布文案-小红书.txt").write_text("小红书纯净短标题\\n\\n更新后的小红书正文。\\n\\n#测试\\n", encoding="utf-8")
explicit_topic = root / "explicit-topic"
(explicit_topic / "视频").mkdir(parents=True)
(explicit_topic / "视频" / "final.mp4").write_bytes(mp4_bytes)
(explicit_topic / "视频" / "发布文案-视频号.txt").write_text("旧版文案\\n", encoding="utf-8")
r_reuse = subprocess.run([
    sys.executable, build_py, "archive",
    "--project-dir", str(reuse_proj),
    "--deliver-dir", str(explicit_topic),
    "--keep-deliverables-in-cold",
], capture_output=True, text=True)
assert r_reuse.returncode == 0, r_reuse.stdout + r_reuse.stderr
assert (explicit_topic / "视频" / "cover-16x9.png").is_file()
assert "更新后的正文" in (explicit_topic / "视频" / "发布文案-视频号.txt").read_text(encoding="utf-8")
assert (explicit_topic / "视频" / "发布文案-小红书.txt").is_file()

# 防分裂回归：外层 topic_dir 存在同哈希旧平铺 final.mp4 时，仍须完整写入 视频/final.mp4
flat_proj = root / "flat-legacy-3x4-20261221"
(flat_proj / "video").mkdir(parents=True)
(flat_proj / "plan.json").write_text(json.dumps({
    "aspect": "3:4", "skin": "obsidian-amber",
    "beats": [{"id": "b1", "kind": "hero-stage", "start": 0, "end": 3}]
}), encoding="utf-8")
flat_mp4 = b"legacy-flat-mp4-bytes-987654"
(flat_proj / "video" / "final.mp4").write_bytes(flat_mp4)
(flat_proj / "video" / "发布文案.txt").write_text("纯净标题\\n\\n纯净正文。\\n\\n#测试\\n", encoding="utf-8")
flat_topic = root / "legacy-flat-topic"
flat_topic.mkdir()
(flat_topic / "final.mp4").write_bytes(flat_mp4)
r_flat = subprocess.run([
    sys.executable, build_py, "archive",
    "--project-dir", str(flat_proj),
    "--deliver-dir", str(flat_topic),
    "--keep-deliverables-in-cold",
], capture_output=True, text=True)
assert r_flat.returncode == 0, r_flat.stdout + r_flat.stderr
assert (flat_topic / "视频" / "final.mp4").is_file(), "外层旧平铺 MP4 不得导致 视频/ 子目录缺少 final.mp4"
assert (flat_topic / "视频" / "发布文案.txt").is_file()
print("V3_ALL_GATES_OK")
`;
    const out = execFileSync('python3', ['-B', '-c', py], { encoding: 'utf8' });
    assert.match(out, /V3_ALL_GATES_OK/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('双轨 HTML frame(t) 升级：cut/dissolve 过渡时长精确生效、ctx.wordAt 词级触发、space=media 贴图跟随注释与人声期 -6dB 退让', () => {
  const ctx = {};
  ctx.globalThis = ctx;
  ctx.window = ctx;
  for (const rel of ['skins.js', 'annotations.js', 'continuous_stage.js', 'motion_choreography.js', 'keynote_stage.js']) {
    vm.runInNewContext(fs.readFileSync(path.join(SCRIPTS_DIR, rel), 'utf8'), ctx);
  }
  const Stage = ctx.IPKeynoteStage;
  const spec = Stage.ASPECT_SPECS['3:4'];
  // 1. cut 与 none 零遮罩瞬切，dissolve 平滑交叉淡入
  const pCut = Stage.computeTransitionPair('cut', 0.05, 0, spec, {});
  assert.equal(pCut.prev.opacity, 0);
  assert.equal(pCut.curr.opacity, 1);
  const pDis = Stage.computeTransitionPair('dissolve', 0.10, 0.20, spec, {});
  assert.ok(pDis.prev.opacity > 0.3 && pDis.prev.opacity < 0.7);
  assert.ok(pDis.curr.opacity > 0.3 && pDis.curr.opacity < 0.7);

  // 2. sfx_mixer 人声期 -6dB 自动退让验证
  const pyDuck = `
import sys, tempfile, wave, struct
from pathlib import Path
import numpy as np
sys.path.insert(0, ${JSON.stringify(SCRIPTS_DIR)})
import sfx_mixer as sm

sr = 48000
with tempfile.TemporaryDirectory() as td:
    vp = Path(td) / "v.wav"
    # 前 0.5s 有人声正弦波，后 0.5s 纯静音
    t = np.arange(sr, dtype=np.float32) / sr
    v = np.where(t < 0.5, 0.25 * np.sin(2 * np.pi * 220 * t), 0.0)
    pcm = np.clip(v * 32767, -32767, 32767).astype(np.int16)
    with wave.open(str(vp), "wb") as wf:
        wf.setnchannels(1); wf.setsampwidth(2); wf.setframerate(sr)
        wf.writeframes(pcm.tobytes())
    sfx = np.ones(sr, dtype=np.float32) * 0.1
    ducked, ratio = sm.apply_voice_ducking_to_sfx(sfx, vp, duration=1.0, sr=sr, duck_gain=0.5)
    # 0.25s 说话中心段应退让至 ~0.05，0.85s 静音气口段应恢复 ~0.10
    assert 0.045 <= float(np.mean(ducked[int(0.2*sr):int(0.3*sr)])) <= 0.055, float(np.mean(ducked[int(0.2*sr):int(0.3*sr)]))
    assert 0.095 <= float(np.mean(ducked[int(0.8*sr):int(0.95*sr)])) <= 0.105, float(np.mean(ducked[int(0.8*sr):int(0.95*sr)]))
    print("DUCK_OK")
`;
  const duckOut = execFileSync('python3', ['-B', '-c', pyDuck], { encoding: 'utf8' });
  assert.match(duckOut, /DUCK_OK/);
});

test('无框空间舞台 fullStage、video-clip cinemaStage 与 focusWorld 无限画布安全视窗航拍兜底（含非焦点越界真机 inspect 拦截）', () => {
  const pyE2E = `
import json, subprocess, sys, tempfile
from pathlib import Path
sys.path.insert(0, ${JSON.stringify(SCRIPTS_DIR)})
import lint_flow as lf
import build_video as bv

assert lf.resolve_beat_family({"kind": "custom", "fullStage": True}, "dark") == "F_CUSTOM"
assert lf.resolve_beat_family({"kind": "video-clip", "cinemaStage": True}, "dark") == "F4_MEDIA_STAGE"
assert lf.resolve_beat_family({"kind": "video-clip", "bleed": True}, "dark") == "F5_FULLBLEED_IMPACT"
assert lf.resolve_title_dock({"kind": "video-clip", "cinemaStage": True}) == "overlay-bottom"

stills_py = str(Path(${JSON.stringify(SCRIPTS_DIR)}) / "stills_sheet.py")
stage_html = str(Path(${JSON.stringify(SKILL_DIR)}) / "templates" / "keynote-stage.html")
with tempfile.TemporaryDirectory() as td:
    root = Path(td)
    shots = root / "shots"
    shots.mkdir()
    # 1. 正向验证：开启默认 focusWorld 安全裁切消隐时，特写 n0 期间下方越出底线的非焦点 n1 被自动隐藏，真机 inspect 0 告警通过
    safe_html = '''
<div style="width:1080px;height:1440px;position:relative;overflow:hidden;">
  <div data-role="w" data-bg-layer="1" style="position:absolute;left:0;top:0;width:1800px;height:1500px;">
    <div data-node="n0" style="position:absolute;left:480px;top:160px;width:760px;height:220px;background:#151922;color:#fff;">主焦点</div>
    <div data-node="n1" style="position:absolute;left:1200px;top:920px;width:520px;height:240px;background:#151922;color:#fff;">远端余光节点</div>
  </div>
</div>
<script>
function frame(t, inner, beat, ctx) {
  ctx.focusWorld(inner.querySelector('[data-role="w"]'), [
    { at: 0.0, node: 'n0', fit: 0.86 },
    { at: 1.5, nodes: ['n0', 'n1'], fit: 0.88 }
  ]);
}
</script>'''
    (shots / "safe.html").write_text(safe_html, encoding="utf-8")
    plan_safe = {
        "aspect": "3:4", "skin": "obsidian-amber", "duration": 3.0,
        "subtitles": [{"start": 0.1, "end": 2.8, "text": "测试底部字幕碰撞"}],
        "beats": [{"id": "s1", "kind": "custom", "fullStage": True, "pageFile": "./shots/safe.html", "start": 0.0, "end": 3.0, "transition": "none"}]
    }
    bv.hydrate_custom_snippets(plan_safe, root)
    pl_safe = root / "plan_safe.json"
    pl_safe.write_text(json.dumps(plan_safe, ensure_ascii=False), encoding="utf-8")
    r_ok = subprocess.run([sys.executable, stills_py, stage_html, "--plan", str(pl_safe), "--out", str(root / "ok.png"), "--times", "0.3,2.5"], capture_output=True, text=True)
    assert r_ok.returncode == 0, f"focusWorld 自动消隐越界余光节点后应 0 告警通过: {r_ok.stdout} {r_ok.stderr}"

    # 2. 反向故障注入验证：关闭 cullOutOfSafe 强行以 0.42 透明度画出越界非焦点节点，真机 inspect 必须报错阻断（严禁假绿灯）
    bad_html = safe_html.replace("]);", "], { cullOutOfSafe: false });")
    (shots / "bad.html").write_text(bad_html, encoding="utf-8")
    plan_bad = {
        "aspect": "3:4", "skin": "obsidian-amber", "duration": 3.0,
        "subtitles": [{"start": 0.1, "end": 2.8, "text": "测试底部字幕碰撞"}],
        "beats": [{"id": "s1", "kind": "custom", "fullStage": True, "pageFile": "./shots/bad.html", "start": 0.0, "end": 3.0, "transition": "none"}]
    }
    bv.hydrate_custom_snippets(plan_bad, root)
    pl_bad = root / "plan_bad.json"
    pl_bad.write_text(json.dumps(plan_bad, ensure_ascii=False), encoding="utf-8")
    r_bad = subprocess.run([sys.executable, stills_py, stage_html, "--plan", str(pl_bad), "--out", str(root / "bad.png"), "--times", "0.3"], capture_output=True, text=True)
    assert r_bad.returncode != 0 and ("越安全区" in (r_bad.stdout + r_bad.stderr) or "下探安全底线" in (r_bad.stdout + r_bad.stderr) or "压住" in (r_bad.stdout + r_bad.stderr)), f"越界可见余光节点必须被 inspect 拦截: {r_bad.stdout} {r_bad.stderr}"
print("SPATIAL_E2E_INSPECT_OK")
`;
  const out = execFileSync('python3', ['-B', '-c', pyE2E], { encoding: 'utf8' });
  assert.match(out, /SPATIAL_E2E_INSPECT_OK/);
});

test('mg_runtime 四大动态图形原语与 lint_flow 自定义 HTML 反网页味（禁渐变/胶囊/实线/碎备注）硬门禁生效', () => {
  const mgCtx = {};
  mgCtx.globalThis = mgCtx;
  mgCtx.window = mgCtx;
  vm.runInNewContext(fs.readFileSync(path.join(SCRIPTS_DIR, 'mg_runtime.js'), 'utf8'), mgCtx);
  const MG = mgCtx.IPMotionGraphics;
  assert.ok(MG && typeof MG.maskReveal === 'function');
  assert.ok(typeof MG.kineticRelay === 'function' && typeof MG.rollNumber === 'function' && typeof MG.splitStage === 'function' && typeof MG.spotlight === 'function');

  // 1. maskReveal 几何裁切破土全程不靠半透明淡入（可见态 opacity 恒为 '1'）
  const mockEl = { style: {} };
  MG.maskReveal(mockEl, 0.25, { at: 0.0, dur: 0.5, distance: 100 });
  assert.equal(mockEl.style.opacity, '1');
  assert.match(mockEl.style.clipPath, /inset\(/);
  assert.match(mockEl.style.transform, /translate3d\(/);

  // 2. rollNumber 惯性滚数与危险阈值纯色切换
  const numEl = { style: {}, textContent: '' };
  const barEl = { style: {} };
  const rMid = MG.rollNumber(numEl, 2.0, { from: 100, to: 8, at: 0.2, dur: 1.5, dangerBelow: 25, normalColor: '#FFFFFF', dangerColor: '#EF4444', barEl });
  assert.equal(numEl.textContent, '8%');
  assert.equal(rMid.isDanger, true);
  assert.equal(numEl.style.color, '#EF4444');

  // 3. lint_flow HTML 硬门禁：含渐变、999px 胶囊、solid 实线、SVG 连线、超 38 字碎备注均必须阻断
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ip-anti-web-lint-'));
  try {
    const badShot = path.join(tmp, 'bad.html');
    fs.writeFileSync(badShot, `
      <style>
        .pill { border-radius: 999px; border: 1px solid #fff; background: radial-gradient(circle, #f59e0b, #000); }
      </style>
      <div class="pill">ORCHESTRATOR 规划大脑</div>
      <svg><path d="M0 0 L100 100" stroke="#f59e0b"/></svg>
      <div>这里是一大段超过三十八个汉字的冗余第三行解释性备注小字用来测试静态门禁是否能够准确拦截啰嗦的网页卡片说明文字</div>
      <script>function frame(t, inner, beat, ctx) {}</script>
    `);
    const pBad = path.join(tmp, 'plan.json');
    fs.writeFileSync(pBad, JSON.stringify({
      aspect: '3:4', skin: 'obsidian-amber', duration: 5.0,
      beats: [
        { id: 's1', kind: 'custom', fullStage: true, pageFile: './bad.html', start: 0, end: 3.0, transition: 'none' },
        { id: 's2', kind: 'minimal-signoff', start: 3.0, end: 5.0, transition: 'cut', title: '收束' },
      ],
    }));
    let errTxt = '';
    try {
      execFileSync('python3', [path.join(SCRIPTS_DIR, 'lint_flow.py'), '--plan', pBad, '--is-sample'], { encoding: 'utf8', stdio: 'pipe' });
    } catch (err) {
      errTxt = String(err.stdout || '') + String(err.stderr || '');
    }
    assert.match(errTxt, /CSS 渐变/);
    assert.match(errTxt, /999px 药丸胶囊/);
    assert.match(errTxt, /solid 实线描边框/);
    assert.match(errTxt, /SVG 实线线条/);
    assert.match(errTxt, /可见文字量过重/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
