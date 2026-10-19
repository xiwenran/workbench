import fs from "node:fs";
import path from "node:path";

// 工作台通信进程必须使用宿主明确指定的独立目录。
const configured = process.env.TUYAN_WECHAT_DATA_DIR;
if (!configured || !path.isAbsolute(configured) || path.normalize(configured) !== configured || configured.includes("\0")) throw new Error("缺少工作台微信独立目录");
export const CHANNEL_DATA_DIR = configured;
export const CREDENTIALS_FILE = path.join(CHANNEL_DATA_DIR, "account.json");
export const SYNC_BUF_FILE = path.join(CHANNEL_DATA_DIR, "sync_buf.txt");
export const CONTEXT_CACHE_FILE = path.join(CHANNEL_DATA_DIR, "context_tokens.json");
export const INBOUND_ATTACHMENTS_DIR = path.join(CHANNEL_DATA_DIR, "inbound-attachments");
export const INBOUND_MESSAGE_CLAIMS_DIR = path.join(CHANNEL_DATA_DIR, "inbound-message-claims");

export function ensureChannelDataDir() {
  fs.mkdirSync(CHANNEL_DATA_DIR, { recursive: true, mode: 0o700 });
  if (fs.realpathSync(CHANNEL_DATA_DIR) !== CHANNEL_DATA_DIR || !fs.statSync(CHANNEL_DATA_DIR).isDirectory()) throw new Error("工作台微信目录发生重定向");
  for (const file of [CREDENTIALS_FILE, SYNC_BUF_FILE, CONTEXT_CACHE_FILE, INBOUND_ATTACHMENTS_DIR, INBOUND_MESSAGE_CLAIMS_DIR]) {
    try { if (fs.lstatSync(file).isSymbolicLink()) throw new Error("工作台微信文件发生重定向"); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  }
}
