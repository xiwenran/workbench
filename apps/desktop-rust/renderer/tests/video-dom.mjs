import { strict as assert } from 'node:assert';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { parseHTML } from 'linkedom';

const [, , origin, cookie, project] = process.argv;
const fetchNative = globalThis.fetch;
const { document, window } = parseHTML(await (await fetchNative(origin)).text());
globalThis.document = document;
globalThis.window = window;
globalThis.location = new URL(origin);
globalThis.history = { replaceState() {} };
globalThis.EventSource = class { addEventListener() {} close() {} };
let lostCreateReceipt = false;
globalThis.fetch = async (input, options = {}) => {
  const url = new URL(input, origin);
  const response = await fetchNative(url, {
    ...options, headers: { ...Object.fromEntries(new Headers(options.headers)), Cookie: cookie },
  });
  if (!lostCreateReceipt && url.pathname === '/api/videos' && options.method === 'POST' && response.status === 201) {
    lostCreateReceipt = true;
    throw new TypeError('isolated lost create receipt');
  }
  return response;
};
const oldInterval = globalThis.setInterval;
globalThis.setInterval = (...args) => oldInterval(...args).unref();
const NativeFormData = globalThis.FormData;
globalThis.FormData = class extends NativeFormData {
  constructor(form) {
    super();
    for (const field of form?.querySelectorAll('[name]') ?? []) {
      const value = field.localName === 'select'
        ? (field.querySelector('option[selected]') ?? field.querySelector('option')).value
        : field.value;
      this.append(field.name, value);
    }
  }
};
await import('../loader.js');

function select(selector) {
  return document.querySelector(selector);
}

function submitSettings() {
  select('#video-detail form[data-video-settings]')
    .dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
}

function submitShots() {
  select('#video-detail [data-shot-form]')
    .dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
}

function setShot(form, name, value) {
  const field = form.querySelector(`[name="${name}"]`);
  if (field.localName === 'select') {
    field.querySelectorAll('option[selected]').forEach(option => option.removeAttribute('selected'));
    field.querySelector(`option[value="${value}"]`).setAttribute('selected', '');
  } else {
    field.value = value;
  }
  field.dispatchEvent(new window.Event('input', { bubbles: true }));
}

async function waitFor(check, timeout = 10000) {
  const deadline = Date.now() + timeout;
  while (!check() && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 30));
  }
  assert.ok(check(), [
    select('#account-notice').textContent,
    select('#video-notice').textContent,
    select('#video-list').textContent,
    select('#video-detail').textContent,
  ].join(' | '));
}

select('#video-nav').click();
await waitFor(() => select('#video-detail video'));
assert.equal(select('#video-title').textContent, '手绘片段 <旧记录>');
assert.match(select('#video-detail').textContent, /分镜原稿/);
assert.match(select('#video-detail').textContent, /原字幕/);
assert.match(select('#video-notice').textContent, /1 条视频记录无法读取/);
const url = select('#video-detail video').getAttribute('src');
assert.equal(new URL(url, origin).searchParams.get('projectId'), project);
const range = await fetch(url, { headers: { Range: 'bytes=0-31' } });
assert.equal(range.status, 206);
assert.match(range.headers.get('content-range'), /^bytes 0-31\/\d+$/);
assert.equal(Buffer.from(await range.arrayBuffer()).subarray(4, 8).toString(), 'ftyp');
const legacyId = select('#video-list [aria-current=true]').dataset.videoId;
const legacy = () => fetch(`/api/videos/${legacyId}?projectId=${project}`).then(response => response.json());
const beforeEdit = await legacy();
select('[data-video-settings] input[name="title"]').value = '旧手绘片段设置已保存';
submitSettings();
await waitFor(() => select('#video-title').textContent === '旧手绘片段设置已保存');
const afterEdit = await legacy();
assert.equal(afterEdit.revision, 5);
for (const key of ['shots', 'assets', 'outputs', 'captions']) {
  assert.deepEqual(afterEdit[key], beforeEdit[key]);
}
setShot(select('[data-shot-list] [data-shot-id]'), 'imagePrompt', '修改画面描述');
submitShots();
await waitFor(() => select('[data-shot-form]').dataset.revision === '6');
const updatedShot = await legacy();
assert.equal(updatedShot.shots[0].imagePrompt, '修改画面描述');
assert.equal(updatedShot.audioAssetId, afterEdit.audioAssetId);
assert.deepEqual(updatedShot.captions, afterEdit.captions);
assert.deepEqual(updatedShot.shots[0].drawingParts, afterEdit.shots[0].drawingParts);
assert.deepEqual(updatedShot.shots[0].drawingFrame, afterEdit.shots[0].drawingFrame);

