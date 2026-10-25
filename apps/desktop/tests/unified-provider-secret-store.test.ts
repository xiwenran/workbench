import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { IntegrationSecretStore, ProviderSecretStore, UnifiedProviderSecretStore } from "../src/provider-secret-store.js";

const root = async () => {
  const parent = path.resolve('.tmp/daily-isolation-20261025/secure-store');
  await fs.mkdir(parent, { recursive: true });
  return fs.mkdtemp(path.join(parent, 'unified-'));
};
function fixture() {
  const key = randomBytes(32);
  let decryptions = 0;
  return {
    isEncryptionAvailable: () => true,
    encryptString: (value: string) => {
      const iv = randomBytes(12), cipher = createCipheriv("aes-256-gcm", key, iv);
      return Buffer.concat([iv, cipher.update(value), cipher.final(), cipher.getAuthTag()]);
    },
    decryptString: (value: Buffer) => {
      decryptions++;
      const cipher = createDecipheriv("aes-256-gcm", key, value.subarray(0, 12));
      cipher.setAuthTag(value.subarray(-16));
      return Buffer.concat([cipher.update(value.subarray(12, -16)), cipher.final()]).toString();
    },
    count: () => decryptions,
  };
}
const secureFile = (dir: string, slot = "deepseek") => path.join(dir, "encrypted-credentials-v2", `${slot}.json`);
async function plaintext(dir: string, slot = "deepseek", mode = "remember", key: string | null = "synthetic-old") {
  await fs.mkdir(path.join(dir, "private-credentials"), { mode: 0o700 });
  const file = path.join(dir, "private-credentials", `${slot}.json`);
  await fs.writeFile(file, JSON.stringify({ version: 1, mode, key }), { mode: 0o600 });
  return file;
}

test("所有新槽加密记住；状态查询不解密，读取才调用系统接口", async () => {
  const dir = await root(), encryption = fixture();
  const vault = new UnifiedProviderSecretStore(dir, encryption);
  assert.equal(await vault.has(), false);
  assert.equal(await vault.migrationStatus(), "absent");
  assert.deepEqual(await fs.readdir(dir), []);
  await vault.write("synthetic-private", true);
  assert.equal((await fs.readFile(secureFile(dir))).includes("synthetic-private"), false);
  assert.equal((await fs.stat(secureFile(dir))).mode & 0o077, 0);
  assert.equal(await vault.has(), true);
  assert.equal(await vault.remembered(), true);
  assert.equal(await vault.migrationStatus(), "encrypted");
  assert.equal(encryption.count(), 0);
  assert.equal(await new UnifiedProviderSecretStore(dir, encryption).read(), "synthetic-private");
  assert.equal(encryption.count(), 1);
});

test("仅本次使用与刷新保存在内存，重启不会复活旧明文或旧加密值", async () => {
  const dir = await root(), encryption = fixture();
  await plaintext(dir, "workbuddySession");
  await new ProviderSecretStore(dir, encryption, "workbuddySession").write("synthetic-old-encrypted");
  const vault = new UnifiedProviderSecretStore(dir, encryption, "workbuddySession");
  await vault.write("synthetic-session", false);
  await vault.write("synthetic-refresh");
  assert.equal(await vault.read(), "synthetic-refresh");
  assert.equal(await vault.has(), true);
  assert.equal(await vault.remembered(), false);
  assert.equal(await vault.migrationStatus(), "session");
  assert.equal((await fs.readFile(secureFile(dir, "workbuddySession"))).includes("synthetic"), false);
  const reopened = new UnifiedProviderSecretStore(dir, encryption, "workbuddySession");
  assert.equal(await reopened.read(), null);
  assert.equal(await reopened.has(), false);
  assert.equal(await reopened.migrateLegacy(), "session");
});

test("加密不可用和 basic_text 明确拒绝记住，但允许仅本次使用", async () => {
  for (const unavailable of [{ isEncryptionAvailable: () => false }, { getSelectedStorageBackend: () => "basic_text" }]) {
    const dir = await root(), encryption = { ...fixture(), ...unavailable };
    const vault = new UnifiedProviderSecretStore(dir, encryption);
    await assert.rejects(vault.write("synthetic-key", true), { code: "STORAGE_UNAVAILABLE" });
    await vault.write("synthetic-session", false);
    assert.equal(await vault.read(), "synthetic-session");
    assert.equal(await new UnifiedProviderSecretStore(dir, encryption).read(), null);
  }
});

