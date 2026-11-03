import fs from 'node:fs/promises';
import net from 'node:net';
import http from 'node:http';
import path from 'node:path';
import { lstatSync, unlinkSync, type Stats } from 'node:fs';
import { createHash, randomBytes } from 'node:crypto';
import { isNotesCommand, runNotesCommand, type NotesTransfer } from './notes-cli.js';

const maxRequestBytes = 30 * 1024 * 1024;
const maxResponseBytes = 20 * 1024 * 1024;
type Input = Record<string, unknown>;
interface Session { origin: string; token: string }
export interface PublishingCliOptions {
  socketPath: string;
  session(): Session | undefined;
}
const commands = new Set(['context', 'status', 'accounts', 'workspace', 'save-workspace', 'records', 'job', 'register-source', 'upload-start', 'upload-file', 'upload-complete', 'scan', 'validate', 'preview', 'confirm']);
function object(value: unknown): Input {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('发布命令参数须为对象');
  return value as Input;
}
function text(value: unknown, name: string): string {
  if (typeof value !== 'string' || !value.trim() || value.length > 1500 || /[\x00-\x1f]/.test(value)) throw new Error(`${name}无效`);
  return value;
}
function keys(value: Input, allowed: string[]) {
  if (Object.keys(value).some(key => !allowed.includes(key))) throw new Error('发布命令包含未支持的参数');
}
function identifier(value: unknown, name: string) {
  const result = text(value, name);
  if (!/^[a-zA-Z0-9_-]{1,128}$/.test(result)) throw new Error(`${name}无效`);
  return result;
}
export async function publishingCliPath(channel: string, isolationRoot?: string) {
  if (process.platform === 'win32' || !process.getuid) throw new Error('发布命令暂只支持 macOS 和 Linux 本机工作台');
  if (!['production', 'candidate', 'development'].includes(channel)) throw new Error('工作台通道无效');
  if (isolationRoot && channel !== 'candidate') throw new Error('隔离检查连接仅适用于候选通道');
  const suffix = isolationRoot ? `-${createHash('sha256').update(isolationRoot).digest('hex').slice(0, 12)}` : '';
  return path.join(await fs.realpath('/tmp'), `workbench-publish-${process.getuid()}`, `${channel}${suffix}.sock`);
}

function sameFile(a: Stats, b: Stats) { return a.dev === b.dev && a.ino === b.ino; }
function privateEntry(file: string, kind: 'socket' | 'file') {
  const value = lstatSync(file);
  if (!(kind === 'socket' ? value.isSocket() : value.isFile()) || value.uid !== process.getuid!() || (value.mode & 0o077)) throw new Error('发布命令连接类型或权限无效');
  return value;
}
async function endpointIsLive(socketPath: string) {
  return new Promise<boolean>((resolve, reject) => {
    const socket = net.createConnection(socketPath);
    const done = (error?: NodeJS.ErrnoException) => {
      clearTimeout(timer); socket.removeAllListeners(); socket.on('error', () => {}); socket.destroy();
      if (!error) resolve(true);
      else if (['ECONNREFUSED', 'ENOENT'].includes(error.code ?? '')) resolve(false);
      else reject(new Error('无法核实工作台连接是否仍在使用，保留现有连接'));
    };
    const timer = setTimeout(() => done(Object.assign(new Error(), { code: 'ETIMEDOUT' })), 1500);
    socket.once('connect', () => done()); socket.once('error', done);
  });
}

const starting = new Set<string>();
/** The desktop owns Electron's profile-wide instance lock before calling this function. */
export async function startPublishingCli(options: PublishingCliOptions) {
  if (starting.has(options.socketPath)) throw new Error('工作台命令入口正在启动，请稍后重试');
  starting.add(options.socketPath);
  try { return await openPublishingCli(options); }
  finally { starting.delete(options.socketPath); }
}

