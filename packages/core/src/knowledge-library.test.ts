import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { KnowledgeLibrary, KnowledgeLibraryError, KNOWLEDGE_LIMITS } from "./knowledge-library.js";
import type { KnowledgeConnection } from "./knowledge-library.js";

async function fixture() {
  const temp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "tuyan-knowledge-")));
  const root = path.join(temp, "vault"); const appData = path.join(temp, "appData");
  await fs.mkdir(path.join(root, "方案", "子目录"), { recursive: true });
  await fs.mkdir(path.join(root, "其他"));
  await fs.writeFile(path.join(root, "方案", "样本.md"), "# 方案\n本机知识库样本：只读读取。\n");
  await fs.writeFile(path.join(root, "其他", "私有.md"), "不在授权目录");
  return { temp, root, appData, library: new KnowledgeLibrary(appData), connection: { root, allowedDirectories: ["方案"], enabled: true, readonly: true } };
}
const code = (expected: string) => (error: unknown) => error instanceof KnowledgeLibraryError && error.code === expected;

test('正文图片沿原库授权只读读取，拒绝伪装HTML、SVG、越界和外部链接', async () => {
  const f = await fixture(); await f.library.register(f.connection);
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl6hTQAAAAASUVORK5CYII=', 'base64');
  await fs.writeFile(path.join(f.root,'方案/图.png'),png);
  assert.deepEqual(Buffer.from((await f.library.asset('方案/图.png')).data),png);
  await fs.writeFile(path.join(f.root,'方案/伪图.png'),'<script>alert(1)</script>');
  await assert.rejects(f.library.asset('方案/伪图.png'),code('ASSET_INVALID'));
  await assert.rejects(f.library.asset('方案/a.svg'),code('ASSET_TYPE_UNSUPPORTED'));
  await assert.rejects(f.library.asset('其他/a.png'),code('PATH_FORBIDDEN'));
  await fs.symlink(path.join(f.root,'方案/图.png'),path.join(f.root,'方案/链接.png'));
  await assert.rejects(f.library.asset('方案/链接.png'),code('SYMLINK_FORBIDDEN'));
  await fs.writeFile(path.join(f.temp,'库外.png'),png);
  await fs.link(path.join(f.temp,'库外.png'),path.join(f.root,'方案/硬链接.png'));
  await assert.rejects(f.library.asset('方案/硬链接.png'),code('ASSET_HARDLINK_FORBIDDEN'));
  await f.library.remove(); await assert.rejects(f.library.asset('方案/图.png'),code('NOT_CONFIGURED'));
});

test("两来源规则独立持久化，不改变原库只读范围，拒绝符号链接配置", async () => {
  const f = await fixture(); await f.library.register(f.connection);
  const before = (await f.library.status()).connection;
  await f.library.saveUsageRules({ source: "obsidian", rules: "本地：先预览再确认" });
  await f.library.saveUsageRules({ source: "feishu", rules: "飞书：按主题整理" });
  const reopened = new KnowledgeLibrary(f.appData);
  assert.equal(await reopened.usageRules(), "本地：先预览再确认");
  assert.equal(await reopened.usageRules("feishu"), "飞书：按主题整理");
  assert.deepEqual((await reopened.status()).connection, before);
  await assert.rejects(reopened.read("其他/私有.md"), code("PATH_FORBIDDEN"));
  await assert.rejects(reopened.saveUsageRules({ source: "obsidian", rules: "x".repeat(20_001) }), code("INVALID_RULES"));
  await fs.rename(path.join(f.appData, "knowledge-usage-rules.json"), path.join(f.appData, "original-rules.json"));
  await fs.symlink(path.join(f.appData, "original-rules.json"), path.join(f.appData, "knowledge-usage-rules.json"));
  await assert.rejects(reopened.usageRules(), code("CONFIG_INVALID"));
  await assert.rejects(reopened.saveUsageRules({ source: "obsidian", rules: "不写外部" }), code("CONFIG_INVALID"));
  assert.match(await fs.readFile(path.join(f.appData, "original-rules.json"), "utf8"), /本地/);
});

test("追加目标快照严格保留 UTF-8 原字节和身份，限于已授权现存文件", async () => {
  const f = await fixture(); await f.library.register(f.connection); const connection = (await f.library.status()).connection!;
  const target = path.join(f.root, "方案", "样本.md"); const raw = Buffer.from("\uFEFF# 原文\r\n无尾换行"); await fs.writeFile(target, raw);
  const snapshot = await f.library.snapshotAppendTarget("方案/样本.md", connection);
  assert.deepEqual(snapshot.bytes, raw); assert.equal(snapshot.content, raw.toString("utf8")); assert.equal(snapshot.target, target);
  const stat = await fs.lstat(target); assert.deepEqual(snapshot.identity, { dev: stat.dev, ino: stat.ino });
  assert.deepEqual(await fs.readFile(target), raw);
  await assert.rejects(f.library.snapshotAppendTarget("其他/私有.md", connection), code("PATH_FORBIDDEN"));
  await f.library.remove(); await assert.rejects(f.library.snapshotAppendTarget("方案/样本.md", connection), code("CONNECTION_CHANGED"));
});

