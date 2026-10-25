import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { LocalProviderSecretStore, ProviderSecretStore } from "../src/provider-secret-store.js";

const fixture = { isEncryptionAvailable: () => true, encryptString: (value: string) => Buffer.from(value), decryptString: (value: Buffer) => value.toString() };
const root = () => fs.mkdtemp(path.resolve(".tmp/daily-isolation-20261025/secure-store/legacy-"));

test("旧明文类仅保留读取兼容，读取不自动写入或迁移，写入明确拒绝", async () => {
  const dir = await root();
  const legacy = new ProviderSecretStore(dir, fixture);
  await legacy.write("synthetic-encrypted");
  const vault = new LocalProviderSecretStore(dir, legacy);
  assert.equal(await vault.read(), null);
  assert.deepEqual(await fs.readdir(dir), ["ai-provider-vault.bin"]);
  await assert.rejects(vault.write("synthetic-plaintext"), /安全存储/);
  const folder = path.join(dir, "private-credentials");
  await fs.mkdir(folder, { mode: 0o700 });
  await fs.writeFile(path.join(folder, "deepseek.json"), JSON.stringify({ version: 1, mode: "remember", key: "synthetic-old" }), { mode: 0o600 });
  assert.equal(await new LocalProviderSecretStore(dir).read(), "synthetic-old");
});

test("旧明文读取拒绝符号链接目录和宽权限文件", async () => {
  const dir = await root(), elsewhere = await root();
  await fs.symlink(elsewhere, path.join(dir, "private-credentials"));
  await assert.rejects(new LocalProviderSecretStore(dir).read(), /凭据文件读取失败/);
  const second = await root();
  await fs.mkdir(path.join(second, "private-credentials"), { mode: 0o700 });
  await fs.writeFile(path.join(second, "private-credentials", "deepseek.json"), '{"version":1,"mode":"remember","key":"synthetic"}', { mode: 0o644 });
  await assert.rejects(new LocalProviderSecretStore(second).read(), /凭据格式异常/);
});
