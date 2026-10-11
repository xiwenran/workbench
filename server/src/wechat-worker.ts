import fs from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import QRCode from "../../packages/core/src/vendor/wechat/qr/index.cjs";
import { WeChatTransport, classifyWechatTransportError, isWechatContextTokenStaleError } from "../../packages/core/src/vendor/wechat/wechat-transport.js";
import { CHANNEL_DATA_DIR, CREDENTIALS_FILE, ensureChannelDataDir } from "../../packages/core/src/vendor/wechat/channel-config.js";
import type { WechatWorkerMessage, WechatWorkerRequest } from "../../packages/core/src/wechat-types.js";

const BASE = "https://ilinkai.weixin.qq.com";
let qrTicket: string | undefined;
let connected = false;
let generation = 0;
let pollingLogin = false;
let pollTask: Promise<void> | undefined;
let online = false;
const send = (message: WechatWorkerMessage) => process.send?.(message);
const transport = new WeChatTransport({ log() {}, logError() {} });

async function response(url: string, init?: RequestInit): Promise<Record<string, unknown>> {
  const result = await fetch(url, { ...init, redirect: "error", signal: AbortSignal.timeout(35_000) });
  if (!result.ok) throw new Error("微信服务暂不可用，请稍后重试");
  const value: unknown = await result.json();
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("微信服务返回格式有误");
  return value as Record<string, unknown>;
}

function qrImage(text: string): string {
  if (!text || text.length > 2048) throw new Error("微信二维码格式有误");
  const code = new QRCode(-1, 1); code.addData(text); code.make();
  const n = code.getModuleCount(); const cells: string[] = [];
  for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) if (code.isDark(y, x)) cells.push(`M${x + 4},${y + 4}h1v1h-1z`);
  return "data:image/svg+xml;base64," + Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${n + 8} ${n + 8}" shape-rendering="crispEdges"><path fill="white" d="M0,0h${n + 8}v${n + 8}H0z"/><path fill="black" d="${cells.join("")}"/></svg>`).toString("base64");
}

async function poll(epoch: number) {
  while (connected && generation === epoch) {
    try {
      const account = transport.getCredentials();
      if (!account?.userId) throw new Error("请重新绑定图言微信账号");
      const { messages } = await transport.pollMessages();
      if (!connected || generation !== epoch) return;
      if (!online) { online = true; send({ event: "online" }); }
      for (const message of messages) {
        if (message.senderId !== account.userId) continue;
        const id = createHash("sha256").update(JSON.stringify([account.accountId, message.sessionId, message.createdAt, message.text, message.attachments.map(item => item.fileName)])).digest("hex");
        send({ event: "inbound", value: { id, senderId: message.senderId, text: message.text,
          attachments: message.attachments.map(item => ({ path: item.path, fileName: item.fileName, kind: item.kind })) } });
      }
    } catch (error) {
      if (!connected || generation !== epoch) return;
      const classified = classifyWechatTransportError(error);
      if (online) { online = false; send({ event: "offline", error: "微信网络连接中断，正在重连。" }); }
      if (!classified.retryable) {
        connected = false;
        send({ event: "error", error: "微信连接已停止，请检查网络或重新绑定账号。" });
        return;
      }
      await new Promise(resolve => setTimeout(resolve, 1000));
    }
  }
}