setShot(select('[data-shot-list] [data-shot-id]'), 'narration', '修改已配音的旁白');
submitShots();
await waitFor(() => select('[data-shot-form]').dataset.revision === '7');
const changedNarration = await legacy();
assert.equal(changedNarration.audioAssetId, undefined);
assert.equal(changedNarration.audioScriptSha256, undefined);
assert.equal(changedNarration.shots[0].seconds, undefined);
assert.deepEqual(changedNarration.captions, []);
assert.deepEqual(changedNarration.outputs, afterEdit.outputs);
assert.deepEqual(changedNarration.assets, afterEdit.assets);

const list = document.querySelectorAll('#video-list [data-video-id]');
assert.equal(list.length, 2);
list[1].click();
await waitFor(() => select('#video-title').textContent === '另一条视频');
assert.equal(select('#video-detail video'), null);
select('#conversation-nav').click();
assert.equal(select('#video-page').hidden, true);
select('#video-nav').click();
await waitFor(() => select('#video-title').textContent === '另一条视频');
select('#video-create').click();
await waitFor(() => select('#video-title').textContent === '新建视频');
select('[data-video-settings] input[name="title"]').value = '本人的手绘项目';
submitSettings();
submitSettings();
await waitFor(() => select('#video-notice').textContent.includes('未收到保存确认'));
assert.equal(select('[data-video-settings] input[name="title"]').value, '本人的手绘项目');
submitSettings();
await waitFor(() => select('#video-title').textContent === '本人的手绘项目');
assert.equal(lostCreateReceipt, true);
const created = select('#video-list [aria-current=true]').dataset.videoId;
const record = () => fetch(`/api/videos/${created}?projectId=${project}`).then(response => response.json());
const original = await record();
assert.equal(original.revision, 1);
assert.equal(original.assets.length, 4);
assert.equal(original.referenceAssetIds.length, 3);
assert.equal(original.drawingStyle.preset, 'xili-notes-v1');
assert.deepEqual(original.drawingStyle.hand.nib, [136, 98]);
assert.equal(document.querySelectorAll('#video-list [data-video-id]').length, 3);
select('[data-video-settings] input[name="title"]').value = '手绘设置已修改';
submitSettings();
await waitFor(() => select('#video-title').textContent === '手绘设置已修改');
const updated = await record();
assert.equal(updated.revision, 2);
assert.deepEqual(updated.assets, original.assets);
assert.deepEqual(updated.drawingStyle, original.drawingStyle);
const fixture = new URL('../../../../tools/handdraw-production/examples/skill-share/', import.meta.url);
const voice = await readFile(new URL('voice-full.wav', fixture));
const image = await readFile(new URL('assets/opening-outline.png', fixture));
const subtitle = await readFile(join(process.env.WORKBENCH_TEST_VIDEO_FIXTURE, 'captions.srt'), 'utf8');
const music = Buffer.alloc(44 + 16000 * 2);
music.write('RIFF', 0);
music.writeUInt32LE(music.length - 8, 4);
music.write('WAVEfmt ', 8);
music.writeUInt32LE(16, 16);
music.writeUInt16LE(1, 20);
music.writeUInt16LE(1, 22);
music.writeUInt32LE(16000, 24);
music.writeUInt32LE(32000, 28);
music.writeUInt16LE(2, 32);
music.writeUInt16LE(16, 34);
music.write('data', 36);
music.writeUInt32LE(music.length - 44, 40);
for (let index = 0; index < 16000; index++) {
  music.writeInt16LE(Math.round(400 * Math.sin(index * 2 * Math.PI * 330 / 16000)), 44 + index * 2);
}

async function importFile(endpoint, bytes, name, nextRevision, role) {
  const form = select(`[data-video-import="${endpoint}"]`);
  if (role) form.querySelector(`[name="role"] option[value="${role}"]`).setAttribute('selected', '');
  Object.defineProperty(form.querySelector('[name="file"]'), 'files', { value: [new File([bytes], name)] });
  form.dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
  if (nextRevision) {
    await waitFor(() => select('[data-video-import="assets"]').dataset.revision === String(nextRevision));
    assert.equal(select('#video-notice').textContent, '已保存');
  }
}

