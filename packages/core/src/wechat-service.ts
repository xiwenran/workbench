import fs from "node:fs/promises";
import path from "node:path";
import { fork, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import type { ConversationService } from "./conversation-service.js";
import { WechatConversationBridge } from "./wechat-conversation-bridge.js";
import type { WechatStatus, WechatWorkerCommand, WechatWorkerMessage } from "./wechat-types.js";

export function wechatWorkerEnvironment(root: string, inherited: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const keys = ["PATH", "HOME", "USER", "LOGNAME", "LANG", "LC_ALL", "TMPDIR", "TMP", "TEMP", "SystemRoot", "WINDIR", "ComSpec", "USERPROFILE", "LOCALAPPDATA", "APPDATA",
    "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "all_proxy", "no_proxy", "NODE_USE_ENV_PROXY"];
  return { ...Object.fromEntries(keys.filter(key => inherited[key] !== undefined).map(key => [key, inherited[key]])),
    TUYAN_WECHAT_DATA_DIR: root, ELECTRON_RUN_AS_NODE: "1" };
}

export class WechatService {
  #child?: ChildProcess;
  #starting?: Promise<void>;
  #sequence = 0;
  #pending = new Map<number, { resolve: (value: Extract<WechatWorkerMessage, { ok: true }>["value"]) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> }>();
  #bridge?: WechatConversationBridge;
  #loggedIn = false;
  #qrImage?: string;
  #loginStatus?: string;
  #error?: string;
  #senderId?: string;
  #operation = false;
  #disposed = false;
  #online = false;
  #saving: Promise<void> = Promise.resolve();
  constructor(private appDataDir: string, private conversations: ConversationService, private workerPath?: string) {}

  status(): WechatStatus {
    const state = this.#bridge?.status();
    return { available: !!this.workerPath, loggedIn: this.#loggedIn, connected: !!state?.connected && this.#online,
      connecting: !!state?.connected && !this.#online,
      threadId: state?.threadId ?? null, busy: state?.busy ?? false, queued: state?.queued ?? 0,
      awaitingApproval: state?.awaitingApproval ?? false,
      ...(this.#qrImage ? { qrImage: this.#qrImage } : {}), ...(this.#loginStatus ? { loginStatus: this.#loginStatus } : {}),
      ...(this.#error || state?.error ? { error: this.#error || state!.error! } : {}) };
  }

  async #init() {
    if (this.#disposed || !this.workerPath) throw new Error("当前入口没有工作台微信通信服务");
    if (this.#child?.connected) return;
    if (this.#starting) return this.#starting;
    this.#starting = (async () => {
      await fs.mkdir(this.appDataDir, { recursive: true });
      const root = path.join(await fs.realpath(this.appDataDir), "wechat");
      await fs.mkdir(root, { recursive: true, mode: 0o700 });
      if ((await fs.lstat(root)).isSymbolicLink() || await fs.realpath(root) !== root) throw new Error("工作台微信独立目录发生重定向");
      const child = fork(this.workerPath!, [], { stdio: ["ignore", "ignore", "ignore", "ipc"],
        env: wechatWorkerEnvironment(root) });
      this.#child = child;
      child.on("message", message => {
        if (this.#child !== child || !message || typeof message !== "object" || Array.isArray(message)) return;
        const result = message as WechatWorkerMessage;
        if ("id" in result) {
          const pending = this.#pending.get(result.id); if (!pending) return;
          clearTimeout(pending.timer); this.#pending.delete(result.id);
          if (result.ok === true) pending.resolve(result.value); else pending.reject(new Error(result.error));
        } else if (result.event === "inbound") {
          void this.#bridge?.receive(result.value).catch(async error => {
            this.#error = error instanceof Error ? error.message : "微信消息未处理";
            try { await this.#request("sendText", { text: this.#error }); } catch { this.#bridge?.close(); }
          });
        } else if (result.event === "online") { this.#online = true; this.#error = undefined; }
        else if (result.event === "offline") { this.#online = false; this.#error = result.error; }
        else if (result.event === "error") { this.#online = false; this.#error = result.error; this.#bridge?.close(); }
      });
      const stopped = () => {
        if (this.#child !== child) return;
        this.#child = undefined; this.#online = false; this.#bridge?.close();
        for (const pending of this.#pending.values()) { clearTimeout(pending.timer); pending.reject(new Error("工作台微信通信进程已断开")); }
        this.#pending.clear();
        if (!this.#disposed) this.#error = "工作台微信连接已断开，请重新连接。";
      };
      child.once("error", stopped); child.once("exit", stopped);
      const account = await this.#request("status");
      this.#loggedIn = account.loggedIn === true; this.#senderId = account.senderId;
    })();
    try { await this.#starting; } finally { this.#starting = undefined; }
  }

  #request(command: WechatWorkerCommand, fields: { text?: string; path?: string; imageBase64?: string; contentType?: string } = {}) {
    if (!this.#child?.connected) return Promise.reject(new Error("工作台微信通信进程未连接"));
    return new Promise<Extract<WechatWorkerMessage, { ok: true }>["value"]>((resolve, reject) => {
      const id = ++this.#sequence;
      const timer = setTimeout(() => { this.#pending.delete(id); reject(new Error("微信操作超时，结果未确认，请刷新状态")); }, 45_000);
      this.#pending.set(id, { resolve, reject, timer });
      this.#child!.send({ id, command, ...fields }, error => {
        if (error) { clearTimeout(timer); this.#pending.delete(id); reject(new Error("微信通信指令未发送")); }
      });
    });
  }

  async #exclusive<T>(operation: () => Promise<T>): Promise<T> {
    if (this.#operation) throw new Error("微信连接正在更新，请稍后重试");
    this.#operation = true; this.#error = undefined;
    try { return await operation(); }
    catch (error) { this.#error = error instanceof Error ? error.message : "微信操作失败"; throw error; }
    finally { this.#operation = false; }
  }

  async refresh() {
    await this.#init();
    const result = await this.#request("status"); this.#loggedIn = result.loggedIn === true; this.#senderId = result.senderId;
    return this.status();
  }
  async login() { return this.#exclusive(async () => {
    await this.#init(); if (this.#bridge?.status().connected) throw new Error("请先断开工作台微信连接");
    const result = await this.#request("login"); this.#qrImage = result.qrImage; this.#loginStatus = result.loginStatus;
    return this.status();
  }); }
  async loginPoll() { return this.#exclusive(async () => {
    await this.#init(); const result = await this.#request("loginPoll"); this.#loginStatus = result.loginStatus;
    if (result.loggedIn) { this.#loggedIn = true; this.#senderId = result.senderId; this.#qrImage = undefined; }
    if (result.loginStatus === "expired") this.#qrImage = undefined;
    return this.status();
  }); }

  #save(threadId: string, enabled: boolean, stillCurrent = () => true): Promise<void> {
    const saved = this.#saving.then(async () => {
    if (!stillCurrent()) throw new Error("微信连接已变化，未保存旧会话状态");
    const filename = path.join(this.appDataDir, "wechat-binding.json");
    try { if ((await fs.lstat(filename)).isSymbolicLink()) throw new Error("微信会话设置发生重定向"); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    const temporary = `${filename}.${randomUUID()}.tmp`;
    await fs.writeFile(temporary, JSON.stringify({ threadId, enabled }), { mode: 0o600, flag: "wx" });
    if (!stillCurrent()) throw new Error("微信连接已变化，未保存旧会话状态");
    await fs.rename(temporary, filename);
    });
    this.#saving = saved.catch(() => {});
    return saved;
  }

  async connect(threadId: string) { return this.#exclusive(async () => {
    await this.#init();
    if (typeof threadId !== "string" || !threadId || !this.#loggedIn || !this.#senderId) throw new Error("请先扫码绑定，并选择工作台会话");
    if (this.#bridge?.status().busy || this.#bridge?.status().queued) throw new Error("请先结束当前微信任务或处理待发送消息");
    const root = path.join(await fs.realpath(this.appDataDir), "wechat", "inbound-attachments");
    await fs.mkdir(root, { recursive: true, mode: 0o700 });
    const bridge: WechatConversationBridge = new WechatConversationBridge(this.conversations, {
      sendText: async text => { await this.#request("sendText", { text }); },
      sendImage: async file => { await this.#request("sendImage", { path: file }); },
      sendFile: async file => { await this.#request("sendFile", { path: file }); },
      sendImageData: async (bytes, contentType) => { await this.#request("sendImageData", { imageBase64: bytes.toString("base64"), contentType }); }
    }, root, selected => this.#save(selected, true, () => this.#bridge === bridge && bridge.status().connected));
    await bridge.bind(this.#senderId, threadId);
    this.#bridge?.close(); this.#bridge = bridge;
    try { await this.#request("connect"); await this.#save(threadId, true); }
    catch (error) { bridge.close(); await this.#request("disconnect").catch(() => {}); throw error; }
    return this.status();
  }); }

  cancelPending() { this.#bridge?.cancelQueue(); return this.status(); }

  async disconnect() { return this.#exclusive(async () => {
    const threadId = this.#bridge?.status().threadId;
    this.#bridge?.close();
    this.#online = false;
    if (this.#child?.connected) await this.#request("disconnect");
    if (threadId) await this.#save(threadId, false);
    return this.status();
  }); }

  async restore() {
    const filename = path.join(this.appDataDir, "wechat-binding.json");
    let saved: unknown;
    try {
      if ((await fs.lstat(filename)).isSymbolicLink()) throw new Error("微信会话设置发生重定向");
      saved = JSON.parse(await fs.readFile(filename, "utf8"));
    } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return; this.#error = "微信会话设置损坏或不可访问"; return; }
    const binding = saved as { threadId?: unknown; enabled?: unknown };
    if (!binding || typeof binding.threadId !== "string" || typeof binding.enabled !== "boolean") { this.#error = "微信会话设置格式有误"; return; }
    if (binding.enabled) try { await this.connect(binding.threadId); } catch { /* 连接错误已在状态中保留，不重发旧消息。 */ }
  }

  dispose() {
    this.#disposed = true; this.#bridge?.close();
    const child = this.#child; this.#child = undefined;
    for (const pending of this.#pending.values()) { clearTimeout(pending.timer); pending.reject(new Error("工作台微信通信服务已关闭")); }
    this.#pending.clear();
    if (child?.connected) child.disconnect();
  }
}
