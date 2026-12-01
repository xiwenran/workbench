import fs from 'node:fs/promises';
import { constants } from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { ProductWorkspaceError, requestObject, requiredText } from './xiaohongshu-product-workspace.js';

const hash = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex');
const protectedPart = /^(?:\.git|\.ssh|\.aws|\.env.*)$|credentials|secrets|\.(?:key|pem)$/i;
export const officialSource = {
  revision: 'b3983d330fea79c7b72e6b7014803e1830148d2c',
  sha256: 'cb7ac0453720b600c53eb4953296b7bf0103b0f9db9d4e97b10e757348ac1e0a',
};
const officialBlobs: Record<string, string> = {
  'fileupload_tool.py': '5ecbd8aa5ed21bbc9de6d462c78116f2730741d5',
  'openapi_client/__init__.py': '20f9657ce54508a84940589434a9220fd703f325',
  'openapi_client/api/__init__.py': 'cfd60cc20ee986387183f5ae1a03f7ee7d557bc1',
  'openapi_client/api/auth_api.py': '3d1922f68e6989a2c772d39f812ea7125a9f326f',
  'openapi_client/api/fileinfo_api.py': 'dd37e1574e6065cd1c9557f68c0d1d1a2b4d26b8',
  'openapi_client/api/filemanager_api.py': 'e6709ec834da69b077059cafd73321ae6cff2e75',
  'openapi_client/api/fileupload_api.py': 'e641f0b6cb099a71945c27112b7f54b2f5a7ac96',
  'openapi_client/api/multimediafile_api.py': '93e6af2368561fae00803b076a2c3c5a0a688cfd',
  'openapi_client/api/userinfo_api.py': '459107c770117515b6ee78339bb18364ba84675e',
  'openapi_client/api_client.py': '65693365c806f01067eaa9bd88184d8595db3f90',
  'openapi_client/configuration.py': 'ac29d4f4d17f9d0573f3564a23d355d1511f7f5c',
  'openapi_client/exceptions.py': '0cb6a93fe29af9d458a24d510be19bd5316711f5',
  'openapi_client/model/__init__.py': 'cfe32b7849264791bb2e82491f6fab88a1e73564',
  'openapi_client/model/oauth_token_authorization_code_response.py': '7960fe52687bb02fd7ea1a06c8d8693be8b2978f',
  'openapi_client/model/oauth_token_device_code_response.py': '58d5d29b5c1550c8c71fcec6def44e5d02ac9443',
  'openapi_client/model/oauth_token_device_token_response.py': '133d9fc84879bb21d4d25b5cf4d26b01adfd1eba',
  'openapi_client/model/oauth_token_refresh_token_response.py': '96a96178da20dc33ac6272e584aea7147017369d',
  'openapi_client/model/quotaresponse.py': '85e28f1ccfbd35b246ed99410bb77cafbdaef541',
  'openapi_client/model/uinforesponse.py': '7efa07c30218e1f692f63e3af71b92e45a6f3554',
  'openapi_client/model_utils.py': '0226495b44d7c981ff35b8fc576b75f758304abb',
  'openapi_client/rest.py': 'd51fe16eaca0ca735bc3de8dd6dd83b96a92fb9d',
};
function remotePath(value: unknown): string {
  const result = requiredText(value, '网盘路径');
  if (!result.startsWith('/') || result.includes('\\') || result.split('/').some(s => s === '.' || s === '..') || path.posix.normalize(result) !== result) {
    throw new ProductWorkspaceError('网盘路径须为明确的绝对路径。');
  }
  return result;
}
function payload(value: unknown): Record<string, any> {
  const item = requestObject(value);
  if (item.success === false || ['errno', 'error_code'].some(k => item[k] !== undefined && item[k] !== 0)) throw new ProductWorkspaceError('网盘操作未确认成功。');
  return item.data && typeof item.data === 'object' ? requestObject(item.data) : item;
}
export interface RemoteObject { path: string; fsId: string; size: number; md5?: string; directory: boolean }
export interface DirectoryTransport {
  prepare?(): Promise<void>;
  account(): Promise<string>;
  find(remote: string): Promise<RemoteObject | null>;
  mkdir(remote: string): Promise<void>;
  upload(local: string, remoteDirectory: string): Promise<unknown>;
}
export function mcpDirectoryTransport(call: (tool: string, args: Record<string, unknown>) => Promise<unknown>, upload: DirectoryTransport['upload'], prepare?: () => Promise<void>, identityList?: (directory: string, page: number) => Promise<unknown>): DirectoryTransport {
  return {
    prepare,
    async account() {
      const user = payload(await call('user_info', {}));
      if (!/^[0-9]+$/.test(String(user.uk ?? ''))) throw new ProductWorkspaceError('未核实网盘账号。');
      return String(user.uk);
    },
    async find(remote) {
      const dir = path.posix.dirname(remote); const seen = new Set<string>();
      for (let page = 1; page <= 10000; page++) {
        const result = payload(await call('file_list', { dir: encodeURIComponent(dir), page }));
        if (!Array.isArray(result.list)) throw new ProductWorkspaceError('网盘列表结构待核对。');
        const signature = hash(JSON.stringify(result.list.map((v: any) => [v.fsid ?? v.fs_id, v.path])));
        if (result.list.length && seen.has(signature)) throw new ProductWorkspaceError('网盘分页未前进，未把不完整列表当作查无文件。');
        seen.add(signature);
        const matches = result.list.filter((v: any) => v.path === remote);
        if (matches.length > 1) throw new ProductWorkspaceError('网盘目标不唯一。');
        if (matches.length === 1) {
          let item = matches[0]; const fsId = String(item.fsid ?? item.fs_id ?? '');
          if (!/^[0-9]+$/.test(fsId) || !Number.isSafeInteger(Number(item.size)) || Number(item.size) < 0) throw new ProductWorkspaceError('网盘对象身份不完整。');
          if (item.isdir !== 0 && item.isdir !== 1 && identityList) {
            const pages = new Set<string>(); let verified: any;
            for (let index = 1; index <= 10000; index++) {
              const full = payload(await identityList(dir, index));
              if (!Array.isArray(full.list)) throw new ProductWorkspaceError('官方文件身份列表结构待核对。');
              if (!full.list.length) break;
              const signature = hash(JSON.stringify(full.list));
              if (pages.has(signature)) throw new ProductWorkspaceError('官方文件身份分页未前进。');
              pages.add(signature);
              const rows = full.list.filter((v: any) => v.path === remote);
              if (rows.length > 1) throw new ProductWorkspaceError('官方文件身份不唯一。');
              if (rows.length === 1) { verified = rows[0]; break; }
            }
            if (!verified || String(verified.fs_id ?? verified.fsid) !== fsId || Number(verified.size) !== Number(item.size)) throw new ProductWorkspaceError('官方文件身份与原目录回读不符。');
            item = verified;
          }
          if (item.isdir !== 0 && item.isdir !== 1) throw new ProductWorkspaceError('网盘对象缺少明确文件类型，暂不据分类或名称推断。');
          const directory = item.isdir === 1;
          return { path: remote, fsId, size: Number(item.size), md5: item.md5, directory };
        }
        if (result.list.length === 0) return null;
      }
      throw new ProductWorkspaceError('目录分页尚未读完。');
    },
    async mkdir(remote) {
      const result = payload(await call('make_dir', { path: encodeURIComponent(remote), rtype: 0 }));
      if (result.path !== remote) throw new ProductWorkspaceError('创建目录结果待核对。', 'EXTERNAL_RESULT_UNKNOWN');
    },
    upload,
  };
}

