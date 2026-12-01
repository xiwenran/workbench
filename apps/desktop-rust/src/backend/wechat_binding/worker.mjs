import fs from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { createInterface } from "node:readline";
import QRCode from "./qr/index.cjs";
import {
  WeChatTransport, classifyWechatTransportError, isWechatContextTokenStaleError,
} from "./wechat-transport.mts";
import {
  CREDENTIALS_FILE, ensureChannelDataDir,
} from "./channel-config.mts";

const BASE = "https://ilinkai.weixin.qq.com";
const MEDIA = "https://novac2c.cdn.weixin.qq.com";
const nativeFetch = globalThis.fetch;
let receivedUpdate = false;
globalThis.fetch = async (input, options) => {
  const url = new URL(input);
  if (![BASE, MEDIA].includes(url.origin) || url.username || url.password) throw new Error("unexpected destination");
  const response = await nativeFetch(url, {
    ...options, redirect: "error", signal: options?.signal ?? AbortSignal.timeout(35_000),
  });
  if (url.origin === BASE && url.pathname === "/ilink/bot/getupdates" && response.ok) receivedUpdate = true;
  return response;
};
const transport = new WeChatTransport({ log() {}, logError() {} });
const send = value => process.stdout.write(JSON.stringify(value) + "\n");
let ticket;
let connection;
let polling;

function account() {
  ensureChannelDataDir();
  const saved = transport.getCredentials();
  if (!saved) return null;
  if (!saved.userId || !saved.accountId || !saved.token || ![BASE, BASE + "/"].includes(saved.baseUrl)) {
    throw new Error("invalid account");
  }
  return saved;
}

function current(session) {
  if (!session || connection !== session) throw new Error("not connected");
  const saved = account();
  if (!saved || saved.userId !== session.userId || saved.accountId !== session.accountId ||
      saved.token !== session.token) throw new Error("account changed");
  return saved;
}

async function request(endpoint, headers) {
  const response = await fetch(new URL(endpoint, BASE), {
    headers, redirect: "error", signal: AbortSignal.timeout(35_000),
  });
  if (!response.ok) throw new Error("unexpected response");
  return response.json();
}

function qrImage(text) {
  if (typeof text !== "string" || !text.length || text.length > 2048) throw new Error("invalid QR");
  const code = new QRCode(-1, 1);
  code.addData(text);
  code.make();
  const size = code.getModuleCount();
  const cells = [];
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) if (code.isDark(y, x)) cells.push(`M${x + 4},${y + 4}h1v1h-1z`);
  }
  const view = size + 8;
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${view} ${view}" shape-rendering="crispEdges"><path fill="white" d="M0,0h${view}v${view}H0z"/><path fill="black" d="${cells.join("")}"/></svg>`;
  return "data:image/svg+xml;base64," + Buffer.from(svg).toString("base64");
}

async function poll(session) {
  let online = false;
  while (connection === session) {
    try {
      current(session);
      receivedUpdate = false;
      const { messages } = await transport.pollMessages({ minCreatedAtMs: session.startedAt, timeoutMs: 40_000 });
      if (connection !== session) return;
      current(session);
      if (!online && receivedUpdate) { online = true; send({ event: "online" }); }
      for (const message of messages) {
        if (message.senderId !== session.userId) continue;
        const id = createHash("sha256").update(JSON.stringify([
          session.accountId, message.sessionId, message.createdAtMs, message.text,
          message.attachments.map(item => item.fileName),
        ])).digest("hex");
        send({
          event: "inbound",
          value: {
            id, senderId: session.userId, text: message.text,
            createdAtMs: Number.isSafeInteger(message.createdAtMs) && message.createdAtMs > 0
              ? message.createdAtMs : undefined,
            attachments: message.attachments.map(({ path, fileName, kind }) => ({ path, fileName, kind })),
          },
        });
      }
    } catch (error) {
      if (connection !== session) return;
      if (!classifyWechatTransportError(error).retryable) {
        connection = undefined;
        send({ event: "error", error: "微信连接已停止，请检查网络或重新扫码。" });
        return;
      }
      if (online) {
        online = false;
        send({ event: "offline", error: "微信网络连接中断，正在重连。" });
      }
      await new Promise(resolve => setTimeout(resolve, 1000));
    }
  }
}

