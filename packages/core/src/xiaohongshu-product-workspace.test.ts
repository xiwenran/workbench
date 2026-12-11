import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { XiaohongshuProductWorkspaceService, type ProductSettingsHooks } from "./xiaohongshu-product-workspace.js";

export const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a5v8AAAAASUVORK5CYII=", "base64");
export async function fixture(settings?: ProductSettingsHooks) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "product-workspace-"));
  const project = path.join(root, "project"); const resources = path.join(root, "resources");
  await fs.mkdir(project);
  const assets = path.join(resources, "skills/xiaohongshu-product-upload/assets/product-marketing"); await fs.mkdir(assets, { recursive: true });
  for (const id of ["blue-orange", "purple-yellow", "teal-coral", "college", "college-panel", "college-note", "editorial"]) await fs.writeFile(path.join(assets, `${id}.png`), png);
  const source = path.join(project, "参考图.png"); await fs.writeFile(source, png);
  const service = new XiaohongshuProductWorkspaceService({ appDataDir: path.join(root, "app"), managedCodexHome: path.join(root, "codex"), resourcesDir: resources, getProjectRoot: async id => { assert.equal(id, "project"); return project; }, settings: settings ?? { read: async () => ({ mcp: { url: "", tokenConfigured: false }, upload: { clientId: "", accessTokenConfigured: false }, qianfan: { bitBrowserUrl: "", windowId: "", shopName: "" }, feishu: { appId: "", appToken: "", productTableId: "", skuTableId: "" }, capabilities: { secretStorage: false } }), update: async () => { throw new Error("unused"); }, setSecret: async () => {}, check: async () => ({ status: "unconfigured", message: "未配置" }) } });
  return { service, root, project, source };
}
test("registered templates preview actual bytes and custom templates persist independently of source", async () => {
  const { service, source, root } = await fixture();
  const workspace = await service.workspace("project");
  assert.equal(workspace.templates.length, 5);
  assert.equal(workspace.templates.find(template => template.id === "editorial")?.name, "黑白杂志");
  assert.deepEqual((await service.preview("editorial")).bytes, png);
  assert.equal(workspace.bindings.drive.path, path.join(root, "codex/skills/baidu-netdisk/SKILL.md"));
  assert.deepEqual((await service.preview("blue-orange")).bytes, png);
  const template = await service.addTemplate({ projectId: "project", name: "新模板", referencePath: source });
  await fs.writeFile(source, "changed");
  assert.deepEqual((await service.preview(template.id)).bytes, png);
  assert.equal((await service.workspace("project")).templates.length, 6);
  await assert.rejects(service.preview("../../outside"));
});
test("会话模板绑定仅解析已登记的当前模板", async () => {
  const { service, project, root } = await fixture();
  const selected = await service.execute("project", "resolve_template", { id: "blue-orange" }) as { name: string; referencePath: string; outputDirectory: string };
  assert.equal(selected.name, "蓝白＋亮橙");
  assert.equal(selected.referencePath, await fs.realpath(path.join(root, "resources/skills/xiaohongshu-product-upload/assets/product-marketing/blue-orange.png")));
  assert.equal(selected.outputDirectory, path.join(await fs.realpath(project), "商品"));
  await assert.rejects(service.execute("project", "resolve_template", { id: "../../outside" }), /所选模板已不存在/);
});
test("同系列模板成组选择并解析全部参考，兼容原单图标识", async () => {
  const { service } = await fixture();
  const group = (await service.workspace("project")).templates.find(value => value.id === "college")!;
  assert.equal(group.name, "蓝黄学院");
  assert.deepEqual(group.images.map(image => image.id), ["college", "college-panel", "college-note"]);
  const selected = await service.execute("project", "resolve_template", { id: "college-panel" }) as { name: string; referencePaths: string[] };
  assert.equal(selected.name, "蓝黄学院");
  assert.equal(selected.referencePaths.length, 3);
  for (const file of selected.referencePaths) assert.deepEqual(await fs.readFile(file), png);
});

