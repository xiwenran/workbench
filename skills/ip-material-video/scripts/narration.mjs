import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createHash, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { PERSONAL_TURBO_VOICE } from '../../../packages/core/src/video-minimax-speech.ts';
import { resolveVideoTool } from '../../../packages/core/src/video-runtime.ts';

// Run from this repository: node --import tsx skills/ip-material-video/scripts/narration.mjs …
// Official schema: https://platform.minimax.cn/docs/api-reference/speech-t2a-http
// Word timestamps are milliseconds, relative to the complete audio (not each sentence).
const execute = promisify(execFile);
const hash = value => createHash('sha256').update(value).digest('hex');
const model = 'speech-2.8-turbo';
const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(scriptDir, '../../..');
const defaultState = path.join(os.homedir(), '.config/content-workbench/video-speech');
const presetsPath = path.resolve(scriptDir, '../assets/voice-presets.json');
export const VOICE_PRESETS = JSON.parse(fsSync.readFileSync(presetsPath, 'utf8'));
export const ALLOWED_TEMPOS = VOICE_PRESETS.allowedTempos;
export function resolveVoiceProfile(profileName = VOICE_PRESETS.defaultProfile) {
  const profile = VOICE_PRESETS.profiles?.[profileName];
  if (!profile) throw Error(`未知音色档位：${profileName}（支持：${Object.keys(VOICE_PRESETS.profiles || {}).join(' / ')}）。`);
  return { name: profileName, ...profile };
}
export function buildTempoPitchFilter(tempo, pitchSemitones = 0, sampleRate = 48000) {
  if (!pitchSemitones) return `atempo=${tempo}`;
  const pitchRatio = 2 ** (pitchSemitones / 12);
  const tempoComp = tempo / pitchRatio;
  if (tempoComp < 0.5 || tempoComp > 2.0) throw Error(`变速与变调组合超出单级 atempo 安全范围：tempo=${tempo}, pitch=${pitchSemitones}`);
  return `aresample=${sampleRate},asetrate=${sampleRate}*${pitchRatio.toFixed(6)},aresample=${sampleRate},atempo=${tempoComp.toFixed(6)}`;
}
async function json(file) {
  try {
    const stat = await fs.lstat(file);
    if (!stat.isFile() || stat.isSymbolicLink()) throw Error('受控记录必须是普通文件。');
    return JSON.parse(await fs.readFile(file, 'utf8'));
  } catch (e) { if (e.code === 'ENOENT') return undefined; throw e; }
}
async function directory(file) {
  const absolute = path.resolve(file);
  await fs.mkdir(absolute, { recursive: true, mode: 0o700 });
  if ((await fs.lstat(absolute)).isSymbolicLink() || await fs.realpath(absolute) !== absolute) throw Error('目录不能含符号链接。');
  return absolute;
}
async function writeJson(file, value) {
  const temp = path.join(path.dirname(file), randomUUID() + '.tmp');
  await fs.writeFile(temp, JSON.stringify(value, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
  await fs.rename(temp, file);
}
export const stripPauseTags = value => value.replace(/<#\d+(?:\.\d+)?#>/g, '');
const normalized = value => stripPauseTags(value).normalize('NFKC').replace(/[\p{P}\p{Z}\p{S}\s]/gu, '').toLowerCase();

export function splitLongScriptChunks(text, maxChunkChars = 9000) {
  const clean = String(text ?? '');
  if (!clean.trim()) throw Error('纯稿不能为空。');
  if (clean.length < maxChunkChars) return [clean];
  const paragraphs = clean.split(/\n{2,}/).filter(p => p.trim());
  const chunks = [];
  let cur = '';
  const pushSentencePieces = block => {
    const sents = block.split(/(?<=[。！？!?；;\n])/).filter(Boolean);
    for (const s of sents) {
      if (s.length >= maxChunkChars) throw Error(`单句超过安全分段上限 ${maxChunkChars} 字符，请补充标点换行。`);
      if (cur && cur.length + s.length >= maxChunkChars) {
        chunks.push(cur.trim());
        cur = s;
      } else {
        cur += s;
      }
    }
  };
  for (const para of paragraphs) {
    const candidate = cur ? `${cur}\n\n${para}` : para;
    if (candidate.length < maxChunkChars) {
      cur = candidate;
    } else {
      if (cur) { chunks.push(cur.trim()); cur = ''; }
      if (para.length < maxChunkChars) cur = para;
      else pushSentencePieces(para);
    }
  }
  if (cur.trim()) chunks.push(cur.trim());
  return chunks;
}

export function normalizeWords(subtitle, text, duration, tempo = 1) {
  if (!Number.isFinite(duration) || duration <= 0 || !ALLOWED_TEMPOS.includes(tempo)) throw Error('音轨时长或变速参数无效。');
  const segments = Array.isArray(subtitle) ? subtitle : subtitle?.subtitles;
  if (!Array.isArray(segments) || !segments.length || segments.some(s => !Array.isArray(s.timestamped_words) || !s.timestamped_words.length))
    throw Error('平台未提供真实词级字幕；已停止，不能把句级字幕按字数拆时。');
  let last = 0;
  const words = segments.flatMap(s => s.timestamped_words).map((w, i) => {
    const start = w.time_begin / 1000, end = w.time_end / 1000;
    if (typeof w.word !== 'string' || !w.word.trim() || typeof w.time_begin !== 'number' || typeof w.time_end !== 'number' || !Number.isFinite(start) || !Number.isFinite(end) || start < last - 0.001 || end <= start || end > duration + 0.1)
      throw Error('平台词级时间戳无效或超过实际音轨。');
    last = end;
    return { id: `w${i + 1}`, text: w.word, start: start / tempo, end: end / tempo };
  });
  if (subtitle?.source !== 'local-mlx-whisper' && normalized(words.map(w => w.text).join('')) !== normalized(text))
    throw Error('词级字幕与纯稿不一致，请核对发音归一化；没有补造计时。');
  return words;
}

async function fallbackSubtitleLocal(audioPath, maxDuration) {
  const py = [
    'import glob, json, os, sys, mlx_whisper',
    'os.environ.setdefault("HF_ENDPOINT", "https://hf-mirror.com")',
    'repo = "mlx-community/whisper-large-v3-turbo"',
    'snaps = sorted(glob.glob(os.path.expanduser("~/.cache/huggingface/hub/models--mlx-community--whisper-large-v3-turbo/snapshots/*")))',
    'model_path = next((p for p in reversed(snaps) if os.path.isdir(p) and os.path.exists(os.path.join(p, "config.json"))), repo)',
    'res = mlx_whisper.transcribe(sys.argv[1], path_or_hf_repo=model_path, word_timestamps=True, language="zh")',
    'max_ms = int(round(float(sys.argv[2]) * 1000)) if len(sys.argv) > 2 and sys.argv[2] else None',
    'words, last = [], 0',
    'for seg in res.get("segments", []):',
    '  for w in seg.get("words", []):',
    '    t = (w.get("word") or "").strip()',
    '    if not t: continue',
    '    s = int(round(float(w["start"]) * 1000))',
    '    e = int(round(float(w["end"]) * 1000))',
    '    if max_ms is not None:',
    '      if s >= max_ms: continue',
    '      e = min(e, max_ms)',
    '    if s < last: s = last',
    '    if e <= s: continue',
    '    last = e',
    '    words.append({"word": t, "time_begin": s, "time_end": e})',
    'print(json.dumps({"source": "local-mlx-whisper", "subtitles": [{"timestamped_words": words}]}, ensure_ascii=False))',
  ].join('\n');
  const args = ['-c', py, audioPath, Number.isFinite(maxDuration) ? String(maxDuration) : ''];
  const env = { ...process.env, HF_ENDPOINT: process.env.HF_ENDPOINT || 'https://hf-mirror.com' };
  const { stdout } = await execute('python3', args, { timeout: 300000, maxBuffer: 16 * 1024 * 1024, env });
  return JSON.parse(stdout.trim());
}

async function keychainKey() {
  if (process.platform !== 'darwin') throw Error('当前入口仅连接这台 Mac 的系统钥匙串。');
  try {
    const { stdout } = await execute('/usr/bin/security', ['find-generic-password', '-s', 'com.xili.minimax.voice', '-a', 'default', '-w'], { timeout: 60000, maxBuffer: 65536 });
    if (!stdout.trim()) throw Error();
    return stdout.trim();
  } catch { throw Error('无法读取本人音色连接，请核对系统钥匙串授权。'); }
}
async function requestSpeech(payload, key) {
  const response = await fetch('https://api.minimax.cn/v1/t2a_v2', {
    method: 'POST', redirect: 'error', headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
    body: JSON.stringify(payload), signal: AbortSignal.timeout(300000),
  });
  if (!response.ok) throw Error('平台未确认本次请求。');
  const value = await response.json();
  if (value?.base_resp?.status_code !== 0 || value?.data?.status !== 2 || typeof value.data.audio !== 'string' || !/^(?:[0-9a-f]{2})+$/i.test(value.data.audio) || value.data.audio.length > 100 * 1024 * 1024)
    throw Error('平台未返回完整音频。');
  return { audio: Buffer.from(value.data.audio, 'hex'), subtitleUrl: value.data.subtitle_file, traceId: value.trace_id };
}
async function downloadSubtitle(address) {
  const url = new URL(address);
  if (url.protocol !== 'https:' || url.username || url.password || !/(^|\.)(minimax\.cn|minimax\.io|minimaxi\.com|minimax\.chat)$/.test(url.hostname))
    throw Error('字幕下载地址不属于已核对的平台域名。');
  const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(60000) });
  if (!response.ok) throw Error('字幕下载失败；音频已返回，不能重新请求合成。');
  const data = await response.text();
  if (Buffer.byteLength(data) > 8 * 1024 * 1024) throw Error('字幕文件超过预期大小。');
  return JSON.parse(data);
}
async function mediaTools() {
  const [ffmpeg, ffprobe] = await Promise.all(['ffmpeg', 'ffprobe'].map(n => resolveVideoTool(n, repo)));
  return {
    async duration(file) {
      const { stdout } = await execute(ffprobe, ['-v', 'error', '-show_entries', 'format=duration', '-of', 'json', file], { timeout: 30000 });
      const duration = Number(JSON.parse(stdout).format?.duration);
      if (!Number.isFinite(duration) || duration <= 0) throw Error('实际音轨时长无效。');
      return duration;
    },
    async convert(source, output, tempo, pitchSemitones = 0, sampleRate = 48000) {
      const af = buildTempoPitchFilter(tempo, pitchSemitones, sampleRate);
      await execute(ffmpeg, ['-v', 'error', '-xerror', '-nostdin', '-i', source, '-af', af, '-ar', String(sampleRate), '-ac', '1', '-c:a', 'pcm_s16le', output], { timeout: 120000, maxBuffer: 65536 });
    },
    async concatWavs(inputs, output, sampleRate = 48000) {
      if (!Array.isArray(inputs) || inputs.length < 2) throw Error('concatWavs 至少需要 2 段音频。');
      const inArgs = inputs.flatMap(f => ['-i', f]);
      const filterIn = inputs.map((_, i) => `[${i}:a]`).join('');
      const fc = `${filterIn}concat=n=${inputs.length}:v=0:a=1[out]`;
      await execute(ffmpeg, ['-y', '-v', 'error', '-xerror', '-nostdin', ...inArgs, '-filter_complex', fc, '-map', '[out]', '-ar', String(sampleRate), '-ac', '1', '-c:a', 'pcm_s16le', output], { timeout: 180000, maxBuffer: 65536 });
    },
  };
}

export class Narration {
  // Dependencies are injected only by local tests. CLI always uses the existing production state root.
  constructor(options = {}) {
    this.state = options.stateRoot ?? defaultState;
    this.voice = options.voiceId ?? PERSONAL_TURBO_VOICE;
    this.readKey = options.readKey ?? keychainKey;
    this.request = options.request ?? requestSpeech;
    this.subtitle = options.downloadSubtitle ?? downloadSubtitle;
    this.fallbackSubtitle = options.fallbackSubtitle ?? fallbackSubtitleLocal;
    this.tools = options.mediaTools ?? mediaTools;
  }
  async status() {
    let entries;
    try { entries = await fs.readdir(path.join(this.state, 'runs'), { withFileTypes: true }); }
    catch (e) { if (e.code !== 'ENOENT') throw e; entries = []; }
    const pending = [];
    for (const entry of entries) {
      if (entry.isSymbolicLink()) throw Error('受控配音目录不能是链接。');
      if (!entry.isDirectory()) continue;
      const receipt = await json(path.join(this.state, 'runs', entry.name, 'receipt.json'));
      if (receipt?.voiceId === this.voice && ['unknown', 'request_inflight'].includes(receipt.status)) pending.push({ runId: entry.name, status: receipt.status });
    }
    const activated = await json(path.join(this.state, hash(this.voice) + '.json'));
    return { provider: 'minimax', model, activated: activated?.activated === true && activated.voiceId === this.voice, pending, ready: pending.length === 0 };
  }
  prepare(text, tempoOrOptions) {
    if (typeof text !== 'string' || !text.trim() || text.length >= 10000) throw Error('纯稿不能为空且须少于一万字符；整篇只提交一次。');
    let tempo, pitchSemitones = 0, outputSampleRate = 48000, profile = null;
    if (typeof tempoOrOptions === 'object' && tempoOrOptions !== null) {
      if (tempoOrOptions.profile !== undefined && tempoOrOptions.tempo !== undefined) {
        throw Error('profile 与 tempo 互斥，请仅指定其一。');
      }
      if (tempoOrOptions.profile !== undefined) {
        const preset = resolveVoiceProfile(tempoOrOptions.profile);
        profile = preset.name;
        tempo = preset.tempo;
        pitchSemitones = preset.pitchSemitones ?? 0;
        outputSampleRate = preset.outputSampleRate ?? 48000;
      } else {
        tempo = tempoOrOptions.tempo ?? resolveVoiceProfile().tempo;
        pitchSemitones = tempoOrOptions.pitchSemitones ?? 0;
        outputSampleRate = tempoOrOptions.outputSampleRate ?? (tempo === 1.25 && pitchSemitones === 0 ? 32000 : 48000);
      }
    } else {
      tempo = tempoOrOptions;
      outputSampleRate = tempo === 1.25 ? 32000 : 48000;
    }
    if (!ALLOWED_TEMPOS.includes(tempo)) throw Error(`tempo 只支持 ${ALLOWED_TEMPOS.join(' / ')}。`);
    if (!Number.isFinite(pitchSemitones) || pitchSemitones < -3 || pitchSemitones > 3) throw Error('pitchSemitones 须在 [-3, 3] 范围内。');
    const synthesisKey = hash(JSON.stringify([model, this.voice, text, { speed: 1, vol: 1, pitch: 0, sampleRate: 32000, subtitle: 'word' }]));
    const quotePayload = profile === null && pitchSemitones === 0
      ? [synthesisKey, tempo]
      : [synthesisKey, tempo, pitchSemitones, outputSampleRate, profile ?? 'custom'];
    return { synthesisKey, inputSha256: hash(text), quoteHash: hash(JSON.stringify(quotePayload)), tempo, pitchSemitones, outputSampleRate, profile };
  }
  async cached(key) {
    const root = path.join(this.state, 'full-narration-cache', key);
    const receipt = await json(path.join(root, 'receipt.json'));
    if (!receipt) return undefined;
    if (await fs.realpath(root) !== path.resolve(root)) throw Error('受控缓存不能重定向。');
    const audio = await fs.readFile(path.join(root, 'source.mp3'));
    const subtitle = await fs.readFile(path.join(root, 'subtitle.json'));
    if (receipt.synthesisKey !== key || receipt.audioSha256 !== hash(audio) || receipt.subtitleSha256 !== hash(subtitle)) throw Error('配音缓存摘要不符。');
    return { root, audioPath: path.join(root, 'source.mp3'), subtitle: JSON.parse(subtitle), receipt };
  }
  async quote(text, tempoOrOptions = { profile: VOICE_PRESETS.defaultProfile }) {
    const prepared = this.prepare(text, tempoOrOptions), status = await this.status();
    if (!status.ready) throw Error('已有配音结果未知；先核对原平台记录，禁止重新提交。');
    const cached = !!await this.cached(prepared.synthesisKey);
    const units = [...stripPauseTags(text)].reduce((n, c) => n + (/[\u3400-\u9fff]/u.test(c) ? 2 : c.length), 0);
    const textFeeRmb = cached ? 0 : units * 2 / 10000;
    const firstUseFeeRmb = cached || status.activated ? 0 : 9.9;
    return { ...prepared, provider: 'minimax', model, cached, textFeeRmb, firstUseFeeRmb,
      maxRmb: Math.ceil((textFeeRmb + firstUseFeeRmb) * 100) / 100,
      priceBasis: 'existing-video-minimax-speech-2026-11-01-estimate', priceIsEstimate: true };
  }
  async generate({ text, output, approvedMaxRmb, quoteHash, tempo, profile, pitchSemitones, outputSampleRate }) {
    const prepArg = profile !== undefined
      ? { profile, ...(tempo !== undefined ? { tempo } : {}) }
      : tempo !== undefined
        ? (pitchSemitones !== undefined || outputSampleRate !== undefined ? { tempo, pitchSemitones, outputSampleRate } : tempo)
        : { profile: VOICE_PRESETS.defaultProfile };
    const prepared = this.prepare(text, prepArg);
    if (!Number.isFinite(approvedMaxRmb) || approvedMaxRmb < 0) throw Error('必须明确 approvedMaxRmb。');
    if (quoteHash !== prepared.quoteHash) throw Error('quote-hash 与本次纯稿或声音参数不符，请重新报价。');
    const tools = await this.tools(); // Missing local tools must fail before a billable request.
    const out = path.resolve(output);
    try { await fs.lstat(out); throw Error('输出目录已存在，请使用新目录。'); } catch (e) { if (e.code !== 'ENOENT') throw e; }
    await directory(this.state);
    const lockPath = path.join(this.state, 'full-narration.lock');
    let lock;
    try { lock = await fs.open(lockPath, 'wx', 0o600); } catch (e) { if (e.code === 'EEXIST') throw Error('另一笔整篇配音正在执行或未正常退出；请先核对锁与原任务。'); throw e; }
    let active;
    try {
      const quote = await this.quote(text, prepArg);
      if (approvedMaxRmb < quote.maxRmb) throw Error('批准上限低于估算，首次音色可能包含 9.9 元激活费。');
      await fs.mkdir(out, { recursive: false, mode: 0o700 });
      if (await fs.realpath(out) !== out) throw Error('输出目录不能重定向。');
      let cache = await this.cached(prepared.synthesisKey);
      if (!cache) {
        const key = await this.readKey();
        const root = await directory(path.join(this.state, 'runs', randomUUID()));
        active = { file: path.join(root, 'receipt.json'), value: { voiceId: this.voice, cacheKey: prepared.synthesisKey, status: 'request_inflight', createdAt: new Date().toISOString(), quote } };
        await writeJson(active.file, active.value);
        const payload = { model, text, stream: false, voice_setting: { voice_id: this.voice, speed: 1, vol: 1, pitch: 0 }, audio_setting: { sample_rate: 32000, bitrate: 128000, format: 'mp3', channel: 1 }, output_format: 'hex', aigc_watermark: false, subtitle_enable: true, subtitle_type: 'word' };
        const result = await this.request(payload, key);
        if (!Buffer.isBuffer(result.audio) || !result.audio.length) throw Error('返回音频为空。');
        // Persist received audio before any subtitle or local processing that can fail.
        await fs.writeFile(path.join(root, 'source.mp3'), result.audio, { flag: 'wx', mode: 0o600 });
        await writeJson(path.join(this.state, hash(this.voice) + '.json'), { voiceId: this.voice, activated: true, confirmedAt: new Date().toISOString() });
        active.value.status = 'audio_saved';
        active.value.audioSha256 = hash(result.audio);
        active.value.traceId = result.traceId;
        await writeJson(active.file, active.value);
        const mp3Path = path.join(root, 'source.mp3');
        const duration = await tools.duration(mp3Path);
        let subtitle;
        try {
          subtitle = await this.subtitle(result.subtitleUrl);
          normalizeWords(subtitle, text, duration);
        } catch {
          subtitle = await this.fallbackSubtitle(mp3Path, duration);
          if (subtitle && !Array.isArray(subtitle) && !subtitle.source) subtitle.source = 'local-mlx-whisper';
          normalizeWords(subtitle, text, duration);
        }
        const raw = Buffer.from(JSON.stringify(subtitle));
        await fs.writeFile(path.join(root, 'subtitle.json'), raw, { flag: 'wx', mode: 0o600 });
        const cacheRoot = await directory(path.join(this.state, 'full-narration-cache', prepared.synthesisKey));
        await fs.copyFile(path.join(root, 'source.mp3'), path.join(cacheRoot, 'source.mp3'), fs.constants.COPYFILE_EXCL);
        await fs.copyFile(path.join(root, 'subtitle.json'), path.join(cacheRoot, 'subtitle.json'), fs.constants.COPYFILE_EXCL);
        await writeJson(path.join(cacheRoot, 'receipt.json'), { synthesisKey: prepared.synthesisKey, audioSha256: hash(result.audio), subtitleSha256: hash(raw) });
        active.value.status = 'complete';
        await writeJson(active.file, active.value); active = undefined;
        cache = await this.cached(prepared.synthesisKey);
      }
      const sourceDuration = await tools.duration(cache.audioPath);
      const words = normalizeWords(cache.subtitle, text, sourceDuration, prepared.tempo);
      const audioPath = path.join(out, 'narration.wav');
      await tools.convert(cache.audioPath, audioPath, prepared.tempo, prepared.pitchSemitones, prepared.outputSampleRate);
      const duration = await tools.duration(audioPath);
      if (Math.abs(duration - sourceDuration / prepared.tempo) > 0.15 || words.at(-1).end > duration + 0.1) throw Error('变速后的实际音轨与词级时间不一致。');
      const audio = await fs.readFile(audioPath), wordsRaw = Buffer.from(JSON.stringify(words, null, 2) + '\n');
      await fs.writeFile(path.join(out, 'words.json'), wordsRaw, { flag: 'wx', mode: 0o600 });
      const wordsSource = cache.subtitle?.source === 'local-mlx-whisper' ? 'local-mlx-whisper' : 'official-timestamped_words';
      const receipt = { version: 1, kind: 'ip-material-narration', provider: 'minimax', model,
        profile: prepared.profile, tempo: prepared.tempo, pitchSemitones: prepared.pitchSemitones, outputSampleRate: prepared.outputSampleRate,
        inputSha256: prepared.inputSha256, quoteHash: quote.quoteHash, duration, sourceDuration,
        audio: { path: 'narration.wav', sha256: hash(audio) }, words: { path: 'words.json', sha256: hash(wordsRaw), count: words.length, unit: 'seconds', source: wordsSource },
        quote, approvedMaxRmb, generatedAt: new Date().toISOString() };
      await writeJson(path.join(out, 'receipt.json'), receipt);
      return receipt;
    } catch (e) {
      if (active) {
        if (active.value.status === 'audio_saved') {
          active.value.status = 'subtitle_failed';
          active.value.error = e instanceof Error ? e.message : String(e);
          await writeJson(active.file, active.value);
          throw Error(`音频已成功保存（${path.dirname(active.file)}/source.mp3），但字幕对齐失败（未锁死后续任务，请直接复用已保存音频勿重复扣费）。`);
        }
        active.value.status = 'unknown';
        await writeJson(active.file, active.value);
        throw Error('本笔音频或计时结果待核对，已保留受控记录；没有自动重发或再次扣费。');
      }
      throw Error(e instanceof Error && /[\u3400-\u9fff]/u.test(e.message) ? e.message : '配音未完成，请核对本地文件与受控记录。');
    } finally { await lock.close(); await fs.unlink(lockPath); }
  }
}

export const usage = `node --import tsx skills/ip-material-video/scripts/narration.mjs status
node --import tsx skills/ip-material-video/scripts/narration.mjs quote --text /absolute/script.txt [--profile longform|short|legacy | --tempo 1.08]
node --import tsx skills/ip-material-video/scripts/narration.mjs generate --text /absolute/script.txt --out /absolute/new-narration --quote-hash QUOTE_HASH --approved-max-rmb 4.99 [--profile longform|short|legacy | --tempo 1.08]
档位预设（唯一真源 assets/voice-presets.json）：
  - longform（默认，长视频 B 档）：1.08x + 原音高（48kHz）
  - short（短视频 C 档）：1.12x + 微降 0.5 半音（48kHz，单次滤波无二次拉伸）
  - legacy（历史 A 档）：1.25x + 原音高（32kHz）
同稿在不同档位间切换 100% 复用 1.0x 本地缓存、不重复扣费。支持文稿内嵌 <#0.4#> 停顿标签。
status/quote 不读密钥、不发收费请求。generate 整篇一次请求；已有 unknown 不重发。
首次报价可能含 9.9 元激活费；须按实际 quote.maxRmb 确认上限。价格为现有链路估算。
输出 narration.wav、words.json（平台初稿词级秒数）、receipt.json（音轨/计时摘要）。
重要：排分镜前须运行 build_video.py prep --audio narration.wav --script script.txt --out-dir <目录> 用本机 mlx_whisper 校对真实物理时间轴。
请勿同时在工作台发起本人配音。崩溃遗留锁与 unknown 均需人工核对，不自动清除。`;
async function cli() {
  const [command, ...args] = process.argv.slice(2);
  if (command === '--help' || command === 'help') { console.log(usage); return; }
  const flags = {};
  for (let i = 0; i < args.length; i += 2) {
    if (!['--text', '--out', '--quote-hash', '--approved-max-rmb', '--tempo', '--profile'].includes(args[i]) || !args[i + 1] || flags[args[i]] !== undefined) throw Error('参数缺失、重复或未知。\n' + usage);
    flags[args[i]] = args[i + 1];
  }
  const service = new Narration();
  if (command === 'status' && !args.length) return console.log(JSON.stringify(await service.status(), null, 2));
  if (!['quote', 'generate'].includes(command) || !flags['--text']) throw Error(usage);
  if (flags['--profile'] !== undefined && flags['--tempo'] !== undefined) throw Error('--profile 与 --tempo 互斥，请仅指定其一。\n' + usage);
  const text = await fs.readFile(flags['--text'], 'utf8');
  const mode = flags['--tempo'] !== undefined
    ? Number(flags['--tempo'])
    : { profile: flags['--profile'] ?? VOICE_PRESETS.defaultProfile };
  if (command === 'quote') return console.log(JSON.stringify(await service.quote(text, mode), null, 2));
  if (!flags['--out']) throw Error('必须指定新输出目录。');
  const genArgs = typeof mode === 'number'
    ? { text, tempo: mode, output: flags['--out'], quoteHash: flags['--quote-hash'], approvedMaxRmb: Number(flags['--approved-max-rmb']) }
    : { text, profile: mode.profile, output: flags['--out'], quoteHash: flags['--quote-hash'], approvedMaxRmb: Number(flags['--approved-max-rmb']) };
  const receipt = await service.generate(genArgs);
  console.log(JSON.stringify(receipt, null, 2));
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  cli().catch(() => { console.error('旁白命令失败。请先用 status 核对受控任务；参数与费用请用 --help / quote 核对。'); process.exitCode = 1; });
}