test("绑定快照覆盖list/read/search；扫描或返回期间撤销连接均拒绝结果", async () => {
  for (const method of ["list", "read", "search"] as const) {
    const f = await fixture(); await f.library.register(f.connection);
    const expected = (await f.library.status()).connection!;
    class ChangingLibrary extends KnowledgeLibrary {
      checks = 0;
      override async assertConnection(connection: KnowledgeConnection) {
        if (++this.checks === 2) await this.remove();
        return super.assertConnection(connection);
      }
    }
    const changing = new ChangingLibrary(f.appData);
    await assert.rejects(changing[method](method === "list" ? "方案" : method === "read" ? "方案/样本.md" : "知识库", expected), code("CONNECTION_CHANGED"));
    assert.equal(changing.checks, 2);
    await f.library.register(f.connection);
    await assert.rejects(f.library.search("知识库", { ...expected, allowedDirectories: ["其他"] }), code("CONNECTION_CHANGED"));
  }
});

test("默认未授权；显式登记持久化；原库只读，取消连接持久化", async () => {
  const f = await fixture();
  assert.equal((await f.library.status()).configured, false);
  await assert.rejects(f.library.read("方案/样本.md"), code("NOT_CONFIGURED"));
  await f.library.register({ ...f.connection, enabled: false });
  await assert.rejects(f.library.list("方案"), code("NOT_ENABLED"));
  await f.library.register(f.connection);
  const reopened = new KnowledgeLibrary(f.appData);
  assert.equal((await reopened.status()).health.ok, true);
  const read = await reopened.read("方案/样本.md");
  assert.match(read.content, /只读读取/);
  assert.equal(read.content, await fs.readFile(path.join(f.root, "方案", "样本.md"), "utf8"));
  const list = await reopened.list("方案"); assert.equal(list.entries.length, 2);
  assert.equal((await reopened.search("知识库")).results[0].path, "方案/样本.md");
  await reopened.remove(); assert.equal((await new KnowledgeLibrary(f.appData).status()).configured, false);
  assert.match(await fs.readFile(path.join(f.root, "方案", "样本.md"), "utf8"), /只读读取/);
});

test("拒绝穿越、未授权目录、非Markdown、链接外逃和缺失目录", async () => {
  const f = await fixture(); await f.library.register(f.connection);
  for (const rel of ["../其他/私有.md", "/etc/passwd", "方案/../其他/私有.md", "其他/私有.md", "方案/.env.md", "方案\\样本.md"]) await assert.rejects(f.library.read(rel), error => error instanceof KnowledgeLibraryError);
  await assert.rejects(f.library.read("方案/plain.txt"), code("INVALID_FILE_TYPE"));
  await fs.symlink(path.join(f.root, "其他", "私有.md"), path.join(f.root, "方案", "链接.md"));
  await assert.rejects(f.library.read("方案/链接.md"), code("SYMLINK_FORBIDDEN"));
  await assert.rejects(f.library.list("方案"), code("SYMLINK_FORBIDDEN"));
  await assert.rejects(f.library.search("样本"), code("SYMLINK_FORBIDDEN"));
  await fs.symlink(path.join(f.root, "其他"), path.join(f.root, "方案", "链接目录"));
  await assert.rejects(f.library.register({ ...f.connection, allowedDirectories: ["方案/链接目录"] }), code("SYMLINK_FORBIDDEN"));
  await assert.rejects(f.library.register({ ...f.connection, allowedDirectories: ["缺目录"] }), code("PATH_MISSING"));
  await assert.rejects(f.library.register({ ...f.connection, allowedDirectories: [] }), code("INVALID_CONNECTION"));
});

test("大文档可以读回及搜索，已移走的原目录明确报错", async () => {
  const f = await fixture(); await f.library.register(f.connection);
  const content = "x".repeat(KNOWLEDGE_LIMITS.fileBytes + 1) + "\n大文档末尾";
  await fs.writeFile(path.join(f.root, "方案", "大文件.md"), content);
  assert.equal((await f.library.read("方案/大文件.md")).content, content);
  assert.equal((await f.library.search("大文档末尾")).results[0]?.path, "方案/大文件.md");
  await assert.rejects(f.library.search(" "), code("INVALID_QUERY"));
  await fs.rename(f.root, f.root + "-moved");
  assert.equal((await f.library.status()).health.code, "PATH_MISSING");
  await assert.rejects(f.library.list("方案"), code("PATH_MISSING"));
});