test("workspace returns the injected public configuration snapshot path", async () => {
  const f = await fixture(); const configPath = path.join(f.root, "public-settings.json");
  const service = new XiaohongshuProductWorkspaceService({ appDataDir: path.join(f.root, "app"), managedCodexHome: path.join(f.root, "codex"), resourcesDir: path.join(f.root, "resources"), configPath, getProjectRoot: async () => f.project,
    settings: { read: () => f.service.settings(), update: input => f.service.updateSettings(input), setSecret: input => f.service.setSecret(input), check: target => f.service.check({ target }) } });
  assert.equal((await service.workspace("project")).configPath, configPath);
  assert.deepEqual(JSON.parse(await fs.readFile(configPath, "utf8")), await f.service.settings());
});

test("会话分享提交未知时按账号和目标锁定，重试不重复外部写入", async () => {
  const f = await fixture(); let writes = 0;
  const service = new XiaohongshuProductWorkspaceService({ appDataDir: path.join(f.root, "app"), managedCodexHome: path.join(f.root, "codex"), resourcesDir: path.join(f.root, "resources"), getProjectRoot: async () => f.project,
    settings: { read: () => f.service.settings(), update: input => f.service.updateSettings(input), setSecret: input => f.service.setSecret(input), check: target => f.service.check({ target }), mcpCall: async tool => {
      if (tool === "user_info") return { uk: 42 };
      writes++; throw new Error("private-response-must-not-escape");
    } } });
  const input = { tool: "file_sharelink_set", arguments: { fsid_list: "[123]", pwd: "6666", period: 0 }, confirmed: true };
  await assert.rejects(service.execute("project", "mcp_call", { ...input, confirmed: false }));
  const first = await service.execute("project", "mcp_call", input) as { status: string };
  const second = await service.execute("project", "mcp_call", input) as { status: string };
  assert.equal(first.status, "unknown"); assert.equal(second.status, "unknown"); assert.equal(writes, 1);
  const folder = path.join(f.root, "app/product-workspace/share-requests");
  const rows = await fs.readdir(folder); assert.equal(rows.length, 1);
  assert.equal((await fs.readFile(path.join(folder, rows[0]!), "utf8")).includes("private-response"), false);
});
test("templates reject traversal, sibling paths, symlink escapes, protected files and false image extensions", async () => {
  const { service, root, project, source } = await fixture();
  const outside = path.join(root, "outside.png"); await fs.writeFile(outside, png);
  const linked = path.join(project, "linked.png"); await fs.symlink(outside, linked);
  const fake = path.join(project, "fake.png"); await fs.writeFile(fake, "not image");
  const secret = path.join(project, ".env.png"); await fs.writeFile(secret, png);
  for (const referencePath of [outside, "../outside.png", linked, fake, secret]) await assert.rejects(service.addTemplate({ projectId: "project", name: "bad", referencePath }));
  assert.deepEqual(await fs.readFile(source), png);
});
test("batches use unique folders, retain existing outputs and reject output symlink escape", async () => {
  const { service, root, project } = await fixture();
  const first = await service.createBatch({ projectId: "project", productName: "阅读资料" });
  const keep = path.join(first.directories["主图"]!, "keep.png"); await fs.writeFile(keep, png);
  const second = await service.createBatch({ projectId: "project", productName: "阅读资料" });
  assert.notEqual(first.batchDirectory, second.batchDirectory); assert.deepEqual(await fs.readFile(keep), png);
  await assert.rejects(service.createBatch({ projectId: "project", productName: "../outside" }));
  const outside = path.join(root, "outside"); await fs.mkdir(outside);
  await fs.symlink(outside, path.join(project, "商品", "逃逸"));
  await assert.rejects(service.createBatch({ projectId: "project", productName: "逃逸" }));
  assert.deepEqual(await fs.readdir(outside), []);
});