test("旧明文仅明确操作后迁移，源文件保留，状态读取不写入也不解密", async () => {
  const dir = await root(), encryption = fixture();
  const source = await plaintext(dir);
  const original = await fs.readFile(source);
  const vault = new UnifiedProviderSecretStore(dir, encryption);
  assert.equal(await vault.migrationStatus(), "legacy-plaintext");
  assert.equal(await vault.has(), true);
  assert.equal(await vault.remembered(), true);
  await assert.rejects(vault.read(), { code: "STORAGE_MIGRATION_REQUIRED" });
  assert.equal(encryption.count(), 0);
  assert.deepEqual(await fs.readdir(dir), ["private-credentials"]);
  assert.equal(await vault.migrateLegacy(), "encrypted");
  assert.equal(await vault.read(), "synthetic-old");
  assert.deepEqual(await fs.readFile(source), original);
  assert.equal(await new UnifiedProviderSecretStore(dir, encryption).migrateLegacy(), "encrypted");
});

test("迁移验证失败不标完成，可重试；不把错误原文外传", async () => {
  const dir = await root(), encryption = fixture();
  await plaintext(dir);
  let count = 0;
  const broken = { ...encryption, decryptString: (bytes: Buffer) => { if (++count === 2) throw new Error("synthetic-sensitive"); return encryption.decryptString(bytes); } };
  const vault = new UnifiedProviderSecretStore(dir, broken);
  await assert.rejects(vault.migrateLegacy(), { code: "STORAGE_DECRYPT_FAILED" });
  assert.equal(await vault.migrationStatus(), "legacy-plaintext");
  assert.equal(await new UnifiedProviderSecretStore(dir, encryption).migrateLegacy(), "encrypted");
});

test("旧 encrypted bin 保留兼容读取；has 不解密，读取不产生新文件", async () => {
  const dir = await root(), encryption = fixture();
  await new ProviderSecretStore(dir, encryption).write("synthetic-bin");
  const vault = new UnifiedProviderSecretStore(dir, encryption);
  assert.equal(await vault.has(), true);
  assert.equal(await vault.migrationStatus(), "legacy-encrypted");
  assert.equal(encryption.count(), 0);
  assert.equal(await vault.read(), "synthetic-bin");
  assert.deepEqual(await fs.readdir(dir), ["ai-provider-vault.bin"]);
  assert.equal(await vault.migrateLegacy(), "encrypted");
  assert.equal(await fs.readFile(path.join(dir, "ai-provider-vault.bin")).then(bytes => bytes.length > 0), true);
});

test("两个实例并发迁移和新登录以新登录为准，之后迁移不覆盖", async () => {
  const dir = await root(), encryption = fixture();
  await plaintext(dir);
  const first = new UnifiedProviderSecretStore(dir, encryption), second = new UnifiedProviderSecretStore(dir, encryption);
  await Promise.all([first.migrateLegacy(), second.write("synthetic-new-login", true)]);
  assert.equal(await first.read(), "synthetic-new-login");
  assert.equal(await first.migrateLegacy(), "encrypted");
  assert.equal(await second.read(), "synthetic-new-login");
});

test("会话凭据不跨实例串线，另一个实例清除后不会保留旧内存值", async () => {
  const dir = await root(), encryption = fixture();
  const first = new UnifiedProviderSecretStore(dir, encryption), second = new UnifiedProviderSecretStore(dir, encryption);
  await first.write("synthetic-old-session", false);
  await second.write(null, false);
  assert.equal(await first.read(), null);
  assert.equal(await first.has(), false);
});