test("搜索/列表结果有界且明确截断，隐藏目录不扫描，显式全库授权", async () => {
  const f = await fixture();
  await fs.mkdir(path.join(f.root, "方案", ".hidden"));
  await fs.writeFile(path.join(f.root, "方案", ".hidden", "秘.md"), "唯一隐藏关键词");
  for (let i = 0; i < KNOWLEDGE_LIMITS.results + 2; i++) await fs.writeFile(path.join(f.root, "方案", `文档${i}.md`), "命中关键词");
  await f.library.register(f.connection);
  const result = await f.library.search("命中关键词"); assert.equal(result.results.length, 100); assert.equal(result.truncated, true);
  const listing = await f.library.list("方案"); assert.equal(listing.entries.length, 100); assert.equal(listing.truncated, true);
  assert.equal((await f.library.search("唯一隐藏关键词")).results.length, 0);
  await f.library.register({ ...f.connection, allowedDirectories: ["."] });
  assert.match((await f.library.read("其他/私有.md")).content, /不在授权目录/);
  assert.equal((await f.library.list(".")).entries.length, 2);
});

test("扫描计数有硬上限，配置损坏不能伪装未配置", async () => {
  const f = await fixture(); await f.library.register(f.connection);
  for (let i = 0; i < KNOWLEDGE_LIMITS.scanned + 1; i++) await fs.writeFile(path.join(f.root, "方案", `skip${i}.txt`), "");
  const search = await f.library.search("不存在"); assert.equal(search.scanned, KNOWLEDGE_LIMITS.scanned); assert.equal(search.truncated, true);
  await fs.writeFile(path.join(f.appData, "knowledge-library.json"), "{bad");
  await assert.rejects(f.library.status(), code("CONFIG_INVALID"));
});

test('旧单库只读兼容不落盘，多个库显式激活、独立授权、重开和撤销保留源文件', async () => {
  const f = await fixture(); await fs.mkdir(f.appData, { recursive: true });
  const metadata = path.join(f.appData, 'knowledge-library.json'); const legacy = JSON.stringify(f.connection);
  await fs.writeFile(metadata, legacy);
  const first = await f.library.status(); assert.equal(first.connection?.root, f.root);
  assert.equal((await f.library.libraries()).libraries.length, 1);
  assert.equal(await fs.readFile(metadata, 'utf8'), legacy);
  const rootB = path.join(f.temp, 'vault-b'); await fs.mkdir(path.join(rootB, '不同范围'), { recursive: true });
  await fs.writeFile(path.join(rootB, '不同范围', '样本.md'), 'B库正文');
  await f.library.registerLibrary({ root: rootB, allowedDirectories: ['不同范围'], enabled: true, readonly: true });
  assert.equal((await f.library.status()).connection?.root, f.root);
  const registry = await f.library.libraries(); const b = registry.libraries.find(item => item.root === rootB)!;
  await f.library.activateLibrary(b.id); const reopened = new KnowledgeLibrary(f.appData);
  assert.equal((await reopened.status()).connection?.root, rootB);
  await assert.rejects(reopened.read('方案/样本.md'), code('PATH_FORBIDDEN'));
  assert.equal((await reopened.read('不同范围/样本.md')).content, 'B库正文');
  await reopened.removeLibrary(b.id); assert.equal((await reopened.status()).configured, false);
  assert.equal((await reopened.libraries()).libraries.length, 1);
  assert.equal(await fs.readFile(path.join(rootB, '不同范围', '样本.md'), 'utf8'), 'B库正文');
});

test('切库世代拒绝旧预览；非活跃原库引用和图片仍按独立授权读取，撤销后拒绝', async () => {
  const f = await fixture(); await f.library.register(f.connection);
  const a = (await f.library.status()).connection!;
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl6hTQAAAAASUVORK5CYII=', 'base64');
  await fs.writeFile(path.join(f.root,'方案/图.png'), png);
  const { knowledgeConnectionScope } = await import('./knowledge-library.js'); const scope = knowledgeConnectionScope(a);
  const rootB = path.join(f.temp, 'vault-b'); await fs.mkdir(path.join(rootB, '其他'), { recursive: true });
  await f.library.registerLibrary({ root: rootB, allowedDirectories: ['其他'], enabled: true, readonly: true });
  const b = (await f.library.libraries()).libraries.find(item => item.root === rootB)!;
  await f.library.activateLibrary(b.id);
  assert.match((await f.library.readFromLibrary(a.id, a.authorizationRevision, '方案/样本.md')).content, /只读/);
  assert.deepEqual(Buffer.from((await f.library.asset('方案/图.png', scope)).data), png);
  await assert.rejects(f.library.readFromLibrary(b.id, a.authorizationRevision, '方案/样本.md'), code('REFERENCE_CONTEXT_CHANGED'));
  await assert.rejects(f.library.readFromLibrary(a.id, a.authorizationRevision, '其他/私有.md'), code('PATH_FORBIDDEN'));
  await f.library.activateLibrary(a.id);
  await assert.rejects(f.library.assertConnection(a), code('CONNECTION_CHANGED'));
  await f.library.removeLibrary(a.id);
  await assert.rejects(f.library.readFromLibrary(a.id, a.authorizationRevision, '方案/样本.md'), code('REFERENCE_CONTEXT_CHANGED'));
  await assert.rejects(f.library.asset('方案/图.png', scope), code('ASSET_SCOPE_CHANGED'));
});