async function run({ command, text, path }) {
  if (command === "status") {
    const saved = account();
    return { loggedIn: !!saved, senderId: saved?.userId };
  }
  if (command === "login") {
    if (connection) throw new Error("already connected");
    ticket = undefined;
    const result = await request("/ilink/bot/get_bot_qrcode?bot_type=3");
    if (typeof result.qrcode !== "string" || !result.qrcode || result.qrcode.length > 2048) throw new Error("invalid ticket");
    const image = qrImage(result.qrcode_img_content);
    ticket = result.qrcode;
    return { qrImage: image, loginStatus: "wait" };
  }
  if (command === "loginPoll") {
    if (!ticket || connection) throw new Error("missing ticket");
    const result = await request("/ilink/bot/get_qrcode_status?qrcode=" + encodeURIComponent(ticket), {
      "iLink-App-ClientVersion": "1",
    });
    if (!["wait", "scaned", "confirmed", "expired"].includes(result.status)) throw new Error("invalid scan status");
    if (result.status === "expired") ticket = undefined;
    if (result.status !== "confirmed") return { loginStatus: result.status };
    if (![result.bot_token, result.ilink_bot_id, result.ilink_user_id].every(value => typeof value === "string" && value.length > 0) ||
        (result.baseurl !== undefined && ![BASE, BASE + "/"].includes(result.baseurl))) throw new Error("invalid authentication");
    ensureChannelDataDir();
    const temporary = `${CREDENTIALS_FILE}.${randomUUID()}.tmp`;
    fs.writeFileSync(temporary, JSON.stringify({
      token: result.bot_token, baseUrl: BASE, accountId: result.ilink_bot_id,
      userId: result.ilink_user_id, savedAt: new Date().toISOString(),
    }), { mode: 0o600, flag: "wx" });
    fs.renameSync(temporary, CREDENTIALS_FILE);
    ticket = undefined;
    transport.resetSyncState({ clearContextCache: true });
    return { loggedIn: true, senderId: result.ilink_user_id, loginStatus: "confirmed" };
  }
  if (command === "connect") {
    const saved = account();
    if (!saved || ticket || connection) throw new Error("connection unavailable");
    if (polling) await polling;
    connection = { ...saved, startedAt: Date.now() };
    polling = poll(connection);
    return { loggedIn: true, senderId: saved.userId };
  }
  if (command === "disconnect") {
    connection = undefined;
    ticket = undefined;
    return {};
  }
  const session = connection;
  const saved = current(session);
  if (command === "sendText" && typeof text === "string" && text.length <= 200_000) {
    const characters = Array.from(text);
    for (let start = 0; start < characters.length; start += 3500) {
      current(session);
      await transport.sendText(saved.userId, characters.slice(start, start + 3500).join(""));
    }
  } else if (command === "sendImage" && typeof path === "string") {
    await transport.sendImage(path, { recipientId: saved.userId });
  } else if (command === "sendFile" && typeof path === "string") {
    await transport.sendFile(path, { recipientId: saved.userId });
  } else { throw new Error("unknown command"); }
  return {};
}

const wire = createInterface({ input: process.stdin, terminal: false });
wire.on("line", line => {
  let input;
  try { input = JSON.parse(line); } catch { process.exit(1); }
  if (!Number.isSafeInteger(input?.id) || input.id < 1) return;
  void run(input).then(value => send({ id: input.id, ok: true, value }), error => send({
    id: input.id, ok: false, error: isWechatContextTokenStaleError(error)
      ? "请先在微信发送一条新消息，恢复回复连接。"
      : "微信操作未完成，请检查连接或扫码状态。",
  }));
});
wire.once("close", () => process.exit(0));