// Runtime must be separately installed from the pinned official SDK. No download, shell or token is exposed to the model.
// The official sample retries POST and sets rtype=3. Pin no-rename mode and disable retries in memory.
const bootstrap = String.raw`
import importlib.util, sys
sys.path.insert(0, sys.argv[1])
spec=importlib.util.spec_from_file_location('workbench_official', sys.argv[1]+'/fileupload_tool.py')
module=importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)
module.MAX_RETRIES=1
base=module.openapi_client.Configuration
class OnceConfiguration(base):
    def __init__(self,*args,**kwargs):
        super().__init__(*args,**kwargs)
        self.retries=0
    @property
    def retries(self): return 0
    @retries.setter
    def retries(self,value): pass
module.openapi_client.Configuration=OnceConfiguration
for name in ('xpanfileprecreate','xpanfilecreate'):
    original=getattr(module.fileupload_api.FileuploadApi,name)
    def guarded(self,*args,_original=original,**kwargs):
        kwargs['rtype']=0
        return _original(self,*args,**kwargs)
    setattr(module.fileupload_api.FileuploadApi,name,guarded)
@module.mcp.tool()
def workbench_directory_list(directory: str, page: int = 1) -> dict:
    import json
    from openapi_client.api.fileinfo_api import FileinfoApi
    if not directory.startswith('/') or page < 1 or page > 10000 or not module.access_token:
        return {'errno': -1}
    with module.openapi_client.ApiClient(OnceConfiguration()) as client:
        result=FileinfoApi(client).xpanfilelist(module.access_token, dir=directory, start=str((page-1)*1000), limit=1000, order='name', desc=0, _request_timeout=30)
    if isinstance(result,str): result=json.loads(result)
    if not isinstance(result,dict) or result.get('errno') != 0 or not isinstance(result.get('list'),list):
        return {'errno': -1}
    return {'errno':0,'list':[{key:item[key] for key in ('path','fs_id','size','isdir','md5') if key in item} for item in result['list']]}
module.mcp.run(transport='stdio')
`;
export function officialToolValue(result: any): Record<string, any> {
  if (result?.isError) throw new ProductWorkspaceError('官方工具结果待核对。', 'EXTERNAL_RESULT_UNKNOWN');
  let value = result?.structuredContent;
  if (!value) {
    const texts = result?.content?.filter((item: any) => item.type === 'text' && typeof item.text === 'string');
    if (texts?.length !== 1) throw new ProductWorkspaceError('官方工具响应结构待核对。', 'EXTERNAL_RESULT_UNKNOWN');
    value = JSON.parse(texts[0].text);
  }
  if (value && typeof value === 'object' && Object.keys(value).length === 1 && value.result && typeof value.result === 'object') value = value.result;
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new ProductWorkspaceError('官方工具响应结构待核对。', 'EXTERNAL_RESULT_UNKNOWN');
  return value;
}
export class OfficialNetdiskStdio {
  constructor(private readonly options: { python: string; sourceRoot: string; accessToken(): Promise<string | null> }) {}
  async preflight(): Promise<void> {
    const root = await fs.realpath(this.options.sourceRoot).catch(() => { throw new ProductWorkspaceError('官方本地上传运行资源尚未安装。'); });
    await fs.access(this.options.python).catch(() => { throw new ProductWorkspaceError('官方本地上传的独立Python环境尚未安装。'); });
    if (hash(await fs.readFile(path.join(root, 'fileupload_tool.py'))) !== officialSource.sha256) throw new ProductWorkspaceError('官方上传入口版本不符。');
    for (const [relative, expected] of Object.entries(officialBlobs)) {
      const file = path.join(root, relative), stat = await fs.lstat(file);
      if (!stat.isFile() || stat.isSymbolicLink()) throw new ProductWorkspaceError('官方上传源文件身份不符。');
      const bytes = await fs.readFile(file);
      const actual = createHash('sha1').update(Buffer.from('blob ' + bytes.length + '\0')).update(bytes).digest('hex');
      if (actual !== expected) throw new ProductWorkspaceError('官方上传模块版本不符。');
    }
    const inspect = async (directory: string, relative = ''): Promise<void> => {
      for (const item of await fs.readdir(directory, { withFileTypes: true })) {
        const name = relative ? relative + '/' + item.name : item.name;
        if (name === '.venv') continue;
        if (item.name === '__pycache__' || /\.(?:pyc|so|pyd)$/.test(item.name) || item.isSymbolicLink()) throw new ProductWorkspaceError('官方上传目录含未核验的运行文件。');
        if (item.isDirectory() && name.startsWith('openapi_client')) await inspect(path.join(directory, item.name), name);
        else if (item.name.endsWith('.py') && !Object.hasOwn(officialBlobs, name)) throw new ProductWorkspaceError('官方上传目录含额外Python文件。');
      }
    };
    await inspect(root);
  }
  async upload(local: string, remoteDirectory: string): Promise<unknown> {
    const value = await this.call('upload_file', { local_file_path: local, remote_path: remoteDirectory });
    if (value.status !== 'success') throw new ProductWorkspaceError('上传结果待核对。', 'EXTERNAL_RESULT_UNKNOWN');
    return { status: 'success', remote_path: value.remote_path, fs_id: value.fs_id, size: value.size };
  }
  async list(directory: string, page: number): Promise<unknown> {
    remotePath(directory);
    if (!Number.isInteger(page) || page < 1 || page > 10000) throw new ProductWorkspaceError('官方列表页码无效。');
    return payload(await this.call('workbench_directory_list', { directory, page }));
  }
  private async call(tool: string, args: Record<string, unknown>): Promise<Record<string, any>> {
    await this.preflight();
    const root = await fs.realpath(this.options.sourceRoot).catch(() => { throw new ProductWorkspaceError('官方本地上传运行资源尚未安装。'); });
    if (hash(await fs.readFile(path.join(root, 'fileupload_tool.py'))) !== officialSource.sha256) throw new ProductWorkspaceError('官方上传入口版本不符。');
    const token = await this.options.accessToken();
    if (!token) throw new ProductWorkspaceError('请先保存本次官方网盘上传授权。');
    const env: NodeJS.ProcessEnv = { PATH: process.env.PATH, LANG: 'en_US.UTF-8', PYTHONIOENCODING: 'utf-8', BAIDU_NETDISK_ACCESS_TOKEN: token };
    if (process.env.SystemRoot) env.SystemRoot = process.env.SystemRoot;
    const child = spawn(this.options.python, ['-I', '-B', '-c', bootstrap, root], { env, stdio: ['pipe', 'pipe', 'ignore'], shell: false });
    let next = 0, buffer = '', failed = false;
    const waiting = new Map<number, { resolve(value: any): void; reject(error: Error): void }>();
    const fail = () => { failed = true; for (const entry of waiting.values()) entry.reject(new ProductWorkspaceError('官方本地上传连接中断；先回查网盘结果。', 'EXTERNAL_RESULT_UNKNOWN')); waiting.clear(); };
    child.on('error', fail); child.on('exit', fail); child.stdin.on('error', fail);
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      buffer += chunk;
      if (buffer.length > 1024 * 1024) { fail(); child.kill(); return; }
      for (;;) {
        const position = buffer.indexOf('\n'); if (position < 0) break;
        const line = buffer.slice(0, position); buffer = buffer.slice(position + 1);
        try {
          const message = JSON.parse(line), entry = waiting.get(message.id);
          if (entry) { waiting.delete(message.id); message.error ? entry.reject(new ProductWorkspaceError('官方上传调用未确认成功。', 'EXTERNAL_RESULT_UNKNOWN')) : entry.resolve(message.result); }
        } catch { fail(); child.kill(); return; }
      }
    });
    const rpc = (method: string, params: unknown) => new Promise<any>((resolve, reject) => {
      if (failed) { reject(new ProductWorkspaceError('官方本地上传不可用。')); return; }
      const id = ++next; waiting.set(id, { resolve, reject });
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
    const timer = setTimeout(() => { fail(); child.kill(); }, 1800_000);
    try {
      const hello = await rpc('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'workbench-upload', version: '1' } });
      if (!hello?.serverInfo || !hello.protocolVersion) throw new ProductWorkspaceError('官方上传握手无效。');
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
      const listed = await rpc('tools/list', {});
      if (!Array.isArray(listed?.tools) || listed.tools.filter((entry: any) => entry.name === tool).length !== 1) throw new ProductWorkspaceError('官方本地工具未注册。');
      return officialToolValue(await rpc('tools/call', { name: tool, arguments: args }));
    } catch { throw new ProductWorkspaceError('官方本地上传未确认完成，请先回查网盘。', 'EXTERNAL_RESULT_UNKNOWN'); }
    finally { clearTimeout(timer); child.stdin.end(); child.kill(); }
  }
}

interface Entry { relative: string; directory: boolean; size: number; md5?: string; dev: number; ino: number; mtimeMs: number }
interface Batch {
  id: string; projectId: string; source: string; remote: string; accountId: string; entries: Entry[]; manifestSha256: string;
  status: 'planned' | 'running' | 'needs_reconcile' | 'complete';
  results: Record<string, { status: 'attempted' | 'unknown' | 'verified' | 'conflict'; fsId?: string; path: string }>;
  error?: { message: string; code: string };
}
export class NetdiskDirectoryUpload {
  private readonly active = new Set<string>();
  private readonly tasks = new Map<string, Promise<void>>();
  constructor(private readonly options: { appDataDir: string; getProjectRoot(id: string): Promise<string>; transport: DirectoryTransport }) {}
  private file(id: string) {
    if (!/^[a-f0-9]{32}$/.test(id)) throw new ProductWorkspaceError('上传批次编号无效。');
    return path.join(this.options.appDataDir, 'product-workspace', 'directory-uploads', id + '.json');
  }
  private async save(batch: Batch) {
    const file = this.file(batch.id); await fs.mkdir(path.dirname(file), { recursive: true });
    const temporary = file + '.' + randomUUID() + '.tmp';
    await fs.writeFile(temporary, JSON.stringify(batch), { flag: 'wx', mode: 0o600 }); await fs.rename(temporary, file);
  }
  private view(batch: Batch) {
    return { batchId: batch.id, status: batch.status, manifestSha256: batch.manifestSha256, accountId: batch.accountId,
      sourcePath: batch.source, remoteDirectory: batch.remote, fileCount: batch.entries.filter(e => !e.directory).length,
      directoryCount: batch.entries.filter(e => e.directory).length, totalBytes: batch.entries.reduce((n, e) => n + e.size, 0), results: batch.results, error: batch.error };
  }
  private async stagedFile(batch: Batch, entry: Entry, upload: (file: string) => Promise<unknown>) {
    const local = path.join(batch.source, ...entry.relative.split('/'));
    const handle = await fs.open(local, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    let staging: string | undefined;
    try {
      const before = await handle.stat();
      if (!before.isFile() || before.nlink !== 1 || before.dev !== entry.dev || before.ino !== entry.ino || before.size !== entry.size || before.mtimeMs !== entry.mtimeMs) throw new ProductWorkspaceError('源文件在上传前发生变化。');
      const folder = path.join(this.options.appDataDir, 'product-workspace', 'directory-uploads', 'staging');
      await fs.mkdir(folder, { recursive: true }); staging = await fs.mkdtemp(path.join(folder, batch.id + '-'));
      const file = path.join(staging, path.basename(local));
      const output = await fs.open(file, 'wx', 0o600), md5 = createHash('md5');
      try {
        for await (const block of handle.createReadStream({ autoClose: false })) { md5.update(block); await output.writeFile(block); }
        await output.sync();
      } finally { await output.close(); }
      const after = await handle.stat();
      if (md5.digest('hex') !== entry.md5 || before.size !== after.size || before.mtimeMs !== after.mtimeMs) throw new ProductWorkspaceError('源文件读取期间发生变化。');
      return await upload(file);
    } finally {
      await handle.close();
      // Only the just-created, unique staging directory is removed; source data is never removed.
      if (staging) await fs.rm(staging, { recursive: true });
    }
  }
  private async scan(source: string): Promise<Entry[]> {
    const entries: Entry[] = [];
    const visit = async (file: string, relative: string) => {
      if (file.split(path.sep).some(part => protectedPart.test(part))) throw new ProductWorkspaceError('上传清单包含受保护路径，需先明确资料目录。');
      const stat = await fs.lstat(file);
      if (stat.isSymbolicLink() || !stat.isFile() && !stat.isDirectory() || stat.isFile() && stat.nlink !== 1) throw new ProductWorkspaceError('上传清单包含链接或特殊文件，需先核对。');
      const entry: Entry = { relative, directory: stat.isDirectory(), size: stat.isFile() ? stat.size : 0, dev: stat.dev, ino: stat.ino, mtimeMs: stat.mtimeMs };
      if (stat.isFile()) {
        const handle = await fs.open(file, 'r'); const digest = createHash('md5');
        try { for await (const block of handle.createReadStream()) digest.update(block); } finally { await handle.close(); }
        entry.md5 = digest.digest('hex');
      }
      entries.push(entry);
      if (stat.isDirectory()) for (const name of (await fs.readdir(file)).sort()) await visit(path.join(file, name), relative ? relative + '/' + name : name);
    };
    await visit(source, ''); return entries;
  }
  async execute(input: unknown) {
    const data = requestObject(input), projectId = requiredText(data.projectId, '项目');
    if (data.phase === 'plan') {
      const project = await fs.realpath(await this.options.getProjectRoot(projectId));
      const requested = path.resolve(requiredText(data.sourcePath, '源目录'));
      const source = await fs.realpath(requested);
      if ((await fs.lstat(requested)).isSymbolicLink()) throw new ProductWorkspaceError('源目录包含链接，请明确真实目录。');
      if (source !== project && !source.startsWith(project + path.sep) && (data.confirmed !== true || typeof data.approvedSourceRoot !== 'string' || path.resolve(data.approvedSourceRoot) !== requested)) throw new ProductWorkspaceError('项目外资料须明确确认同一个源根目录。');
      if (!(await fs.lstat(source)).isDirectory()) throw new ProductWorkspaceError('请选择资料文件夹。');
      const entries = await this.scan(source), remote = remotePath(data.remoteDirectory);
      const accountId = await this.options.transport.account();
      if (requiredText(data.accountId, '目标账号') !== accountId) throw new ProductWorkspaceError('目标账号与当前授权账号不符。');
      const id = randomUUID().replaceAll('-', '');
      const manifestSha256 = hash(JSON.stringify({ projectId, source, remote, accountId, entries }));
      const batch: Batch = { id, projectId, source, remote, accountId, entries, manifestSha256, status: 'planned', results: {} };
      await this.save(batch); return this.view(batch);
    }
    const id = requiredText(data.batchId, '批次'), file = this.file(id);
    const stat = await fs.lstat(file);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) throw new ProductWorkspaceError('上传断点无效。');
    const batch: Batch = JSON.parse(await fs.readFile(file, 'utf8'));
    if (batch.id !== id || batch.projectId !== projectId) throw new ProductWorkspaceError('上传批次属于其他项目。');
    if (data.phase === 'status') return batch.status === 'running' && !this.tasks.has(id)
      ? { ...this.view(batch), status: 'needs_reconcile', error: { code: 'PREVIOUS_PROCESS_RESULT_UNKNOWN', message: '上一进程的上传结果待回查。' } } : this.view(batch);
    if (!['run', 'recover'].includes(String(data.phase)) || data.manifestSha256 !== batch.manifestSha256) throw new ProductWorkspaceError('请绑定原上传清单。');
    if (data.phase === 'run' && data.confirmed !== true) throw new ProductWorkspaceError('上传前须确认账号、源目录和目标目录。');
    if (await this.options.transport.account() !== batch.accountId) throw new ProductWorkspaceError('网盘账号已变化。');
    if (this.tasks.has(id)) return this.view(batch);
    const claim = batch.accountId + ':' + batch.remote;
    const overlaps = (other: string) => other.startsWith(batch.accountId + ':') &&
      [other.slice(batch.accountId.length + 1), batch.remote].some((p, i, all) => p === all[1 - i] || p === '/' || all[1 - i]!.startsWith(p + '/'));
    if ([...this.active].some(overlaps)) throw new ProductWorkspaceError('目标目录已有任务执行中。');
    for (const name of await fs.readdir(path.dirname(file))) {
      if (!/^[a-f0-9]{32}\.json$/.test(name) || name === id + '.json') continue;
      const previous: Batch = JSON.parse(await fs.readFile(path.join(path.dirname(file), name), 'utf8'));
      if (['running', 'needs_reconcile'].includes(previous.status) && overlaps(previous.accountId + ':' + previous.remote)) throw new ProductWorkspaceError('重叠目录存在原任务断点，请先回查原批次。');
    }
    // A persisted running state can be the previous process; reconcile it before any further write.
    if (data.phase === 'run' && batch.status !== 'planned') throw new ProductWorkspaceError('已有执行断点，请先只读恢复。');
    if (hash(JSON.stringify({ projectId, source: batch.source, remote: batch.remote, accountId: batch.accountId, entries: batch.entries })) !== batch.manifestSha256) throw new ProductWorkspaceError('上传清单损坏。');
    if (JSON.stringify(await this.scan(batch.source)) !== JSON.stringify(batch.entries)) throw new ProductWorkspaceError('源目录内容已变化，原清单失效。');
    if (data.phase === 'run') await this.options.transport.prepare?.();
    // Re-check after all asynchronous preflight work before reserving the target.
    if ([...this.active].some(overlaps)) throw new ProductWorkspaceError('目标目录已有任务执行中。');
    this.active.add(claim);
    if (data.phase === 'run') { batch.status = 'running'; await this.save(batch); }
    batch.error = undefined;
    const task = this.process(batch, data.phase === 'recover').catch(async error => {
      batch.status = 'needs_reconcile';
      batch.error = { code: error instanceof ProductWorkspaceError ? error.code ?? 'DIRECTORY_UPLOAD_UNCONFIRMED' : 'DIRECTORY_UPLOAD_UNCONFIRMED',
        message: error instanceof ProductWorkspaceError ? error.message : '上传步骤未完成，请核对原批次状态。' };
      await this.save(batch);
    }).finally(() => { this.active.delete(claim); this.tasks.delete(id); });
    this.tasks.set(id, task); return this.view(batch);
  }
  private async process(batch: Batch, readOnly: boolean) {
    for (const entry of batch.entries) {
      const target = entry.relative ? path.posix.join(batch.remote, entry.relative) : batch.remote;
      if (await this.options.transport.account() !== batch.accountId) throw new ProductWorkspaceError('网盘账号发生变化。');
      const previous = batch.results[entry.relative];
      if (target === '/' && entry.directory) { batch.results[entry.relative] = { status: 'verified', path: '/' }; await this.save(batch); continue; }
      const found = await this.options.transport.find(target);
      const same = found && found.directory === entry.directory && (entry.directory || found.size === entry.size && found.md5 === entry.md5);
      if (same) {
        if (previous?.fsId && found.fsId !== previous.fsId) throw new ProductWorkspaceError('原网盘对象编号已变化，请核对保存位置。');
        batch.results[entry.relative] = { status: 'verified', fsId: found.fsId, path: target }; await this.save(batch); continue;
      }
      if (found) { batch.results[entry.relative] = { status: 'conflict', path: target }; throw new ProductWorkspaceError('网盘已有同名不同内容，停止覆盖。'); }
      if (previous) throw new ProductWorkspaceError('原结果待核实，保留断点且不重发。');
      if (readOnly) { batch.status = 'planned'; await this.save(batch); return; }
      batch.results[entry.relative] = { status: 'attempted', path: target }; await this.save(batch);
      try {
        if (entry.directory) await this.options.transport.mkdir(target);
        else {
          await this.stagedFile(batch, entry, local => this.options.transport.upload(local, path.posix.dirname(target)));
        }
        const checked = await this.options.transport.find(target);
        if (!checked || checked.path !== target || checked.directory !== entry.directory || !entry.directory && (checked.size !== entry.size || checked.md5 !== entry.md5)) throw new ProductWorkspaceError('上传后网盘结果待核对。');
        batch.results[entry.relative] = { status: 'verified', fsId: checked.fsId, path: target }; await this.save(batch);
      } catch (error) {
        batch.results[entry.relative] = { status: 'unknown', path: target };
        throw new ProductWorkspaceError(error instanceof ProductWorkspaceError ? error.message : '上传结果未知，请先只读回查。', 'EXTERNAL_RESULT_UNKNOWN');
      }
    }
    batch.status = 'complete'; await this.save(batch);
  }
}