async function run(input: WechatWorkerRequest) {
  if (!Number.isSafeInteger(input.id) || input.id < 1) return;
  try {
    let value: Extract<WechatWorkerMessage, { ok: true }>["value"] = {};
    if (input.command === "status") {
      const account = transport.getCredentials();
      value = { loggedIn: !!account, ...(account?.userId ? { senderId: account.userId } : {}) };
    } else if (input.command === "login") {
      if (connected || pollingLogin) throw new Error("请先断开图言微信连接，再重新绑定");
      const result = await response(`${BASE}/ilink/bot/get_bot_qrcode?bot_type=3`);
      if (typeof result.qrcode !== "string" || !result.qrcode || typeof result.qrcode_img_content !== "string") throw new Error("微信二维码格式有误");
      qrTicket = result.qrcode;
      value = { qrImage: qrImage(result.qrcode_img_content), loginStatus: "wait" };
    } else if (input.command === "loginPoll") {
      if (!qrTicket || pollingLogin) throw new Error("二维码已失效或正在等待扫码");
      pollingLogin = true;
      try {
        const result = await response(`${BASE}/ilink/bot/get_qrcode_status?qrcode=${encodeURIComponent(qrTicket)}`, { headers: { "iLink-App-ClientVersion": "1" } });
        if (!["wait", "scaned", "confirmed", "expired"].includes(String(result.status))) throw new Error("微信扫码状态无法确认");
        value = { loginStatus: String(result.status) };
        if (result.status === "confirmed") {
          if (typeof result.bot_token !== "string" || !result.bot_token || typeof result.ilink_bot_id !== "string" || !result.ilink_bot_id || typeof result.ilink_user_id !== "string" || !result.ilink_user_id) throw new Error("微信绑定信息不完整，请重新扫码");
          if (result.baseurl !== undefined && result.baseurl !== BASE && result.baseurl !== BASE + "/") throw new Error("微信服务地址与固定来源不同");
          ensureChannelDataDir();
          const temporary = `${CREDENTIALS_FILE}.${randomUUID()}.tmp`;
          fs.writeFileSync(temporary, JSON.stringify({ token: result.bot_token, baseUrl: BASE, accountId: result.ilink_bot_id, userId: result.ilink_user_id, savedAt: new Date().toISOString() }), { mode: 0o600, flag: "wx" });
          fs.renameSync(temporary, CREDENTIALS_FILE);
          qrTicket = undefined;
          transport.resetSyncState({ clearContextCache: true });
          value = { loggedIn: true, senderId: result.ilink_user_id, loginStatus: "confirmed" };
        } else if (result.status === "expired") qrTicket = undefined;
      } finally { pollingLogin = false; }
    } else if (input.command === "connect") {
      const account = transport.getCredentials();
      if (!account?.userId) throw new Error("请先用另一个微信扫码绑定图言");
      if (!connected) {
        if (pollTask) await pollTask;
        connected = true; online = false; pollTask = poll(++generation);
      }
      value = { loggedIn: true, senderId: account.userId };
    } else if (input.command === "disconnect") { connected = false; online = false; generation++; }
    else if (input.command === "sendText") {
      const account = transport.getCredentials();
      if (!connected || !account?.userId || typeof input.text !== "string" || input.text.length > 200_000) throw new Error("微信文字回传条件不满足");
      for (let i = 0; i < input.text.length; i += 3500) await transport.sendText(account.userId, input.text.slice(i, i + 3500));
    } else if (input.command === "sendImageData") {
      const account = transport.getCredentials();
      const extension = ({ "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp", "image/gif": "gif" } as Record<string, string>)[input.contentType ?? ""];
      if (!connected || !account?.userId || !extension || typeof input.imageBase64 !== "string" || input.imageBase64.length > 12 * 1024 * 1024) throw new Error("微信图片格式或大小不受支持");
      const bytes = Buffer.from(input.imageBase64, "base64");
      if (!bytes.length || bytes.length > 8 * 1024 * 1024 || bytes.toString("base64") !== input.imageBase64) throw new Error("微信图片编码有误");
      const directory = path.join(CHANNEL_DATA_DIR, "outbound-attachments");
      fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
      if (fs.realpathSync(directory) !== directory) throw new Error("微信图片目录发生重定向");
      const file = path.join(directory, `${randomUUID()}.${extension}`);
      fs.writeFileSync(file, bytes, { mode: 0o600, flag: "wx" });
      await transport.sendImage(file, { recipientId: account.userId });
    } else if (input.command === "sendImage" || input.command === "sendFile") {
      const account = transport.getCredentials();
      if (!connected || !account?.userId || typeof input.path !== "string" || !path.isAbsolute(input.path)) throw new Error("微信附件回传条件不满足");
      if (input.command === "sendImage") await transport.sendImage(input.path, { recipientId: account.userId });
      else await transport.sendFile(input.path, { recipientId: account.userId });
    } else throw new Error("微信通信指令不支持");
    send({ id: input.id, ok: true, value });
  } catch (error) {
    // 服务端或传输错误可能含登录材料，跨进程只返回固定文案。
    send({ id: input.id, ok: false, error: isWechatContextTokenStaleError(error)
      ? "请先在微信发送一条新消息，恢复回复连接。"
      : "微信操作未完成，请检查连接、扫码状态或附件。" });
  }
}

process.on("message", input => { if (input && typeof input === "object" && !Array.isArray(input)) void run(input as WechatWorkerRequest); });
process.on("disconnect", () => { connected = false; process.exit(0); });
