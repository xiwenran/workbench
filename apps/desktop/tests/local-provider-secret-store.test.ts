import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { IntegrationSecretStore, LocalProviderSecretStore, ProviderSecretStore } from "../src/provider-secret-store.js";

const fixture = { isEncryptionAvailable: () => true, encryptString: (value: string) => Buffer.from(value), decryptString: (value: Buffer) => value.toString() };
const root = () => fs.mkdtemp(path.resolve(".tmp/local-credential-test-"));

test("本机凭据按当前用户权限保存，重开后继续可用", async () => {
  const dir = await root();
  const vault = new LocalProviderSecretStore(dir);
  await vault.write("synthetic-session", true);
  const privateDir = path.join(dir, "private-credentials");
  const file = path.join(privateDir, "deepseek.json");
  assert.equal((await fs.stat(privateDir)).mode & 0o077, 0);
  assert.equal((await fs.stat(file)).mode & 0o077, 0);
  assert.equal(await new LocalProviderSecretStore(dir).read(), "synthetic-session");
});

test("仅本次使用保留在内存，重开后不恢复旧凭据", async () => {
  const dir = await root();
  const legacy = new ProviderSecretStore(dir, fixture, "workbuddySession");
  await legacy.write("synthetic-old-session");
  const vault = new LocalProviderSecretStore(dir, legacy, "workbuddySession");
  await vault.write("synthetic-current-session", false);
  await vault.write("synthetic-refreshed-session");
  assert.equal(await vault.read(), "synthetic-refreshed-session");
  const file = path.join(dir, "private-credentials", "workbuddySession.json");
  assert.equal((await fs.readFile(file, "utf8")).includes("synthetic-refreshed-session"), false);
  assert.equal(await new LocalProviderSecretStore(dir, legacy, "workbuddySession").read(), null);
});

test("融景知发凭据也遵守本次使用选择", async () => {
  const dir = await root();
  const vault = new IntegrationSecretStore(dir, fixture, true);
  assert.equal(vault.available(), true);
  await vault.write("aiApiKey", "synthetic-image-key", false);
  assert.deepEqual(await vault.readRuntime("rongjingImage"), { apiKey: "synthetic-image-key" });
  assert.deepEqual(await new IntegrationSecretStore(dir, fixture, true).readRuntime("rongjingImage"), { apiKey: null });
});

test("旧加密凭据只迁移一次，新版本不再调用旧解密入口", async () => {
  const dir = await root();
  await new ProviderSecretStore(dir, fixture).write("synthetic-legacy-key");
  assert.equal(await new LocalProviderSecretStore(dir, new ProviderSecretStore(dir, fixture)).read(), "synthetic-legacy-key");
  const forbidden = { ...fixture, decryptString: (_value: Buffer): string => { throw new Error("旧钥匙串不应再次读取"); } };
  assert.equal(await new LocalProviderSecretStore(dir, new ProviderSecretStore(dir, forbidden)).read(), "synthetic-legacy-key");
});

test("旧凭据为空也记录迁移完成，不在重启后再次解密", async () => {
  const dir = await root();
  await new ProviderSecretStore(dir, fixture).write(null);
  assert.equal(await new LocalProviderSecretStore(dir, new ProviderSecretStore(dir, fixture)).read(), null);
  const forbidden = { ...fixture, decryptString: (_value: Buffer): string => { throw new Error("空旧凭据不应再次读取"); } };
  assert.equal(await new LocalProviderSecretStore(dir, new ProviderSecretStore(dir, forbidden)).read(), null);
});

test("旧凭据迁移与新登录并发时以新登录为准", async () => {
  const dir = await root();
  await fs.writeFile(path.join(dir, "ai-provider-vault.bin"), "synthetic-placeholder", { mode: 0o600 });
  let release!: (value: string) => void, started!: () => void;
  const pending = new Promise<string>(resolve => { release = resolve; });
  const entered = new Promise<void>(resolve => { started = resolve; });
  const legacy = { read: async () => { started(); return pending; } } as unknown as ProviderSecretStore;
  const vault = new LocalProviderSecretStore(dir, legacy);
  const oldRead = vault.read();
  await entered;
  const newWrite = vault.write("synthetic-new-login", true);
  release("synthetic-old-login");
  await Promise.all([oldRead, newWrite]);
  assert.equal(await new LocalProviderSecretStore(dir).read(), "synthetic-new-login");
});

test("两个实例并发时旧迁移不会覆盖另一实例的新登录", async () => {
  const dir = await root();
  await fs.writeFile(path.join(dir, "ai-provider-vault.bin"), "synthetic-placeholder", { mode: 0o600 });
  let release!: (value: string) => void, started!: () => void;
  const pending = new Promise<string>(resolve => { release = resolve; });
  const entered = new Promise<void>(resolve => { started = resolve; });
  const legacy = { read: async () => { started(); return pending; } } as unknown as ProviderSecretStore;
  const migrating = new LocalProviderSecretStore(dir, legacy).read();
  await entered;
  await new LocalProviderSecretStore(dir).write("synthetic-new-login", true);
  release("synthetic-old-login");
  assert.equal(await migrating, "synthetic-new-login");
  assert.equal(await new LocalProviderSecretStore(dir).read(), "synthetic-new-login");
});

test("拒绝符号链接目录和权限过宽的凭据文件", async () => {
  const dir = await root();
  const elsewhere = await root();
  await fs.symlink(elsewhere, path.join(dir, "private-credentials"));
  await assert.rejects(new LocalProviderSecretStore(dir).read(), /凭据文件读取失败/);
  const second = await root();
  const vault = new LocalProviderSecretStore(second);
  await vault.write("synthetic-key");
  await fs.chmod(path.join(second, "private-credentials", "deepseek.json"), 0o644);
  await assert.rejects(new LocalProviderSecretStore(second).read(), /凭据格式异常/);
});