await importFile('assets', image, '轮廓.png', 3, 'reference');
await importFile('assets', voice, '旁白.wav', 4, 'voice');
await importFile('assets', music, '配乐.wav', 5, 'music');
await importFile('captions', '\uFEFF' + subtitle.replace(/\n/g, '\r\n'), '字幕.srt', 6);
const imported = await record();
assert.equal(imported.revision, 6);
assert.equal(imported.captions.length, 28);
assert.equal(imported.assets.length, 7);
assert.notEqual(imported.audioAssetId, imported.music.assetId);
for (const [id, data] of [[imported.referenceAssetIds.at(-1), image], [imported.audioAssetId, voice], [imported.music.assetId, music]]) {
  const response = await fetch(`/api/videos/${created}/media/${id}?projectId=${project}`);
  assert.equal(response.status, 200);
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), data);
}
assert.match(select('#video-detail .video-cue').textContent, /\d\.\d{3}–\d+\.\d{3} 秒/);
await importFile('captions', '1\n00:00:00,000 --> 00:00:02,000\n前句\n\n2\n00:00:01,000 --> 00:00:03,000\n重叠', '重叠.srt');
await waitFor(() => select('#video-notice').textContent.includes('重叠'));
assert.deepEqual(await record(), imported);
await importFile('assets', '这不是图片', '坏文件.png', undefined, 'reference');
await waitFor(() => select('#video-notice').textContent.includes('解码'));
assert.deepEqual(await record(), imported);
let pauses = 0;
for (const audio of document.querySelectorAll('#video-detail audio')) audio.pause = () => pauses++;
select('#conversation-nav').click();
assert.equal(pauses, 2);
select('#video-nav').click();
await waitFor(() => select('#video-title').textContent === '手绘设置已修改');
assert.equal(select('[data-video-import="assets"]').dataset.revision, '6');
assert.equal(document.querySelectorAll('#video-detail audio').length, 2);
assert.equal(document.querySelectorAll('#video-detail .video-cue').length, 28);
console.log('真实参考图、旁白、配乐、28 条 SRT 字幕写入与回读通过，非法素材保持旧版本');
select('[data-add-video-shot]').click();
const firstShot = select('[data-shot-list] [data-shot-id]');
setShot(firstShot, 'title', '开场');
setShot(firstShot, 'narration', '手动添加的第一段。');
setShot(firstShot, 'imagePrompt', '用已有图片。');
setShot(firstShot, 'seconds', '9.62');
setShot(firstShot, 'imageAssetId', imported.referenceAssetIds.at(-1));
select('[data-add-video-shot]').click();
const secondShot = document.querySelectorAll('[data-shot-list] [data-shot-id]')[1];
setShot(secondShot, 'narration', '第二段旁白。');
setShot(secondShot, 'imagePrompt', '第二张画面。');
setShot(secondShot, 'seconds', '35.38');
for (const audio of document.querySelectorAll('#video-detail audio')) audio.pause = () => {};
select('#conversation-nav').click();
select('#video-nav').click();
assert.equal(firstShot.querySelector('[name="narration"]').value, '手动添加的第一段。');
submitShots();
await waitFor(() => select('[data-shot-form]').dataset.revision === '7');
const storyboard = await record();
assert.deepEqual(storyboard.shots.map(shot => shot.seconds), [9.62, 35.38]);
assert.equal(storyboard.shots[0].imageAssetId, imported.referenceAssetIds.at(-1));
assert.equal(storyboard.audioAssetId, imported.audioAssetId);
assert.deepEqual(storyboard.captions, imported.captions);
const crossVideo = structuredClone(storyboard.shots);
crossVideo[0].imageAssetId = crypto.randomUUID();
const deniedShot = await fetch(`/api/videos/${created}`, {
  method: 'PATCH', headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ projectId: project, revision: 7, shots: crossVideo }),
});
assert.equal(deniedShot.status, 400);
assert.deepEqual(await record(), storyboard);
console.log('分镜添加、已有画面绑定、时长、草稿切页、旧分层保留及配音失效规则通过');
const outline = storyboard.shots[0].imageAssetId;
const reference = original.referenceAssetIds[0];
const motion = [
  { ...storyboard.shots[0], seconds: 9.62, material: { layout: 'media', body: '原始画面' } },
  { ...storyboard.shots[1], seconds: 14.38, title: '局部聚焦', imageAssetId: reference,
    material: { layout: 'focus', focus: { x: 0.27, y: 0.15, w: 0.42, h: 0.48 }, theme: 'dark' } },
  { ...storyboard.shots[1], id: crypto.randomUUID(), seconds: 21, title: '双图对照',
    imageAssetId: outline, material: { layout: 'compare', compareAssetId: reference } },
];
const preparePreview = await fetch(`/api/videos/${created}`, {
  method: 'PATCH', headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ projectId: project, revision: 7, template: 'material', shots: motion }),
});
assert.equal(preparePreview.status, 200);
const renderAction = (action, revision = 8) => fetch(`/api/videos/${created}/${action}`, {
  method: 'POST', headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ projectId: project, revision }),
});
assert.equal((await renderAction('render')).status, 409);
select('#video-list [aria-current=true]').click();
await waitFor(() => select('[data-video-preview="8"]') && !select('[data-video-preview="8"]').disabled);
select('[data-video-preview]').click();
await waitFor(() => select('#video-notice').textContent.includes('正在生成短样'));
const previewStarted = await record();
assert.equal(previewStarted.jobs.at(-1).state, 'running');
const duplicatePreview = await fetch(`/api/videos/${created}/preview`, {
  method: 'POST', headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ projectId: project, revision: 8 }),
});
assert.equal(duplicatePreview.status, 409);
await waitFor(() => select('#video-detail video') || select('#video-notice').textContent.includes('失败'), 60000);
const material = await record();
assert.equal(material.revision, 8);
assert.equal(material.status, 'preview_ready');
assert.equal(material.jobs.at(-1).state, 'complete');
assert.equal(material.outputs.length, 1);
const videoURL = select('#video-detail video').getAttribute('src');
const downloaded = await fetch(videoURL);
assert.equal(downloaded.status, 200);
const film = Buffer.from(await downloaded.arrayBuffer());
const probeFilm = film => execFileSync(join(process.env.WORKBENCH_TEST_CODEX_RESOURCES, 'bin/ffprobe'), [
  '-v', 'error', '-count_frames', '-show_entries', 'stream=codec_type,width,height,r_frame_rate,nb_read_frames',
  '-show_entries', 'format=duration', '-of', 'json', 'pipe:0',
], { input: film, encoding: 'utf8' });
const probe = probeFilm(film);
const info = JSON.parse(probe);
const visual = info.streams.find(stream => stream.codec_type === 'video');
assert.deepEqual([visual.width, visual.height, visual.r_frame_rate, visual.nb_read_frames], [1920, 1080, '30/1', '720']);
assert.ok(info.streams.some(stream => stream.codec_type === 'audio'));
const reportURL = videoURL.replace('/video?', '/report?');
const report = await fetch(reportURL).then(response => response.json());
assert.equal(report.fullDecode, 'pass');
assert.equal(report.result.duration, 24);
assert.equal(report.audioMix.ducking, 'sidechain');
assert.equal(report.hashes['film.mp4'], createHash('sha256').update(film).digest('hex'));
const subtitleURL = videoURL.replace('/video?', '/subtitles?');
const materialSrt = await fetch(subtitleURL).then(response => response.text());
assert.equal(materialSrt.trim().split(/\n\n+/).length, imported.captions.filter(cue => cue.start < 24).length);
assert.doesNotMatch(materialSrt, /--> 00:00:(?:2[5-9]|[3-9]\d),/);
const sampleFrame = (second, crop) => execFileSync(join(process.env.WORKBENCH_TEST_CODEX_RESOURCES, 'bin/ffmpeg'), [
  '-v', 'error', '-ss', String(second), '-i', report.result.videoPath, '-frames:v', '1',
  '-vf', `crop=${crop},scale=160:35`, '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1',
]);
const changed = (first, second) => first.reduce((total, channel, index) =>
  total + (Math.abs(channel - second[index]) > 20 ? 1 : 0), 0);