/** A private, same-user socket. The app keeps its HTTP session; callers never receive it. */
async function openPublishingCli(options: PublishingCliOptions) {
  if (!process.getuid) throw new Error('本机发布连接不支持此系统');
  const dir = path.dirname(options.socketPath);
  await fs.mkdir(dir, { mode: 0o700 }).catch(error => { if (error.code !== 'EEXIST') throw error; });
  const directory = await fs.lstat(dir);
  if (!directory.isDirectory() || directory.isSymbolicLink() || directory.uid !== process.getuid() || (directory.mode & 0o077) || await fs.realpath(dir) !== dir) throw new Error('发布命令目录权限无效');
  const assertDirectory = () => {
    const current = lstatSync(dir);
    if (!sameFile(directory, current) || !current.isDirectory() || current.isSymbolicLink() || current.uid !== process.getuid!() || (current.mode & 0o077)) throw new Error('发布命令目录已变化');
  };
  const sockets = new Set<net.Socket>();
  const requests = new Set<AbortController>();
  let closed = false;
  const operation = async (raw: unknown) => {
    const request = object(raw); keys(request, ['command', 'projectId', 'input', 'confirmed']);
    const command = text(request.command, '命令');
    const making = isNotesCommand(command);
    if (!commands.has(command) && !making) throw new Error('此操作不属于工作台制作或发布命令');
    const input = request.input === undefined ? {} : object(request.input);
    if (request.confirmed !== undefined && typeof request.confirmed !== 'boolean') throw new Error('确认参数无效');
    if (command === 'confirm' && request.confirmed !== true) throw new Error('建档须使用 --confirm，并沿用已审核的 previewId');
    const session = options.session();
    if (closed || !session?.token) throw new Error('工作台发布会话尚未就绪');
    const origin = new URL(session.origin);
    if (origin.protocol !== 'http:' || !['127.0.0.1', 'localhost'].includes(origin.hostname) || origin.origin !== session.origin) throw new Error('工作台服务地址无效');
    const controller = new AbortController(); requests.add(controller);
    const timer = setTimeout(() => controller.abort(), 300_000);
    let confirmationSent = false;
    let makingTaskSent = false;
    const api = async (route: string, body?: unknown, method = body === undefined ? 'GET' : 'POST', transfer?: NotesTransfer) => {
      if (closed || options.session()?.token !== session.token || options.session()?.origin !== session.origin) throw new Error('工作台连接已变化，请重新读取状态');
      // node:http makes a direct loopback request; it never forwards the session through an environment proxy.
      const value = await new Promise<any>((resolve, reject) => {
        const outgoing = http.request(new URL(route, session.origin), { method, signal: controller.signal,
          headers: { 'X-Tuyan-Session': session.token, 'Content-Type': transfer?.upload || Buffer.isBuffer(body) ? 'application/octet-stream' : 'application/json', ...(transfer?.upload ? { 'Content-Length': String(transfer.upload.size) } : {}) } }, response => {
          const chunks: Buffer[] = []; let count = 0;
          response.on('error', reject);
          response.on('data', chunk => { count += chunk.length; if (count > maxResponseBytes) { reject(new Error('工作台返回过大，请缩小查询范围')); response.destroy(); } else chunks.push(chunk); });
          response.on('end', () => {
            try {
              const bytes = Buffer.concat(chunks);
              const result = transfer?.media && response.statusCode === 200 ? { base64: bytes.toString('base64'), contentType: String(response.headers['content-type'] ?? '') } : JSON.parse(bytes.toString('utf8'));
              if (!response.statusCode || response.statusCode < 200 || response.statusCode >= 300) throw Object.assign(new Error(typeof result?.error === 'string' ? result.error : `工作台返回 HTTP ${response.statusCode}`), { knownHttp: Boolean(response.statusCode && response.statusCode >= 400 && response.statusCode < 500 && ![408, 429].includes(response.statusCode)) });
              resolve(result);
            } catch (error) { reject(error); }
          });
        });
        outgoing.on('error', reject);
        if (route === '/api/zhifa/import/confirm') confirmationSent = true;
        if (making && method === 'POST' && /\/rongjing\/(jobs|operations|preview-jobs)$/.test(route)) makingTaskSent = true;
        if (transfer?.upload) {
          const source = transfer.upload.file.createReadStream({ start: 0, end: transfer.upload.size - 1, autoClose: false });
          source.on('error', error => outgoing.destroy(error)); outgoing.on('close', () => { if (!source.readableEnded) source.destroy(); }); source.pipe(outgoing);
        } else outgoing.end(body === undefined ? undefined : Buffer.isBuffer(body) ? body : JSON.stringify(body));
      });
      if (closed || options.session()?.token !== session.token || options.session()?.origin !== session.origin) throw new Error('工作台连接已变化，请重新读取状态');
      return value;
    };
    try {
      let projectId = request.projectId === undefined ? '' : identifier(request.projectId, '项目编号');
      if (command === 'context' || command === 'notes:context' || !projectId) {
        const bootstrap = await api('/api/bootstrap');
        const project = bootstrap.businessWorkspaces?.[making ? 'rongjing' : 'publishing'];
        if (!project?.id) throw new Error(`工作台${making ? '制作' : '发布'}工作区不可用，请在工作台检查业务工作区`);
        if (command === 'context' || command === 'notes:context') { keys(input, []); return { backend: 'workbench', workspace: making ? 'rongjing' : 'publishing', project: { id: project.id, name: project.name }, protocolVersion: 1 }; }
        projectId = identifier(project.id, '发布工作区编号');
      }
      if (making) return await runNotesCommand(command, projectId, input, api, request.confirmed === true);
      const query = new URLSearchParams({ projectId });
      if (['status', 'accounts'].includes(command)) { keys(input, []); return await api(`/api/zhifa/${command}?${query}`); }
      if (command === 'workspace') { keys(input, []); return await api(`/api/zhifa/workspace-state?${query}`); }
      if (command === 'save-workspace') { keys(input, ['expectedRevision', 'state']); return await api('/api/zhifa/workspace-state', { ...input, projectId }, 'PUT'); }
      if (command === 'records') {
        keys(input, ['platform', 'cursor', 'limit', 'status']);
        if (input.platform !== undefined && !['xiaohongshu', 'douyin'].includes(String(input.platform))) throw new Error('发布平台无效');
        if (input.limit !== undefined && (!Number.isInteger(input.limit) || Number(input.limit) < 1 || Number(input.limit) > 80)) throw new Error('每页记录数须为 1 至 80');
        for (const [key, value] of Object.entries(input)) query.set(key, typeof value === 'number' ? String(value) : text(value, key));
        return await api(`/api/zhifa/records?${query}`);
      }
      if (command === 'job') { keys(input, ['jobId']); return await api(`/api/zhifa/import/jobs/${identifier(input.jobId, '任务编号')}?${query}`); }
      if (command === 'upload-file') {
        keys(input, ['uploadId', 'relativePath', 'base64']);
        query.set('uploadId', identifier(input.uploadId, '上传编号'));
        query.set('relativePath', text(input.relativePath, '素材相对路径'));
        if (typeof input.base64 !== 'string' || input.base64.length > 28 * 1024 * 1024 || /[^A-Za-z0-9+/=]/.test(input.base64)) throw new Error('素材内容编码无效');
        const bytes = Buffer.from(input.base64, 'base64');
        if (!bytes.length || bytes.length > 20 * 1024 * 1024 || bytes.toString('base64') !== input.base64) throw new Error('素材内容编码无效或单个素材超过 20 MB');
        return await api(`/api/zhifa/sources/upload?${query}`, bytes, 'PUT');
      }
      const routes: Record<string, [string, string[]]> = {
        'register-source': ['sources', ['relativePath']],
        'upload-start': ['sources/upload-session', ['label']],
        'upload-complete': ['sources/upload/complete', ['uploadId']],
        scan: ['scan', ['sourceIds']], validate: ['schedule/validate', ['schedule', 'allowPartialSchedule', 'confirmation', 'minBatchIntervalMinutes']],
        preview: ['import/preview', ['records']], confirm: ['import/confirm', ['previewId', 'approvalFingerprint']],
      };
      const route = routes[command]; if (!route) throw new Error('发布命令无效');
      keys(input, route[1]);
      return await api(`/api/zhifa/${route[0]}`, { ...input, projectId });
    } catch (error) {
      let message = error instanceof Error ? error.message : '工作台发布请求失败';
      if (makingTaskSent) message = `制作请求未取得可核实结果：${message}。先查询 history 或原预览任务，无法确定时停止，不自动重建任务`;
      if (confirmationSent && !(error as { knownHttp?: boolean }).knownHttp) message = `建档确认结果待核实：${message}。若原批准仍有效，可显式使用原 previewId 再运行 confirm --confirm：已有任务时返回原 jobId，首次请求未到达时可能首次启动建档。取得编号后查 job；任务无进度、工作台重启或预览过期时停止并核对飞书记录，不重新预览或重传`;
      throw new Error(message.replaceAll(session.token, '[会话信息已隐藏]'));
    } finally { clearTimeout(timer); requests.delete(controller); }
  };
  const server = net.createServer({ allowHalfOpen: true }, socket => {
    sockets.add(socket); socket.on('error', () => {}); socket.on('close', () => sockets.delete(socket));
    socket.setTimeout(15_000, () => socket.destroy());
    const chunks: Buffer[] = []; let bytes = 0;
    socket.on('data', chunk => { bytes += chunk.length; if (bytes > maxRequestBytes) socket.destroy(); else chunks.push(chunk); });
    socket.on('end', () => {
      socket.setTimeout(0);
      if (socket.destroyed || bytes > maxRequestBytes) return;
      void Promise.resolve().then(() => operation(JSON.parse(Buffer.concat(chunks).toString('utf8'))))
        .then(value => socket.end(JSON.stringify({ backend: 'workbench', protocolVersion: 1, ok: true, value })), error => socket.end(JSON.stringify({ backend: 'workbench', protocolVersion: 1, ok: false, error: error instanceof Error ? error.message : '工作台发布请求失败' })));
    });
  });
  server.maxConnections = 4;
  // libuv unlinks its bound name on close, even if that name was replaced.
  // Bind a private instance name and publish a hard link; close never owns a replacement at the public name.
  const instancePath = path.join(dir, `.${randomBytes(4).toString('base64url')}`);
  let endpoint: Stats | undefined;
  const removeOwnedEndpoint = () => {
    if (!endpoint) return;
    assertDirectory();
    try { if (sameFile(endpoint, lstatSync(options.socketPath))) { privateEntry(options.socketPath, 'socket'); unlinkSync(options.socketPath); } }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  };
  try {
    assertDirectory();
    let previous: Stats | undefined;
    try { previous = privateEntry(options.socketPath, 'socket'); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    if (previous) {
      if (await endpointIsLive(options.socketPath)) throw new Error('发布命令连接已被占用，请检查其他工作台实例');
      assertDirectory();
      if (!sameFile(previous, privateEntry(options.socketPath, 'socket'))) throw new Error('发布命令连接已变化，保留现有连接');
      unlinkSync(options.socketPath);
    }
    await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(instancePath, () => { server.removeListener('error', reject); resolve(); }); });
    await fs.chmod(instancePath, 0o600);
    endpoint = privateEntry(instancePath, 'socket'); assertDirectory();
    await fs.link(instancePath, options.socketPath);
  } catch (error) {
    closed = true;
    await new Promise<void>(resolve => server.close(() => resolve()));
    throw error;
  }
  server.on('error', () => { closed = true; for (const controller of requests) controller.abort(); });
  let closing: Promise<void> | undefined;
  return { close() {
    return closing ??= (async () => {
      closed = true; for (const controller of requests) controller.abort(); for (const socket of sockets) socket.destroy();
      try { removeOwnedEndpoint(); }
      finally { await new Promise<void>(resolve => server.close(() => resolve())); }
    })();
  } };
}
