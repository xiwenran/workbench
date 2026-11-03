import { spawn } from 'node:child_process';
import { access } from 'node:fs/promises';
import path from 'node:path';
import type { Observation } from './research.js';
import type { NativePlatform } from './native.js';
import { publicUrl } from './http.js';

export interface CollectorState {
  available: boolean; platform: NativePlatform; state: string; busy: boolean;
  mode?: 'isolated-visitor'; message?: string;
  capabilities?: { detail: string; profile: string; comments: string; replies: string; pagination: string; monitoring: string };
}
export interface ResearchCollector {
  environment(platform: NativePlatform): Promise<CollectorState>;
  collect(platform: NativePlatform, operation: 'detail' | 'profile', input: string, maxPages: number, signal?: AbortSignal): Promise<Observation>;
}
interface RuntimeOptions { entry: string; upstreamRoot: string; moduleRoot: string; nodeExecutable?: string; portablePython?: { root: string; packages: Record<NativePlatform, string> } }
export class ResearchRuntimeError extends Error {
  constructor(public code: string, message: string, public evidenceDirectory?: string) { super(message); }
}
const messages: Record<string, string> = {
  detail_not_returned: '平台未返回这篇作品的数据，请核对原始分享链接后重试',
  image_list_incomplete: '平台返回的原图列表不完整，本次未使用封面代替',
  video_address_missing: '平台没有返回可下载的视频地址',
  unsupported_media_type: '当前作品的媒体类型暂不支持，未按图片或封面代替',
  research_egress_unverified: '研究网络未通过出口检查，未开始采集',
  daily_egress_unverified: '无法安全核验日用出口，本次采集已在联网前停止',
  research_daily_overlap: '研究出口与日用出口重合，本次采集已停止，请检查研究专用线路',
  research_route_unverified: '无法确认研究专用线路禁止直连，本次采集已停止',
  sensitive_artifact_detected: '检测到敏感网络信息，本次采集已停止，未返回采集内容',
  authenticated_marker_found: '独立访客环境出现需核验的会话标记，已停止采集，个人账号登录状态未核验',
  visitor_identity_unverified: '页面未明确确认为访客，本次采集已停止，未使用未知身份继续读取',
  visitor_session_origin_unverified: '会话来源未匹配当前目标平台，本次采集已停止',
  login_prompt_not_dismissed: '登录提示未能正常关闭，本次采集已停止',
  authenticated_context_detected: '页面明确返回非访客状态，本次采集已停止',
  visitor_artifact_detected: '本次访客数据保存检查未通过，已停止返回结果',
  browser_cleanup_incomplete: '采集进程尚未完整退出，请检查本次任务',
  upstream_timeout: '平台读取超时，本次任务未自动重试',
  worker_no_receipt: '采集进程未返回完整回执，请检查运行环境后重试',
  aborted: '采集已停止，已保存的结果保留',
  python_runtime_mismatch: '采集组件的运行来源不一致，请重新检查组件',
  dependency_manifest_mismatch: '采集组件的依赖与固定版本不一致，请重新检查组件',
  invalid_python_runtime: '采集组件配置不完整，请重新检查组件',
  runtime_unavailable: '独立采集组件尚未就绪，请在设置中检查内容雷达',
  platform_network_restricted: '平台提示当前研究网络存在风险，本次采集已停止；请先检查研究网络后再试',
};

