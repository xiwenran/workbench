import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {researchInventory,resolveResearchRuntimeBundle,sameResearchFiles} from './runtime-bundle.js';

const digest=(bytes:Uint8Array)=>createHash('sha256').update(bytes).digest('hex');
async function fixture() {
  const resources=await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(),'research-bundle-test-')));
  const root=path.join(resources,'social-research/runtime/darwin-arm64');
  const entries:Record<string,string>={};
  for(const name of ['runtime.mjs','runtime-dependencies.mjs','network-preflight.mjs','isolation.mjs','artifact-audit.mjs','request-contract.mjs','upstream-worker.py'])entries[`browser/${name}`]='fixture';
  entries['browser/upstream-lock.json']='{}';
  entries['browser/python-lock.json']=JSON.stringify({target:'darwin-arm64',python:{version:'3.13.17'},upstreamLockSha256:digest(Buffer.from('{}'))});
  for(const name of ['python/bin/python3','packages/douyin/curl_cffi/__init__.py','packages/xhs/curl_cffi/__init__.py','upstream/DouK-Downloader/src/interface/detail.py','upstream/XHS-Downloader/source/application/app.py'])entries[name]='fixture';
  for(const [name,value] of Object.entries(entries)){await fs.mkdir(path.dirname(path.join(root,name)),{recursive:true});await fs.writeFile(path.join(root,name),value)}
  const manifest={schemaVersion:1,target:'darwin-arm64',pythonVersion:'3.13.17',files:await researchInventory(root)};
  async function save(){const bytes=Buffer.from(JSON.stringify(manifest));await fs.writeFile(path.join(root,'manifest.json'),bytes);return digest(bytes)}
  return {resources,root,manifest,save,pin:await save()};
}
test('固定清单能从相对布局定位两个隔离包，键顺序不影响比较',async()=>{
  const f=await fixture();const result=await resolveResearchRuntimeBundle(f.resources,'darwin','arm64',f.pin);
  assert.equal(result.fileCount,14);assert.equal(result.portablePython.packages.xhs,path.join(f.root,'packages/xhs'));
  assert.equal(sameResearchFiles(f.manifest.files,Object.fromEntries(Object.entries(f.manifest.files).reverse())),true);
});
test('拒绝未登记、错误摘要和不支持的平台',async()=>{
  const f=await fixture();
  await assert.rejects(resolveResearchRuntimeBundle(f.resources,'darwin','arm64','0'.repeat(64)),/已核验版本/);
  await assert.rejects(resolveResearchRuntimeBundle(f.resources,'win32','x64',f.pin),/尚未准备/);
});
test('固定摘要后文件被改动或新增时失败',async()=>{
  const f=await fixture();await fs.writeFile(path.join(f.root,'browser/runtime.mjs'),'changed');
  await assert.rejects(resolveResearchRuntimeBundle(f.resources,'darwin','arm64',f.pin),/与清单不一致/);
  const extra=await fixture();await fs.writeFile(path.join(extra.root,'extra.txt'),'extra');
  await assert.rejects(resolveResearchRuntimeBundle(extra.resources,'darwin','arm64',extra.pin),/与清单不一致/);
});
test('拒绝越界清单和指向外部的实际链接',async()=>{
  const f=await fixture();f.manifest.files['../escape']={kind:'file',sha256:'0'.repeat(64),bytes:0,mode:0o644};
  await assert.rejects(resolveResearchRuntimeBundle(f.resources,'darwin','arm64',await f.save()),{code:'UNSAFE_PATH'});
  const link=await fixture();await fs.writeFile(path.join(link.resources,'outside'),'outside');
  await fs.symlink('../../../outside',path.join(link.root,'escape'));
  await assert.rejects(resolveResearchRuntimeBundle(link.resources,'darwin','arm64',link.pin),/外部链接/);
});
test('清单必要文件缺项与依赖锁不匹配明确失败',async()=>{
  const f=await fixture();delete f.manifest.files['browser/runtime.mjs'];
  await assert.rejects(resolveResearchRuntimeBundle(f.resources,'darwin','arm64',await f.save()),/缺少必要文件/);
  const mismatch=await fixture();await fs.writeFile(path.join(mismatch.root,'browser/upstream-lock.json'),'{"changed":true}');
  mismatch.manifest.files=await researchInventory(mismatch.root,undefined,true);
  await assert.rejects(resolveResearchRuntimeBundle(mismatch.resources,'darwin','arm64',await mismatch.save()),/依赖锁不匹配/);
});