test("分享回查按同一账号与参数登记，存在时恢复链接，不存在时仅允许另行授权的重试", async () => {
  const f = await fixture(); let writes = 0, fail = true, account = 42;
  const service = new XiaohongshuProductWorkspaceService({ appDataDir: path.join(f.root, "app"), managedCodexHome: path.join(f.root, "codex"), resourcesDir: path.join(f.root, "resources"), getProjectRoot: async () => f.project,
    settings: { read: () => f.service.settings(), update: input => f.service.updateSettings(input), setSecret: input => f.service.setSecret(input), check: target => f.service.check({ target }), mcpCall: async tool => {
      if (tool === "user_info") return { uk: account };
      writes++; if (fail) throw new Error("private-response"); return { link: "https://pan.baidu.com/s/new" };
    } } });
  const input = { tool: "file_sharelink_set", arguments: { fsid_list: "[123]", pwd: "6666", period: 0 }, confirmed: true };
  const reconcile = { confirmed: true, outcome: "absent", note: "用户已核对该账号分享列表，确认未创建" };
  await service.execute("project", "mcp_call", input); assert.equal(writes, 1);
  await assert.rejects(service.execute("project", "mcp_call", { ...input, reconcile: { ...reconcile, confirmed: false } }));
  account = 43; await assert.rejects(service.execute("project", "mcp_call", { ...input, reconcile })); account = 42;
  assert.equal((await service.execute("project", "mcp_call", { ...input, reconcile }) as { status: string }).status, "retry_allowed");
  assert.equal(writes, 1);
  await assert.rejects(service.execute("project", "mcp_call", { ...input, confirmed: false })); assert.equal(writes, 1);
  fail = false; await service.execute("project", "mcp_call", input); assert.equal(writes, 2);
  await service.execute("project", "mcp_call", input); assert.equal(writes, 2);
  const other = { ...input, arguments: { ...input.arguments, fsid_list: "[456]" } };
  fail = true; await service.execute("project", "mcp_call", other); assert.equal(writes, 3);
  const existing = { confirmed: true, outcome: "exists", note: "用户已核对资料和分享链接", url: "https://pan.baidu.com/netdisk/share?surl=existing", extractCode: "6666" };
  await assert.rejects(service.execute("project", "mcp_call", { ...other, reconcile: { ...existing, url: "https://evil.test/s/existing" } }));
  await assert.rejects(service.execute("project", "mcp_call", { ...other, reconcile: { ...existing, url: "https://pan.baidu.com:443/netdisk/share?surl=existing" } }));
  await assert.rejects(service.execute("project", "mcp_call", { ...other, reconcile: { ...existing, extractCode: "aB12" } }));
  const recovered = await service.execute("project", "mcp_call", { ...other, reconcile: existing }) as { url: string; extractCode: string };
  assert.equal(recovered.url, "https://pan.baidu.com/s/1existing?pwd=6666");
  assert.deepEqual(await service.execute("project", "mcp_call", other), recovered); assert.equal(writes, 3);
  const legacyDir = path.join(f.root, "app/product-workspace/share-requests");
  for (const name of await fs.readdir(legacyDir)) {
    const file = path.join(legacyDir, name);
    const saved = JSON.parse(await fs.readFile(file, "utf8")) as { status: string; result?: { link?: string } };
    if (saved.status === "responded" && saved.result?.link === "https://pan.baidu.com/s/new?pwd=6666") {
      await fs.writeFile(file, JSON.stringify({ status: "responded", result: { errno: 0, data: { link: "https://pan.baidu.com/netdisk/share?surl=legacyOld", pwd: 6666, period: 0 } } }));
    }
  }
  const reread = await service.execute("project", "mcp_call", input) as { data: { link: string; raw_link: string } };
  assert.equal(reread.data.link, "https://pan.baidu.com/s/1legacyOld?pwd=6666");
  assert.equal(reread.data.raw_link, "https://pan.baidu.com/netdisk/share?surl=legacyOld");
  for (const name of await fs.readdir(legacyDir)) {
    const file = path.join(legacyDir, name);
    const saved = JSON.parse(await fs.readFile(file, "utf8")) as { status: string; result?: { data?: { link?: string } } };
    if (saved.status === "responded" && saved.result?.data?.link === "https://pan.baidu.com/netdisk/share?surl=legacyOld") {
      await fs.writeFile(file, JSON.stringify({ status: "responded", result: { errno: 0, data: { link: "https://pan.baidu.com/netdisk/share?surl=legacyOld", pwd: "6666", period: 7 } } }));
    }
  }
  const mismatch = await service.execute("project", "mcp_call", input) as { status: string };
  assert.equal(mismatch.status, "unknown");
  const reconciledFromInvalid = await service.execute("project", "mcp_call", { ...input, reconcile: existing }) as { status: string; url: string };
  assert.equal(reconciledFromInvalid.status, "recovered");
  assert.equal(reconciledFromInvalid.url, "https://pan.baidu.com/s/1existing?pwd=6666");
  const missingPwd = { tool: "file_sharelink_set", arguments: { fsid_list: "[789]", period: 0 }, confirmed: true };
  fail = true; await service.execute("project", "mcp_call", missingPwd);
  await assert.rejects(service.execute("project", "mcp_call", { ...missingPwd, reconcile: existing }));
  assert.equal(writes, 4);
});