test("新目录符号链接、文件符号链接、硬链接、宽权限和损坏均拒绝", async () => {
  const encryption = fixture(), linked = await root(), elsewhere = await root();
  await fs.symlink(elsewhere, path.join(linked, "encrypted-credentials-v2"));
  await assert.rejects(new UnifiedProviderSecretStore(linked, encryption).has(), { code: "STORAGE_INVALID_DATA" });
  for (const kind of ["symlink", "hardlink", "permission", "corrupt"]) {
    const dir = await root(), vault = new UnifiedProviderSecretStore(dir, encryption);
    await vault.write("synthetic-key", true);
    const file = secureFile(dir);
    if (kind === "symlink") { await fs.rename(file, `${file}.saved`); await fs.symlink(`${file}.saved`, file); }
    if (kind === "hardlink") await fs.link(file, `${file}.link`);
    if (kind === "permission") await fs.chmod(file, 0o644);
    if (kind === "corrupt") await fs.writeFile(file, "broken", { mode: 0o600 });
    await assert.rejects(vault.has());
    if (kind === "corrupt") {
      await vault.write("synthetic-replacement", true);
      assert.equal(await vault.read(), "synthetic-replacement");
    } else await assert.rejects(vault.write("synthetic-replacement", true));
  }
});

test("旧空值和 session 清除标志迁移后压住更早 bin，失败加密不生成目标", async () => {
  for (const mode of ["remember", "session"]) {
    const dir = await root(), encryption = fixture();
    await plaintext(dir, "deepseek", mode, null);
    await new ProviderSecretStore(dir, encryption).write("synthetic-stale");
    const vault = new UnifiedProviderSecretStore(dir, encryption);
    assert.equal(await vault.migrateLegacy(), mode === "session" ? "session" : "encrypted");
    assert.equal(await new UnifiedProviderSecretStore(dir, encryption).read(), null);
    assert.equal(await vault.has(), false);
  }
  const dir = await root();
  await plaintext(dir);
  const vault = new UnifiedProviderSecretStore(dir, { ...fixture(), encryptString: () => { throw new Error("synthetic-private-error"); } });
  await assert.rejects(vault.migrateLegacy(), { code: "STORAGE_WRITE_FAILED" });
  assert.equal(await vault.migrationStatus(), "legacy-plaintext");
  assert.deepEqual(await fs.readdir(dir), ["encrypted-credentials-v2", "private-credentials"]);
  assert.deepEqual(await fs.readdir(path.join(dir, "encrypted-credentials-v2")), []);
});

test("独立进程持有迁移锁时保存明确失败；结束后新登录保持且未知锁不被删除", async () => {
  const dir = await root(), encryption = fixture();
  await plaintext(dir);
  const moduleURL = new URL("../src/provider-secret-store.ts", import.meta.url).href;
  const releaseFile = path.join(dir, "release-child");
  const source = `
    import { UnifiedProviderSecretStore } from ${JSON.stringify(moduleURL)};
    import { existsSync } from 'node:fs';
    const pause = new Int32Array(new SharedArrayBuffer(4));
    const encryption = {
      isEncryptionAvailable: () => true,
      encryptString: value => {
        process.send('locked');
        const deadline = Date.now() + 10000;
        while (!existsSync(${JSON.stringify(releaseFile)})) {
          if (Date.now() > deadline) throw new Error('test release timeout');
          Atomics.wait(pause, 0, 0, 10);
        }
        return Buffer.from(value);
      },
      decryptString: bytes => bytes.toString()
    };
    await new UnifiedProviderSecretStore(${JSON.stringify(dir)}, encryption).migrateLegacy();
    process.disconnect();
  `;
  const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", source], { stdio: ["ignore", "pipe", "pipe", "ipc"] });
  const closed = once(child, "close");
  const firstMessage = await Promise.race([once(child, "message"), closed.then(() => { throw new Error("Child exited before holding migration lock"); })]);
  assert.deepEqual(firstMessage, ["locked", undefined]);
  const vault = new UnifiedProviderSecretStore(dir, encryption);
  await assert.rejects(vault.write("synthetic-concurrent-login", true), { code: "STORAGE_WRITE_FAILED" });
  const lock = path.join(dir, "encrypted-credentials-v2", "deepseek.lock");
  assert.equal((await fs.stat(lock)).isFile(), true);
  await fs.writeFile(releaseFile, "release");
  assert.equal((await closed)[0], 0);
  await vault.write("synthetic-new-login", true);
  assert.equal(await vault.migrateLegacy(), "encrypted");
  assert.equal(await vault.read(), "synthetic-new-login");
  await fs.writeFile(lock, "synthetic-unknown-lock", { mode: 0o600, flag: "wx" });
  await assert.rejects(vault.write("synthetic-blocked", true), { code: "STORAGE_WRITE_FAILED" });
  assert.equal(await fs.readFile(lock, "utf8"), "synthetic-unknown-lock");
  assert.equal(await vault.read(), "synthetic-new-login");
});

