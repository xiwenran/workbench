import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { RongjingWorker, confinedFile, imageDimensions, resolveRongjingWorkerOptions } from "./rongjing-worker.js";
import { WorkbenchService } from "./workbench-service.js";

test("安装版冻结入口缺失时不可用，不回退开发路径；冻结程序直接接收协议参数", async () => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "tuyan-rongjing-frozen-")));
  const env = { TUYAN_RONGJING_EXECUTABLE: process.execPath };
  assert.equal(await resolveRongjingWorkerOptions(root, path.join(root, "data"), env, "darwin", "arm64"), undefined);
  const executable = path.join(root, "rongjing/darwin-arm64/tuyan-rongjing-worker");
  await fs.mkdir(path.dirname(executable), { recursive: true });
  await fs.writeFile(executable, `#!${process.execPath}\nconst fs=require('node:fs');const a=process.argv;fs.writeFileSync(a[a.indexOf('--result')+1],JSON.stringify({protocol:'tuyan-rongjing/1',request_id:a[a.indexOf('--request-id')+1],command:'list-templates',ok:true,exit_code:0,data:{templates:[]}}));`, { mode: 0o755 });
  const options = await resolveRongjingWorkerOptions(root, path.join(root, "data"), env, "darwin", "arm64");
  assert.equal(options?.executable, executable);
  assert.deepEqual(await new RongjingWorker(options!).run("list-templates", []), { templates: [] });
});

test("受控文件拒绝越界和符号链接，图片拒绝非图片内容", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "tuyan-rongjing-"));
  const inside = path.join(root, "inside");
  await fs.mkdir(inside);
  const file = path.join(root, "file.png");
  await fs.writeFile(file, "not an image");
  await fs.symlink(file, path.join(inside, "link.png"));
  await assert.rejects(confinedFile(inside, file));
  await assert.rejects(confinedFile(inside, path.join(inside, "link.png")));
  assert.throws(() => imageDimensions(Buffer.from("not an image")));
});

test("worker核对协议身份，超时会结束子进程", async () => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "tuyan-rongjing-worker-")));
  const worker = path.join(root, "fake.cjs");
  await fs.writeFile(worker, `const fs=require('node:fs'); const a=process.argv; fs.writeFileSync(a[a.indexOf('--result')+1], JSON.stringify({protocol:'tuyan-rongjing/1',request_id:'wrong',command:'list-templates',ok:true,exit_code:0,data:{templates:[]}}));`);
  await assert.rejects(new RongjingWorker({ python: process.execPath, worker, dataRoot: path.join(root, "data") }).run("list-templates", []), /校验失败/);
  const stalled = path.join(root, "stalled.cjs");
  await fs.writeFile(stalled, "setInterval(()=>{},1000)");
  await assert.rejects(new RongjingWorker({ python: process.execPath, worker: stalled, dataRoot: path.join(root, "data"), timeoutMs: 30 }).run("list-templates", []), /超时/);
});

test("未配置运行资源时明确不可用，非法产物和背景不进入worker", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "tuyan-rongjing-service-"));
  const unavailable = new WorkbenchService({ appDataDir: path.join(root, "app"), projectsRoot: path.join(root, "projects") });
  const project = await unavailable.createProject({ name: "测试", primaryLanguage: "zh" });
  assert.equal((await unavailable.listRongjingTemplates(project.id)).available, false);
  await unavailable.dispose();
  const service = new WorkbenchService({ appDataDir: path.join(root, "app"), projectsRoot: path.join(root, "projects"), rongjing: { python: process.execPath, worker: path.join(root, "missing.cjs"), dataRoot: path.join(root, "data") } });
  await assert.rejects(service.composeRongjingImage(project.id, { artifactId: "../../outside", imageIndex: 0, templateKey: "x" }), /当前项目/);
  await assert.rejects(service.uploadRongjingBackground(project.id, "data:image/png;base64,bm90LWltYWdl"), /有效/);
  await assert.rejects(service.createRongjingTemplate(project.id, { backgroundId: "../../outside.png", name: "x", points: [], templateType: "screen" }), /信息不完整/);
  await service.dispose();
});

test("worker拒绝回执中的外部输出目录与伪造摘要", async () => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "tuyan-rongjing-result-")));
  const output = path.join(root, "out");
  await fs.mkdir(output);
  const image = path.join(output, "result.png");
  await fs.writeFile(image, Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=", "base64"));
  for (const outside of [true, false]) {
    const worker = path.join(root, `fake-${outside}.cjs`);
    await fs.writeFile(worker, `const fs=require('node:fs');const a=process.argv;fs.writeFileSync(a[a.indexOf('--result')+1],JSON.stringify({protocol:'tuyan-rongjing/1',request_id:a[a.indexOf('--request-id')+1],command:'process',ok:true,exit_code:0,data:{output_dir:${JSON.stringify(outside ? root : output)},artifacts:[{path:${JSON.stringify(image)},width:1,height:1,sha256:'forged'}]}}));`);
    await assert.rejects(new RongjingWorker({ python: process.execPath, worker, dataRoot: path.join(root, "data") }).run("process", ["--output", output]), outside ? /输出目录/ : /内容校验/);
  }
});

test('workspace仅经stdin传单次配置，进度仅接受有限整数事件',async()=>{
  const root=await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(),'tuyan-workspace-protocol-'))),worker=path.join(root,'fixture.cjs');
  await fs.writeFile(worker,`const fs=require('node:fs');const a=process.argv;let input='';process.stdin.on('data',part=>input+=part);process.stdin.on('end',()=>{const value=JSON.parse(input);console.log(JSON.stringify({event:'progress',done:1,total:3}));console.log(JSON.stringify({event:'progress',done:-1,total:3}));fs.writeFileSync(a[a.indexOf('--result')+1],JSON.stringify({protocol:'tuyan-rongjing/1',request_id:a[a.indexOf('--request-id')+1],command:'workspace',ok:true,exit_code:0,data:{received:value.fixture===true,argvHasFixture:a.includes('private-fixture'),payload:JSON.parse(fs.readFileSync(a[a.indexOf('--payload')+1],'utf8'))}}));});`);
  const events:number[][]=[];
  const result=await new RongjingWorker({python:process.execPath,worker,dataRoot:path.join(root,'data')}).run('workspace',['--action','fixture','--output',path.join(root,'out')],undefined,{payload:{kind:'fixture'},secrets:{fixture:true,value:'private-fixture'},onProgress:(done,total)=>events.push([done,total])});
  assert.equal(result.received,true);assert.equal(result.argvHasFixture,false);assert.deepEqual(result.payload,{kind:'fixture'});assert.deepEqual(events,[[1,3]]);
});