test("新回执提取码或有效期与原请求失配时落盘 unknown 且允许人工回查恢复", async () => {
  const f = await fixture(); let writes = 0;
  const service = new XiaohongshuProductWorkspaceService({ appDataDir: path.join(f.root, "app"), managedCodexHome: path.join(f.root, "codex"), resourcesDir: path.join(f.root, "resources"), getProjectRoot: async () => f.project,
    settings: { read: () => f.service.settings(), update: input => f.service.updateSettings(input), setSecret: input => f.service.setSecret(input), check: target => f.service.check({ target }), mcpCall: async tool => {
      if (tool === "user_info") return { uk: 42 };
      writes++; return { errno: 0, data: { link: "https://pan.baidu.com/s/1wrong?pwd=1234", pwd: "1234", period: 7 } };
    } } });
  const input = { tool: "file_sharelink_set", arguments: { fsid_list: "[999]", pwd: "6666", period: 0 }, confirmed: true };
  const first = await service.execute("project", "mcp_call", input) as { status: string };
  assert.equal(first.status, "unknown");
  const recovered = await service.execute("project", "mcp_call", {
    ...input,
    reconcile: { confirmed: true, outcome: "exists", note: "人工核实实际有效链接", url: "https://pan.baidu.com/netdisk/share?surl=real999", extractCode: "6666" },
  }) as { status: string; url: string };
  assert.equal(recovered.status, "recovered");
  assert.equal(recovered.url, "https://pan.baidu.com/s/1real999?pwd=6666");
  assert.equal(writes, 1);
});

test("正在提交的分享不能被回查登记解锁", async () => {
  const f = await fixture(); let release!: () => void, entered!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const pending = new Promise<void>(resolve => { release = resolve; });
  const service = new XiaohongshuProductWorkspaceService({ appDataDir: path.join(f.root, "app"), managedCodexHome: path.join(f.root, "codex"), resourcesDir: path.join(f.root, "resources"), getProjectRoot: async () => f.project,
    settings: { read: () => f.service.settings(), update: input => f.service.updateSettings(input), setSecret: input => f.service.setSecret(input), check: target => f.service.check({ target }), mcpCall: async tool => {
      if (tool === "user_info") return { uk: 42 };
      entered(); await pending; return { link: "https://pan.baidu.com/s/existing" };
    } } });
  const input = { tool: "file_sharelink_set", arguments: { fsid_list: "[123]" }, confirmed: true };
  const first = service.execute("project", "mcp_call", input); await started;
  try { await assert.rejects(service.execute("project", "mcp_call", { ...input, reconcile: { confirmed: true, outcome: "absent", note: "核对" } }), /正在提交/); }
  finally { release(); await first; }
});

test("自建商品模板删除时移入回收区可找回，内置模板与越界编号拒绝删除", async () => {
  const { service, source, root } = await fixture();
  const template = await service.addTemplate({ projectId: "project", name: "待删模板", referencePath: source });
  await assert.rejects(service.trashTemplate("editorial"), /只能删除自建模板/);
  await assert.rejects(service.trashTemplate("../custom-x"), /只能删除自建模板/);
  assert.deepEqual(await service.trashTemplate(template.id), { trashed: true });
  assert.equal((await service.workspace("project")).templates.some(item => item.id === template.id), false);
  const kept = await fs.readdir(path.join(root, "app/product-workspace/templates/.trash"));
  assert.equal(kept.length, 1); assert.ok(kept[0]!.startsWith(template.id));
  await assert.rejects(service.trashTemplate(template.id), /不存在或已删除/);
});
