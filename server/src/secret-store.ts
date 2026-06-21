/**
 * secret-store.ts
 * 本地 API key 加密存储（Node crypto AES-256-GCM）。
 * 密钥派生自机器标识（hostname + OS platform），密文存 ~/.config/content-workbench/secrets.json。
 * 加密格式：enc:<iv_hex>:<tag_hex>:<ciphertext_hex>
 */

import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const SECRETS_DIR = path.join(os.homedir(), ".config", "content-workbench");
const SECRETS_FILE = path.join(SECRETS_DIR, "secrets.json");
const ENC_PREFIX = "enc:";

/** 从机器特征派生 32 字节对称密钥（非常驻高安全场景；仅个人本地使用）。 */
function deriveKey(): Buffer {
  const material = `${os.hostname()}::${os.platform()}::content-workbench-v1`;
  return crypto.createHash("sha256").update(material).digest();
}

/** 加密明文字符串，返回 enc:<iv>:<tag>:<ciphertext> */
export function encrypt(plaintext: string): string {
  const key = deriveKey();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const encrypted = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${ENC_PREFIX}${iv.toString("hex")}:${tag.toString("hex")}:${encrypted.toString("hex")}`;
}

/** 解密 enc:... 格式的密文；若不是 enc: 开头则原样返回（兼容明文 key）。 */
export function decrypt(value: string): string {
  if (!value.startsWith(ENC_PREFIX)) return value;
  const parts = value.slice(ENC_PREFIX.length).split(":");
  if (parts.length !== 3) throw new Error("Invalid encrypted value format");
  const [ivHex, tagHex, ctHex] = parts;
  const key = deriveKey();
  const decipher = crypto.createDecipheriv("aes-256-gcm", key, Buffer.from(ivHex, "hex"));
  decipher.setAuthTag(Buffer.from(tagHex, "hex"));
  return decipher.update(Buffer.from(ctHex, "hex"), undefined, "utf8") + decipher.final("utf8");
}

/** 读取所有密文映射（key → encrypted value）。 */
async function loadSecrets(): Promise<Record<string, string>> {
  try {
    const raw = await fs.readFile(SECRETS_FILE, "utf8");
    return JSON.parse(raw) as Record<string, string>;
  } catch {
    return {};
  }
}

/** 持久化密文映射。 */
async function saveSecrets(secrets: Record<string, string>): Promise<void> {
  await fs.mkdir(SECRETS_DIR, { recursive: true });
  await fs.writeFile(SECRETS_FILE, JSON.stringify(secrets, null, 2), "utf8");
}

/** 写入一个 secret（自动加密）。 */
export async function setSecret(name: string, value: string): Promise<void> {
  const secrets = await loadSecrets();
  secrets[name] = encrypt(value);
  await saveSecrets(secrets);
}

/** 读取一个 secret（自动解密）；不存在时返回 undefined。 */
export async function getSecret(name: string): Promise<string | undefined> {
  const secrets = await loadSecrets();
  const val = secrets[name];
  return val ? decrypt(val) : undefined;
}

/**
 * decryptApiKey 回调：供 WorkbenchService 注入。
 * 兼容两种格式：
 *   - enc:... 本服务加密格式
 *   - enc:... Electron safeStorage 格式（前缀相同，尝试 AES-GCM 解密；若失败原样返回）
 */
export function decryptApiKey(encrypted: string): string {
  try {
    return decrypt(encrypted);
  } catch {
    // 若解密失败（如 Electron safeStorage 格式），原样返回让 provider 报错
    return encrypted;
  }
}