const bare = sampleFrame(0, '1680:130:120:940');
const captioned = sampleFrame(0.5, '1680:130:120:940');
assert.ok(changed(bare, captioned) > 100, '中文字幕应在输出画面中可见');
const wide = sampleFrame(9.7, '1680:700:120:180');
const close = sampleFrame(11.3, '1680:700:120:180');
assert.ok(changed(wide, close) > 100, '聚焦区域应随时间变化');
assert.equal((await renderAction('approve', 7)).status, 409);
select('[data-video-approve="8"]').click();
await waitFor(() => select('[data-video-final="8"]') && select('#video-notice').textContent === '短样已确认');
const approved = await record();
assert.equal(approved.status, 'approved');
assert.equal(approved.approval.revision, 8);
assert.equal(approved.approval.fingerprint, material.outputs[0].fingerprint);
select('[data-video-final="8"]').click();
await waitFor(() => select('#video-notice').textContent.includes('正在导出整片'));
assert.equal((await renderAction('render')).status, 409);
await waitFor(() => select('#video-detail video[aria-label="成片"]') || select('#video-notice').textContent.includes('失败'), 60000);
const exported = await record();
assert.equal(exported.status, 'complete');
assert.equal(exported.jobs.at(-1).state, 'complete');
assert.equal(exported.jobs.at(-1).outputKind, 'final');
assert.deepEqual(exported.outputs.map(output => output.kind), ['preview', 'final']);
assert.equal(exported.outputs[1].fingerprint, material.outputs[0].fingerprint);
assert.notEqual(exported.outputs[1].video, material.outputs[0].video);
const outputURL = select('#video-detail video[aria-label="成片"]').getAttribute('src');
const finalFilm = Buffer.from(await (await fetch(outputURL)).arrayBuffer());
const finalProbe = probeFilm(finalFilm);
const finalInfo = JSON.parse(finalProbe);
const videoTrack = finalInfo.streams.find(stream => stream.codec_type === 'video');
assert.deepEqual([videoTrack.width, videoTrack.height, videoTrack.r_frame_rate, videoTrack.nb_read_frames], [1920, 1080, '30/1', '1350']);
assert.ok(finalInfo.streams.some(stream => stream.codec_type === 'audio'));
const exportReport = await fetch(outputURL.replace('/video?', '/report?')).then(response => response.json());
assert.equal(exportReport.fullDecode, 'pass');
assert.equal(exportReport.result.duration, 45);
assert.equal(exportReport.audioMix.ducking, 'sidechain');
assert.equal(exportReport.hashes['film.mp4'], createHash('sha256').update(finalFilm).digest('hex'));
const finalSrt = await fetch(outputURL.replace('/video?', '/subtitles?')).then(response => response.text());
assert.equal(finalSrt, subtitle);
const source = exported.assets.find(asset => asset.id === outline);
const projectRoot = dirname(dirname(dirname(report.result.videoPath)));
const sourcePath = join(projectRoot, source.path);
const originalImage = await readFile(sourcePath);
try {
  await writeFile(sourcePath, Buffer.concat([originalImage, Buffer.from([0])]));
  const denied = await renderAction('render');
  assert.equal(denied.status, 409);
  assert.match((await denied.json()).error, /素材已变化/);
  const stale = await record();
  assert.equal(stale.approval, undefined);
  assert.deepEqual(stale.outputs, exported.outputs);
} finally {
  await writeFile(sourcePath, originalImage);
}
const savedSubtitle = await readFile(report.result.subtitlePath);
try {
  await writeFile(report.result.subtitlePath, Buffer.concat([savedSubtitle, Buffer.from('\n')]));
  assert.equal((await renderAction('approve')).status, 409);
  assert.equal((await record()).approval, undefined);
} finally {
  await writeFile(report.result.subtitlePath, savedSubtitle);
}
if (process.env.WORKBENCH_TEST_VIDEO_PREVIEW_EVIDENCE) {
  const evidence = process.env.WORKBENCH_TEST_VIDEO_PREVIEW_EVIDENCE;
  await mkdir(evidence, { recursive: true });
  await writeFile(join(evidence, 'preview.mp4'), film);
  await writeFile(join(evidence, 'preview-probe.json'), probe);
  await writeFile(join(evidence, 'film.mp4'), finalFilm);
  await writeFile(join(evidence, 'probe.json'), finalProbe);
  await writeFile(join(evidence, 'captions.srt'), finalSrt);
}
console.log('工作台动效短样与整片真实回验通过：24 秒 720 帧短样，45 秒 1350 帧整片，中文烧录字幕、旁白与配乐；输入或短样变更后拒绝旧确认');
console.log('视频页虚拟 DOM + 实际 Rust/WASM 与 HTTP 回验通过');
