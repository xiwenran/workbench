import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { NetdiskDirectoryUpload, OfficialNetdiskStdio, officialToolValue, mcpDirectoryTransport, type RemoteObject } from './baidu-netdisk-stdio-upload.js';

async function fixture() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'netdisk-directory-'));
  const source = path.join(root, 'project', '资料'); await fs.mkdir(path.join(source, '空目录'), { recursive: true });
  await fs.mkdir(path.join(source, '课件')); await fs.writeFile(path.join(source, '课件', '语文.pptx'), 'file-one');
  await fs.writeFile(path.join(source, '说明.txt'), 'file-two');
  const objects = new Map<string, RemoteObject>();
  let account = '123', writes = 0, loseResponse = false;
  const service = new NetdiskDirectoryUpload({ appDataDir: path.join(root, 'app'), getProjectRoot: async () => path.join(root, 'project'), transport: {
    account: async () => account,
    find: async remote => objects.get(remote) ?? null,
    mkdir: async remote => { writes++; objects.set(remote, { path: remote, fsId: String(writes), directory: true, size: 0 }); },
    upload: async (local, remoteDirectory) => {
      writes++; const bytes = await fs.readFile(local), remote = path.posix.join(remoteDirectory, path.basename(local));
      objects.set(remote, { path: remote, fsId: String(writes), directory: false, size: bytes.length, md5: createHash('md5').update(bytes).digest('hex') });
      if (loseResponse) { loseResponse = false; throw new Error('synthetic-private-error'); }
      return { status: 'success' };
    },
  } });
  const input = { projectId: 'project', sourcePath: source, remoteDirectory: '/小学教师资料/本批', accountId: account };
  const plan = () => service.execute({ ...input, phase: 'plan' });
  const finish = async (batchId: string) => {
    for (let i = 0; i < 100; i++) {
      await new Promise(resolve => setTimeout(resolve, 5));
      const state = await service.execute({ projectId: 'project', phase: 'status', batchId });
      if (state.status !== 'running') return state;
    }
    throw new Error('background task did not settle');
  };
  return { root, source, service, objects, input, plan, finish, writes: () => writes,
    switchAccount: () => { account = '999'; }, loseResponse: () => { loseResponse = true; } };
}
test('目录清单保留层级与空目录，后台上传后逐项回查', async () => {
  const f = await fixture(); const plan = await f.plan();
  assert.equal(plan.fileCount, 2); assert.equal(plan.directoryCount, 3); assert.equal(f.writes(), 0);
  await f.service.execute({ projectId: 'project', phase: 'run', batchId: plan.batchId, manifestSha256: plan.manifestSha256, confirmed: true });
  const done = await f.finish(plan.batchId);
  assert.equal(done.status, 'complete'); assert.equal(Object.keys(done.results).length, 5);
  assert(f.objects.has('/小学教师资料/本批/课件/语文.pptx'));
  assert(f.objects.get('/小学教师资料/本批/空目录')?.directory);
});
test('未确认、账号变化或清单变化时不开始上传', async () => {
  const f = await fixture(); const plan = await f.plan();
  const input = { projectId: 'project', phase: 'run', batchId: plan.batchId, manifestSha256: plan.manifestSha256 };
  await assert.rejects(f.service.execute(input), /确认/);
  await assert.rejects(f.service.execute({ ...input, confirmed: true, manifestSha256: 'bad' }), /清单/);
  f.switchAccount(); await assert.rejects(f.service.execute({ ...input, confirmed: true }), /账号/);
  assert.equal(f.writes(), 0);
});
test('同名不同内容停止，原文件保持原样', async () => {
  const f = await fixture(); const plan = await f.plan();
  f.objects.set('/小学教师资料/本批', { path: '/小学教师资料/本批', fsId: '1', directory: true, size: 0 });
  f.objects.set('/小学教师资料/本批/空目录', { path: '/小学教师资料/本批/空目录', fsId: '2', directory: true, size: 0 });
  const conflict = { path: '/小学教师资料/本批/课件', fsId: '3', directory: false, size: 123, md5: 'different' };
  f.objects.set(conflict.path, conflict);
  await f.service.execute({ projectId: 'project', phase: 'run', batchId: plan.batchId, manifestSha256: plan.manifestSha256, confirmed: true });
  const done = await f.finish(plan.batchId); assert.equal(done.status, 'needs_reconcile');
  assert.deepEqual(f.objects.get(conflict.path), conflict);
});
test('响应丢失后先只读恢复，接续仅上传尚未尝试的文件', async () => {
  const f = await fixture(); const plan = await f.plan(); f.loseResponse();
  const input = { projectId: 'project', batchId: plan.batchId, manifestSha256: plan.manifestSha256 };
  await f.service.execute({ ...input, phase: 'run', confirmed: true });
  assert.equal((await f.finish(plan.batchId)).status, 'needs_reconcile');
  const count = f.writes();
  await assert.rejects(f.service.execute({ ...input, phase: 'run', confirmed: true }), /断点/);
  await f.service.execute({ ...input, phase: 'recover' });
  // 恢复阶段先只读核对原来结果，可能将剩余未尝试项恢复为 planned。
  await new Promise(resolve => setTimeout(resolve, 50));
  const recovered = await f.service.execute({ projectId: 'project', phase: 'status', batchId: plan.batchId });
  assert.equal(f.writes(), count); assert(['planned', 'complete'].includes(recovered.status));
  if (recovered.status === 'planned') {
    await f.service.execute({ ...input, phase: 'run', confirmed: true });
    assert.equal((await f.finish(plan.batchId)).status, 'complete');
  }
  assert.equal(f.writes(), 5);
});
test('源文件变化、受保护路径和链接在上传前阻断', async () => {
  const f = await fixture(); const plan = await f.plan();
  await fs.writeFile(path.join(f.source, '说明.txt'), 'changed');
  await assert.rejects(f.service.execute({ projectId: 'project', phase: 'run', batchId: plan.batchId, manifestSha256: plan.manifestSha256, confirmed: true }), /内容已变化/);
  await fs.writeFile(path.join(f.source, '.env'), 'synthetic'); await assert.rejects(f.plan(), /受保护/);
  assert.equal(f.writes(), 0);
});
test('跨项目读写隔离，普通项目外源须明确指定同一根目录', async () => {
  const f = await fixture(); const plan = await f.plan();
  await assert.rejects(f.service.execute({ projectId: 'other', phase: 'status', batchId: plan.batchId }), /其他项目/);
  const external = path.join(f.root, 'external'); await fs.mkdir(external);
  await assert.rejects(f.service.execute({ ...f.input, sourcePath: external, phase: 'plan' }), /明确确认/);
});
test('分页须完整前进，返回同一页时保留未知', async () => {
  let calls = 0;
  const transport = mcpDirectoryTransport(async () => { calls++; return { list: [{ fsid: '1', path: '/目标/其他', isdir: 0, size: 1 }] }; }, async () => ({}));
  await assert.rejects(transport.find('/目标/尚未发现'), /分页未前进/); assert.equal(calls, 2);
});
test('官方上传运行资源缺失时不读取凭据', async () => {
  let reads = 0;
  const official = new OfficialNetdiskStdio({ python: 'python3', sourceRoot: '/nonexistent/workbench-netdisk-sdk', accessToken: async () => { reads++; return 'synthetic-private'; } });
  await assert.rejects(official.upload('/unused', '/小学教师资料'), /尚未安装/); assert.equal(reads, 0);
});
test('完全相同文件回读后跳过，保留原远端身份', async () => {
  const f = await fixture(); const plan = await f.plan();
  const remote = '/小学教师资料/本批/说明.txt';
  const original = { path: remote, fsId: '900', directory: false, size: 8, md5: createHash('md5').update('file-two').digest('hex') };
  f.objects.set(remote, original);
  await f.service.execute({ projectId: 'project', phase: 'run', batchId: plan.batchId, manifestSha256: plan.manifestSha256, confirmed: true });
  const done = await f.finish(plan.batchId);
  assert.equal(done.status, 'complete'); assert.equal(f.writes(), 4);
  assert.deepEqual(f.objects.get(remote), original); assert.equal(done.results['说明.txt']?.fsId, '900');
});
test('实际执行bootstrap后两次创建均强制rtype0，官方手工与HTTP重试均关闭', async () => {
  const source = await fs.readFile(new URL('./baidu-netdisk-stdio-upload.ts', import.meta.url), 'utf8');
  const bootstrap = source.match(/const bootstrap = String.raw`([\s\S]*?)`;/)?.[1];
  assert(bootstrap);
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'netdisk-bootstrap-'));
  await fs.writeFile(path.join(root, 'fileupload_tool.py'), `
import types,json
MAX_RETRIES=3
class Configuration:
    def __init__(self): self.retries=3
class FileuploadApi:
    def xpanfileprecreate(self,**kwargs): return kwargs['rtype']
    def xpanfilecreate(self,**kwargs): return kwargs['rtype']
openapi_client=types.SimpleNamespace(Configuration=Configuration)
fileupload_api=types.SimpleNamespace(FileuploadApi=FileuploadApi)
class Server:
    def tool(self): return lambda fn:fn
    def run(self,transport):
        config=openapi_client.Configuration()
        config.retries=MAX_RETRIES
        api=fileupload_api.FileuploadApi()
        print(json.dumps([transport,MAX_RETRIES,config.retries,api.xpanfileprecreate(rtype=3),api.xpanfilecreate(rtype=3)]))
mcp=Server()
`);
  const run = spawnSync('python3', ['-I', '-B', '-c', bootstrap, root], { encoding: 'utf8', timeout: 10_000 });
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(JSON.parse(run.stdout), ['stdio', 1, 0, 0, 0]);
});
test('真实FastMCP的result包装与文本结果均按实际内容解析', () => {
  const value = { status: 'success', fs_id: '11' };
  assert.deepEqual(officialToolValue({ structuredContent: { result: value } }), value);
  assert.deepEqual(officialToolValue({ content: [{ type: 'text', text: JSON.stringify(value) }] }), value);
  assert.throws(() => officialToolValue({ isError: true, structuredContent: value }), /待核对/);
});
test('MCP省略文件类型时由官方SDK原始列表核对相同fsid，不凭分类推断', async () => {
  const remote = '/小学教师资料/空目录';
  const call = async () => ({ data: { list: [{ fsid: '7', path: remote, size: 0, category: 6 }] } });
  const transport = mcpDirectoryTransport(call, async () => ({}), undefined, async () => ({ errno: 0, list: [{ fs_id: 7, path: remote, size: 0, isdir: 1 }] }));
  assert.equal((await transport.find(remote))?.directory, true);
  const mismatch = mcpDirectoryTransport(call, async () => ({}), undefined, async () => ({ errno: 0, list: [{ fs_id: 8, path: remote, size: 0, isdir: 1 }] }));
  await assert.rejects(mismatch.find(remote), /身份与原目录回读不符/);
});
