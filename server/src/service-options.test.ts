import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {localServiceOptionsFromEnvironment} from './service-options.js';

function fixture() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'assistant-binding-')));
  for (const folder of ['app', 'web', 'data', 'projects', 'bundle', 'project']) fs.mkdirSync(path.join(root, folder));
  fs.writeFileSync(path.join(root, 'web/index.html'), '');
  const env = {CONTENT_WORKBENCH_DESKTOP:'1',CONTENT_WORKBENCH_WORKSPACE_ROOT:path.join(root,'app'),CONTENT_WORKBENCH_WEB_ROOT:path.join(root,'web'),CONTENT_WORKBENCH_APP_DATA_DIR:path.join(root,'data'),CONTENT_WORKBENCH_PROJECTS_ROOT:path.join(root,'projects')};
  const file=path.join(root,'data/assistant-preview.json');
  const value={version:1,projectId:'5e6e39cf-7d81-4434-ae0c-ce01d48c39c6',projectPath:path.join(root,'project'),pythonPath:fs.realpathSync(process.execPath),bundleRoot:path.join(root,'bundle'),caller:'owner'};
  return {root,env,file,value,write:()=>fs.writeFileSync(file,JSON.stringify(value))};
}

test('正式绑定无需启动参数，重复启动读取相同项目和固定运行包身份',()=>{
  const f=fixture();f.write();
  const a=localServiceOptionsFromEnvironment(f.env),b=localServiceOptionsFromEnvironment({...f.env});
  assert.deepEqual(a.assistantPreview,b.assistantPreview);
  assert.equal(a.assistantPreviewProjectPath,f.value.projectPath);
  assert.equal(a.assistantPreview!.bindings[0]!.caller,'owner');
  assert.equal(a.assistantPreview!.bindings[0]!.bundleRoot,f.value.bundleRoot);
  assert.equal(a.assistantPreview!.bindings[0]!.entrySha256.length,64);
});

test('坏绑定、未知字段和失效路径明确报错，不回退到演示',()=>{
  const f=fixture();
  const env={...f.env,CONTENT_WORKBENCH_ASSISTANT_PREVIEW_DEMO_ROOT:f.root,CONTENT_WORKBENCH_ASSISTANT_PREVIEW_DEMO_MODE:'production'};
  for(const value of [{...f.value,unexpected:true},{...f.value,bundleRoot:path.join(f.root,'missing')},null]) {
    fs.writeFileSync(f.file,JSON.stringify(value));
    const o=localServiceOptionsFromEnvironment(env);assert.equal(o.assistantPreview,undefined);assert.match(o.assistantPreviewSetupError!,/绑定不可用/);
  }
});

test('绑定文件、目标目录的符号链接均拒绝，包括悬空链接',()=>{
  const f=fixture();fs.symlinkSync(path.join(f.root,'missing'),f.file);
  assert.match(localServiceOptionsFromEnvironment(f.env).assistantPreviewSetupError!,/绑定不可用/);
  const g=fixture();fs.symlinkSync(g.value.bundleRoot,path.join(g.root,'alias'));g.value.bundleRoot=path.join(g.root,'alias');g.write();
  assert.match(localServiceOptionsFromEnvironment(g.env).assistantPreviewSetupError!,/绑定不可用/);
});

test('未绑定维持未启用，浏览器入口不加载桌面绑定',()=>{
  const f=fixture();assert.equal(localServiceOptionsFromEnvironment(f.env).assistantPreview,undefined);f.write();
  assert.equal(localServiceOptionsFromEnvironment({...f.env,CONTENT_WORKBENCH_DESKTOP:'0'}).assistantPreview,undefined);
});
