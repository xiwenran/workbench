import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

export type CodexAuthMode = "chatgpt" | "apikey";
const MODES: CodexAuthMode[] = ["chatgpt", "apikey"];

export function accountTypeForMode(mode: CodexAuthMode): "chatgpt" | "apiKey" {
  return mode === "apikey" ? "apiKey" : "chatgpt";
}

export function modeForAccountType(type: string): CodexAuthMode | null {
  if (type === "apiKey") return "apikey";
  if (type === "chatgpt") return "chatgpt";
  return null;
}

function deriveKey(): Buffer {
  return crypto.createHash("sha256").update(`${os.hostname()}::${os.platform()}::content-workbench-codex-auth-v1`).digest();
}

function seal(plaintext: string): string {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", deriveKey(), iv);
  const encrypted = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  return `${iv.toString("hex")}:${cipher.getAuthTag().toString("hex")}:${encrypted.toString("hex")}`;
}

function open(value: string): string {
  const [ivHex, tagHex, body] = value.split(":");
  if (!ivHex || !tagHex || !body) throw new Error("保存的连接无法读取");
  const decipher = crypto.createDecipheriv("aes-256-gcm", deriveKey(), Buffer.from(ivHex, "hex"));
  decipher.setAuthTag(Buffer.from(tagHex, "hex"));
  return decipher.update(Buffer.from(body, "hex"), undefined, "utf8") + decipher.final("utf8");
}

export function parseAuthSnapshot(raw: string): { mode: CodexAuthMode; raw: string } | null {
  if (raw.length === 0 || raw.length > 65_536) return null;
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { return null; }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const record = parsed as Record<string, unknown>;
  if (record.auth_mode === "apikey") {
    const key = record.OPENAI_API_KEY;
    return typeof key === "string" && key.length > 0 && key.length <= 8192 ? { mode: "apikey", raw } : null;
  }
  if (record.auth_mode === "chatgpt") {
    const tokens = record.tokens;
    const refresh = tokens && typeof tokens === "object" ? (tokens as Record<string, unknown>).refresh_token : undefined;
    return typeof refresh === "string" && refresh.length > 0 && refresh.length <= 16_384 ? { mode: "chatgpt", raw } : null;
  }
  return null;
}

export class CodexAuthArchive {
  constructor(private readonly file: string) {}

  async modes(): Promise<CodexAuthMode[]> {
    const stored = await this.#read();
    return MODES.filter((mode) => {
      const sealed = stored[mode];
      if (!sealed) return false;
      try { return parseAuthSnapshot(open(sealed))?.mode === mode; } catch { return false; }
    });
  }

  async read(mode: CodexAuthMode): Promise<string | null> {
    const sealed = (await this.#read())[mode];
    if (!sealed) return null;
    try {
      const raw = open(sealed);
      return parseAuthSnapshot(raw)?.mode === mode ? raw : null;
    } catch { return null; }
  }

  async save(mode: CodexAuthMode, raw: string): Promise<void> {
    if (parseAuthSnapshot(raw)?.mode !== mode) throw new Error("当前连接无法保存");
    const stored = await this.#read();
    stored[mode] = seal(raw);
    await this.#write(stored);
  }

  async remove(mode: CodexAuthMode): Promise<void> {
    const stored = await this.#read();
    if (!stored[mode]) return;
    delete stored[mode];
    await this.#write(stored);
  }

  async #read(): Promise<Partial<Record<CodexAuthMode, string>>> {
    try {
      const parsed = JSON.parse(await fs.readFile(this.file, "utf8")) as Partial<Record<CodexAuthMode, unknown>>;
      return Object.fromEntries(MODES.flatMap((mode) => typeof parsed[mode] === "string" ? [[mode, parsed[mode]]] : []));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
      throw error;
    }
  }

  async #write(stored: Partial<Record<CodexAuthMode, string>>): Promise<void> {
    await fs.mkdir(path.dirname(this.file), { recursive: true });
    const temp = `${this.file}.${crypto.randomUUID()}.tmp`;
    await fs.writeFile(temp, JSON.stringify(stored), { encoding: "utf8", mode: 0o600 });
    await fs.rename(temp, this.file);
    await fs.chmod(this.file, 0o600);
  }
}

export async function writeAuthFile(home: string, raw: string): Promise<void> {
  if (parseAuthSnapshot(raw) === null) throw new Error("已保存的连接无法启用");
  const target = path.join(home, "auth.json");
  const temp = `${target}.${crypto.randomUUID()}.tmp`;
  await fs.mkdir(home, { recursive: true });
  await fs.writeFile(temp, raw, { encoding: "utf8", mode: 0o600 });
  await fs.rename(temp, target);
  await fs.chmod(target, 0o600);
}

export async function readAuthFile(home: string): Promise<{ mode: CodexAuthMode; raw: string } | null> {
  try {
    return parseAuthSnapshot(await fs.readFile(path.join(home, "auth.json"), "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    return null;
  }
}