test("数据根目录本身或父目录的符号链接别名均拒绝", async () => {
  const dir = await root(), container = await root(), encryption = fixture();
  await fs.symlink(dir, path.join(container, "alias"));
  await assert.rejects(new UnifiedProviderSecretStore(path.join(container, "alias"), encryption).write("synthetic", true), { code: "STORAGE_INVALID_DATA" });
  await fs.mkdir(path.join(dir, "nested"));
  await assert.rejects(new UnifiedProviderSecretStore(path.join(container, "alias", "nested"), encryption).has(), { code: "STORAGE_INVALID_DATA" });
  assert.deepEqual(await fs.readdir(dir), ["nested"]);
});

test("首次保存和迁移入口可安全创建缺失的 appData，别名父路径不创建目录", async () => {
  const parent = await root(), encryption = fixture();
  const appData = path.join(parent, "fresh", "app-data");
  const vault = new UnifiedProviderSecretStore(appData, encryption);
  assert.equal(await vault.migrationStatus(), "absent");
  assert.deepEqual(await fs.readdir(parent), []);
  await vault.write("synthetic-first-login", true);
  assert.equal(await vault.read(), "synthetic-first-login");
  assert.equal((await fs.stat(appData)).mode & 0o077, 0);
  const migrationData = path.join(parent, "migration-app-data");
  assert.equal(await new UnifiedProviderSecretStore(migrationData, encryption).migrateLegacy(), "absent");
  assert.deepEqual(await fs.readdir(path.join(migrationData, "encrypted-credentials-v2")), []);
  const elsewhere = await root();
  await fs.symlink(elsewhere, path.join(parent, "alias"));
  await assert.rejects(new UnifiedProviderSecretStore(path.join(parent, "alias", "missing-app-data"), encryption).write("synthetic-blocked", true), { code: "STORAGE_INVALID_DATA" });
  assert.deepEqual(await fs.readdir(elsewhere), []);
});

test("跨槽复制的加密载荷无法用于另一凭据，解密拒绝不泄漏原文", async () => {
  const dir = await root(), encryption = fixture();
  await new UnifiedProviderSecretStore(dir, encryption).write("synthetic-provider", true);
  const target = new UnifiedProviderSecretStore(dir, encryption, "workbuddySession");
  await target.write("synthetic-workbuddy", true);
  await fs.copyFile(secureFile(dir), secureFile(dir, "workbuddySession"));
  assert.equal(await target.has(), true);
  await assert.rejects(target.read(), { code: "STORAGE_INVALID_DATA" });
  const denied = new UnifiedProviderSecretStore(dir, { ...encryption, decryptString: () => { throw Object.assign(new Error("synthetic-private-error"), { code: -128 }); } });
  await assert.rejects(denied.read(), { code: "STORAGE_ACCESS_DENIED" });
});

test("融景、知发、商品统一加密且都支持会话模式，单槽迁移状态独立", async () => {
  const dir = await root(), encryption = fixture();
  const vault = new IntegrationSecretStore(dir, encryption, true);
  for (const name of ["aiApiKey", "aiWritingApiKey", "yixiaoerApiKey", "feishuAppSecret", "feishuAppToken", "xiaohongshuAppToken", "douyinAppToken", "productMcpToken", "productBaiduAccessToken", "productFeishuAppSecret"]) {
    await vault.write(name, `synthetic-${name}`, true);
    assert.equal(await vault.has(name), true);
    assert.equal((await fs.readFile(secureFile(dir, name))).includes("synthetic"), false);
    assert.equal(await vault.migrationStatus(name), "encrypted");
  }
  await vault.write("productMcpToken", "synthetic-session-product", false);
  assert.equal((await vault.readRuntime("product")).mcpToken, "synthetic-session-product");
  assert.equal((await new IntegrationSecretStore(dir, encryption).readRuntime("product")).mcpToken, null);
  assert.equal(await vault.migrateLegacy("aiApiKey"), "encrypted");
  assert.throws(() => vault.migrationStatus("../outside"), /凭据名称/);
  assert.equal(new IntegrationSecretStore(dir, { ...encryption, isEncryptionAvailable: () => false }, true).available(), false);
});