export function collectorTarget(platform: NativePlatform, operation: 'detail' | 'profile', input: string) {
  const match = input.match(/https?:\/\/[^\s<>"「」]+/);
  if (!match) throw new Error('请提供所选平台的原始分享链接');
  const url = publicUrl(match[0].replace(/[。，！？；、）)]+$/u, ''));
  const hosts = platform === 'xhs' ? ['www.xiaohongshu.com', 'xiaohongshu.com', 'xhslink.cn', 'xhslink.com'] : ['www.douyin.com', 'www.iesdouyin.com', 'v.douyin.com'];
  if (!hosts.includes(url.hostname) || url.port) throw new Error('链接与所选平台不一致');
  const short = ['xhslink.cn', 'xhslink.com', 'v.douyin.com'].includes(url.hostname);
  const profile = platform === 'xhs' ? /^\/user\/profile\/[a-f0-9]{24}\/?$/ : /^\/(?:share\/)?user\/MS4wLjAB[A-Za-z0-9_-]+\/?$/;
  const detail = platform === 'xhs' ? /^\/(?:explore|discovery\/item)\/[a-f0-9]{24}\/?$/ : /^\/(?:share\/)?(?:video|note|slides)\/\d{10,25}\/?$/;
  if (operation === 'profile' ? !profile.test(url.pathname) : !short && !detail.test(url.pathname)) throw new Error(operation === 'profile' ? '请提供账号主页链接' : '请提供作品分享链接');
  url.protocol = 'https:';
  return url.href;
}

export function validateCollectorRecord(platform: NativePlatform, operation: 'detail' | 'profile', record: any): Observation {
  if (!record || record.version !== 1 || !['partial', 'blocked'].includes(record.status) ||
      record.kind !== (operation === 'profile' ? 'profile' : 'note') ||
      record.source !== (operation === 'profile' ? `opensource-${platform}` : `${platform}-original-share`) ||
      typeof record.target !== 'string' || !Number.isFinite(Date.parse(record.observedAt)) || typeof record.runId !== 'string' ||
      !record.data || !Array.isArray(record.warnings) || !Array.isArray(record.evidence))
    throw new ResearchRuntimeError('invalid_contract', '采集器返回的数据格式不正确');
  collectorTarget(platform, operation, record.target);
  const identity = platform === 'xhs' ? /^[a-f0-9]{24}$/ : /^\d{10,25}$/;
  if (operation === 'detail' && (!identity.test(record.data.id) || new URL(record.target).pathname.split('/').filter(Boolean).slice(-1)[0] !== record.data.id))
    throw new ResearchRuntimeError('invalid_identity', '采集器返回的作品编号与目标不一致');
  if (operation === 'profile' && (!Array.isArray(record.data.items) || record.data.items.some((item: any) => !item || !identity.test(item.id) || item.identity !== 'platform_response')))
    throw new ResearchRuntimeError('invalid_identity', '账号样本缺少可核验的作品编号');
  return record;
}

/** Complete SDKs run behind a fixed JSON contract and a fresh OS-constrained visitor context. */
export class OpenSourceResearchCollector implements ResearchCollector {
  constructor(private options: RuntimeOptions) {}
  async environment(platform: NativePlatform): Promise<CollectorState> {
    let available = process.platform === 'darwin';
    if (available) try {
      const python = this.options.portablePython;
      await Promise.all([access(this.options.entry), access(path.join(this.options.moduleRoot, 'playwright/package.json')), access(python ? path.join(python.root, 'bin/python3') : path.join(this.options.upstreamRoot, platform === 'xhs' ? 'XHS-Downloader' : 'DouK-Downloader', '.venv/bin/python')), ...(python ? [access(path.join(python.packages[platform], 'curl_cffi/__init__.py'))] : []), access('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome')]);
    } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') available = false; else throw error; }
    return { available, platform, state: available ? 'ready' : 'unavailable', busy: false, mode: 'isolated-visitor',
      message: available ? platform === 'xhs' ? '可读取公开作品链接；主页仅接入页面样本，真实读取尚未通过，完整评论暂不支持。' : '可读取公开作品和部分账号样本，暂不支持完整主页与子评论。' : '独立采集组件尚未就绪，当前平台无法开始采集。',
      capabilities: { detail: 'verified_samples', profile: platform === 'douyin' ? 'partial' : 'unverified', comments: platform === 'douyin' ? 'partial' : 'unimplemented', replies: 'unverified', pagination: 'unverified', monitoring: 'manual_samples' } };
  }
  async collect(platform: NativePlatform, operation: 'detail' | 'profile', input: string, maxPages = 1, signal?: AbortSignal): Promise<Observation> {
    if (![1, 2, 3].includes(maxPages)) throw new Error('读取范围无效');
    const url = collectorTarget(platform, operation, input);
    signal?.throwIfAborted();
    if (!(await this.environment(platform)).available) throw new ResearchRuntimeError('runtime_unavailable', '独立采集组件尚未就绪，请在设置中检查内容雷达');
    signal?.throwIfAborted();
    const child = spawn(this.options.nodeExecutable ?? process.execPath, [this.options.entry], {
      env: { PATH: process.env.PATH, ELECTRON_RUN_AS_NODE: '1' }, stdio: ['pipe', 'pipe', 'pipe']
    });
    let stdout = '', stderrBytes = 0, timedOut = false, tooLarge = false, ready = false, stopRequested = false, readyText = '';
    let startupStop: ReturnType<typeof setTimeout> | undefined;
    let forcedStop: ReturnType<typeof setTimeout> | undefined;
    child.stdin.on('error', () => {});
    const stop = () => {
      stopRequested = true;
      if (ready) {
        child.kill('SIGTERM');
        // The runner has five seconds to stop its child; allow it to write the receipt.
        if (!forcedStop) forcedStop = setTimeout(() => child.kill('SIGKILL'), 8_000);
      }
      else if (!startupStop) startupStop = setTimeout(() => child.kill('SIGKILL'), 10_000);
    };
    child.stdout.on('data', b => { stdout += b; if (stdout.length > 5_000_000) { tooLarge = true; stop(); } });
    child.stderr.on('data', b => {
      stderrBytes += b.length;
      if (!ready) {
        readyText += b.toString();
        if (readyText.includes('collector-runtime-ready\n')) { ready = true; clearTimeout(startupStop); if (stopRequested) stop(); }
        else readyText = readyText.slice(-200);
      }
    });
    signal?.addEventListener('abort', stop, { once: true });
    const timer = setTimeout(() => { timedOut = true; stop(); }, 250_000);
    child.stdin.end(JSON.stringify({ request: { version: 1, platform, operation, url, maxPages }, upstreamRoot: this.options.upstreamRoot, moduleRoot: this.options.moduleRoot,
      ...(this.options.portablePython ? { portablePython: { root: this.options.portablePython.root, packages: this.options.portablePython.packages[platform] } } : {}) }));
    let code: number | null;
    try { code = await new Promise<number | null>((resolve, reject) => { child.once('exit', resolve); child.once('error', reject); }); }
    finally { clearTimeout(timer); clearTimeout(startupStop); clearTimeout(forcedStop); signal?.removeEventListener('abort', stop); }
    let result: any;
    try { result = JSON.parse(stdout); } catch { throw new ResearchRuntimeError(signal?.aborted ? 'stop_unverified' : 'worker_no_receipt', signal?.aborted ? '停止请求已发出，未取得完整退出回执，请先核对任务状态' : messages.worker_no_receipt + (stderrBytes ? '（进程有错误输出）' : '')); }
    if (!result || typeof result !== 'object') throw new ResearchRuntimeError('worker_no_receipt', messages.worker_no_receipt);
    if (result.errorCode === 'browser_cleanup_incomplete') throw new ResearchRuntimeError('browser_cleanup_incomplete', messages.browser_cleanup_incomplete, result.runDirectory);
    if (signal?.aborted || result.status === 'cancelled') {
      if (code === 124 && result.status === 'cancelled' && result.artifactAudit) throw new ResearchRuntimeError('aborted', messages.aborted, result.runDirectory);
      throw new ResearchRuntimeError('stop_unverified', '停止请求已发出，退出状态尚未确认，请先核对本次任务', result.runDirectory);
    }
    if (timedOut || tooLarge) throw new ResearchRuntimeError('upstream_timeout', messages.upstream_timeout, result.runDirectory);
    if (!result || result.version !== 1 || ![0, 3].includes(code ?? -1) || !result.record)
      throw new ResearchRuntimeError(result.errorCode ?? 'runtime_failed', messages[result.errorCode] ?? '平台读取未完成，本次未自动重试', result.runDirectory);
    const record = validateCollectorRecord(platform, operation, result.record);
    record.data.runtimeEvidence = result.runDirectory;
    return record;
  }
}

export function withoutMediaAddresses(record: Observation): Observation {
  if (record.kind !== 'note') return record;
  return { ...record, data: { ...record.data, imageCount: Array.isArray(record.data.images) ? record.data.images.length : 0,
    images: [], video: record.data.video ? { available: true } : null } };
}