test('根目录替换与权限变更失效旧身份，重新登记建立新根身份', async () => {
  const f = await fixture(); await f.library.register(f.connection); const a = (await f.library.status()).connection!;
  await f.library.register({ ...f.connection, allowedDirectories: ['其他'] });
  await assert.rejects(f.library.readFromLibrary(a.id, a.authorizationRevision, '方案/样本.md'), code('REFERENCE_CONTEXT_CHANGED'));
  await fs.rename(f.root, f.root + '-old'); await fs.mkdir(path.join(f.root, '方案'), { recursive: true }); await fs.mkdir(path.join(f.root, '其他'));
  assert.equal((await f.library.status()).health.code, 'ROOT_IDENTITY_CHANGED');
  await f.library.register(f.connection); const replacement = (await f.library.status()).connection!;
  assert.notEqual(replacement.id, a.id);
});


test('目录完整排序分页覆盖名称尾最新文件，分页不重不漏并拒绝旧快照和旧连接', async () => {
  const f = await fixture(); await f.library.register(f.connection);
  const directory = path.join(f.root, '方案');
  for (let i = 0; i < 205; i++) {
    const target = path.join(directory, `a-${i}.md`); await fs.writeFile(target, 'fixture');
    await fs.utimes(target, new Date('2020-01-01'), new Date('2020-01-01'));
  }
  const latest = path.join(directory, 'zzz-latest.md'); await fs.writeFile(latest, 'latest'); await fs.utimes(latest, new Date('2030-01-01'), new Date('2030-01-01'));
  const connection = (await f.library.status()).connection!;
  let page = await f.library.listPage('方案', { order: 'modified', activationNonce: connection.activationNonce });
  assert.equal(page.entries[0].type, 'directory'); assert.equal(page.entries[1].name, 'zzz-latest.md'); assert.equal(page.total, 208);
  const firstCursor = page.nextCursor!; const paths = page.entries.map(item => item.path);
  while (page.nextCursor) { page = await f.library.listPage('方案', { order: 'modified', cursor: page.nextCursor }); paths.push(...page.entries.map(item => item.path)); }
  assert.equal(paths.length, 208); assert.equal(new Set(paths).size, 208);
  assert.equal((await f.library.list('方案')).entries.length, 100); assert.equal((await f.library.list('方案')).truncated, true);
  await assert.rejects(f.library.listPage('方案', { order: 'name', cursor: firstCursor }), code('DIRECTORY_CHANGED'));
  await fs.writeFile(path.join(directory, 'new.md'), 'new');
  await assert.rejects(f.library.listPage('方案', { order: 'modified', cursor: firstCursor }), code('DIRECTORY_CHANGED'));
  await f.library.register(f.connection);
  await assert.rejects(f.library.listPage('方案', { order: 'modified', activationNonce: connection.activationNonce }), code('CONNECTION_CHANGED'));
  await assert.rejects(f.library.listPage('其他', { order: 'name' }), code('PATH_FORBIDDEN'));
});

test('超过旧上限的目录按完整排序显示并可继续翻页', async () => {
  const f = await fixture(); await f.library.register(f.connection);
  await fs.mkdir(path.join(f.root, '方案', 'large'));
  for (let i = 0; i <= KNOWLEDGE_LIMITS.scanned; i++) await fs.writeFile(path.join(f.root, '方案', 'large', `${i}.md`), '');
  const first = await f.library.listPage('方案/large', { order: 'name' });
  assert.equal(first.total, KNOWLEDGE_LIMITS.scanned + 1);
  assert.ok(first.nextCursor);
  const second = await f.library.listPage('方案/large', { order: 'name', cursor: first.nextCursor });
  assert.equal(second.entries.length, 100);
  assert.ok(second.entries.every(entry => !first.entries.some(previous => previous.path === entry.path)));
  assert.equal((await f.library.list('方案/large')).truncated, true);
});
