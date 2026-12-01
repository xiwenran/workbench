import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { BaiduNetdiskUploadService } from "./baidu-netdisk-upload.js";

async function setup(failCreate = false, maliciousHost = false, onPrecreate?: () => Promise<void>) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "baidu-upload-"));
  const project = path.join(root, "project"); await fs.mkdir(project);
  const sourcePath = path.join(project, "资料.bin");
  const bytes = Buffer.alloc(4 * 1024 * 1024 + 5, 7); await fs.writeFile(sourcePath, bytes);
  const calls: { url: URL; body?: RequestInit["body"] }[] = [];
  const token = "synthetic-private-access-token";
  const remotePath = "/apps/测试应用/资料/资料.bin";
  let reconciled = false;
  const service = new BaiduNetdiskUploadService({ appDataDir: path.join(root, "app"), getProjectRoot: async () => project, credentials: { available: async () => true, readAccessToken: async () => token },
    findRemote: async () => reconciled ? { path: remotePath, size: bytes.length, md5: createHash("md5").update(bytes).digest("hex"), fsId: "123" } : null,
    fetch: (async (input, init) => {
      const url = new URL(String(input)); calls.push({ url, body: init?.body });
      assert.equal(init?.redirect, "error"); assert.equal(url.searchParams.get("access_token"), token);
      const method = url.searchParams.get("method");
      let result: object;
      if (method === "precreate") { await onPrecreate?.(); result = { errno: 0, uploadid: "upload-1", block_list: [0, 1] }; }
      else if (method === "locateupload") result = { error_code: 0, servers: [{ server: maliciousHost ? "https://evil.example" : "https://c3.pcs.baidu.com" }] };
      else if (method === "upload") { const blob = (init?.body as FormData).get("file") as Blob; result = { md5: createHash("md5").update(Buffer.from(await blob.arrayBuffer())).digest("hex") }; }
      else if (method === "create") { if (failCreate) throw new Error(token); result = { errno: 0, path: remotePath, fs_id: 123, size: bytes.length }; }
      else throw new Error("unexpected method");
      return new Response(JSON.stringify(result), { status: 200 });
    }) as typeof fetch });
  return { service, root, project, sourcePath, calls, token, reconcile: () => { reconciled = true; }, input: { projectId: "project", sourcePath, remoteDirectory: "/apps/测试应用/资料", confirmed: true } };
}
test('整目录请求不会被旧单文件入口误执行', async () => {
  const f = await setup();
  await assert.rejects(f.service.upload({ ...f.input, mode: 'directory' }), /目录上传服务/);
  assert.equal(f.calls.length, 0);
});
test("official upload performs precreate, dynamic locate, verified 4MB parts, then create with identical manifest", async () => {
  const f = await setup(); const result = await f.service.upload(f.input);
  assert.equal(result.status, "uploaded"); assert.equal(result.fsId, "123");
  assert.deepEqual(f.calls.map(c => c.url.searchParams.get("method")), ["precreate", "locateupload", "upload", "upload", "create"]);
  assert.equal(f.calls[2]!.url.hostname, "c3.pcs.baidu.com");
  const pre = f.calls[0]!.body as URLSearchParams; const create = f.calls[4]!.body as URLSearchParams;
  for (const name of ["path", "size", "block_list", "rtype"]) assert.equal(pre.get(name), create.get(name));
  assert.notEqual(pre.get("rtype"), "3");
  const journals = path.join(f.root, "app/product-workspace/uploads");
  assert.doesNotMatch(await fs.readFile(path.join(journals, (await fs.readdir(journals))[0]!), "utf8"), /synthetic-private/);
});
test("unknown final submission is persisted, concealed and recovered only by readback without another write", async () => {
  const f = await setup(true);
  await assert.rejects(f.service.upload(f.input), error => !String(error).includes(f.token) && /结果未知/.test(String(error)));
  const count = f.calls.length;
  await assert.rejects(f.service.upload(f.input), /暂不重复上传/); assert.equal(f.calls.length, count);
  f.reconcile(); assert.equal((await f.service.upload(f.input)).status, "uploaded"); assert.equal(f.calls.length, count);
});
test("upload refuses unconfirmed writes, off-project files and invalid destinations before network", async () => {
  const f = await setup();
  for (const input of [{ ...f.input, confirmed: false }, { ...f.input, sourcePath: path.join(f.root, "outside") }, { ...f.input, remoteDirectory: "/资料" }, { ...f.input, remoteDirectory: "/apps/测试应用/../其他" }]) await assert.rejects(f.service.upload(input));
  assert.equal(f.calls.length, 0);
});
test("upload rejects a token exfiltration upload host before posting bytes", async () => {
  const f = await setup(false, true);
  await assert.rejects(f.service.upload(f.input), /域名无效/);
  assert.deepEqual(f.calls.map(c => c.url.searchParams.get("method")), ["precreate", "locateupload"]);
});

test("未知提交按网盘目标阻止换来源重试，并承接旧版来源回执", async () => {
  const f = await setup(true);
  await assert.rejects(f.service.upload(f.input), /结果未知/);
  const folder = path.join(f.project, "另一来源"); await fs.mkdir(folder);
  const sourcePath = path.join(folder, path.basename(f.sourcePath)); await fs.writeFile(sourcePath, Buffer.alloc(4 * 1024 * 1024 + 5, 8));
  const journals = path.join(f.root, "app/product-workspace/uploads");
  const current = (await fs.readdir(journals))[0]!;
  const receipt = JSON.parse(await fs.readFile(path.join(journals, current), "utf8"));
  await fs.rename(path.join(journals, current), path.join(journals, `${receipt.key}.json`));
  const count = f.calls.length;
  await assert.rejects(f.service.upload({ ...f.input, sourcePath }), /暂不重复上传/);
  assert.equal(f.calls.length, count);
  f.reconcile();
  await assert.rejects(f.service.upload({ ...f.input, sourcePath }), /上次文件存在/);
  assert.equal((await f.service.upload(f.input)).status, "uploaded");
  assert.equal(f.calls.length, count);
});

test("不同来源同名文件不能同时提交到同一网盘目标，完成后可核对目标", async () => {
  let entered!: () => void, release!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  let count = 0;
  const f = await setup(false, false, async () => { if (++count === 1) { entered(); await gate; } });
  const folder = path.join(f.project, "第二份"); await fs.mkdir(folder);
  const other = path.join(folder, path.basename(f.sourcePath)); await fs.copyFile(f.sourcePath, other);
  const first = f.service.upload(f.input);
  await started;
  try {
    await assert.rejects(f.service.upload({ ...f.input, sourcePath: other }), /网盘目标正在上传/);
  } finally { release(); }
  assert.equal((await first).status, "uploaded");
  assert.equal(f.calls.filter(call => call.url.searchParams.get("method") === "create").length, 1);
});
