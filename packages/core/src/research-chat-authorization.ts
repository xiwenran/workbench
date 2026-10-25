import { createHash } from "node:crypto";
import type { ConversationEvent, ConversationTurnInput } from "./conversation-types.js";

type Emit = (event: ConversationEvent) => void;
type Operation = { threadId: string; cwd: string; projectId?: string; operation: string; args: Record<string, unknown>; connectionNonce?: string };
type Pending = Operation & { key: string; message: string };
type Source = { cwd: string; projectId?: string; text: string; turnId?: string; connectionNonce?: string; used?: boolean; approvedKey?: string };
const operationKey = (operation: Operation) => JSON.stringify([operation.cwd, operation.projectId ?? null, operation.operation, Object.entries(operation.args).sort(([a], [b]) => a.localeCompare(b))]);
export const researchOperationHash = (operation: Operation): string => createHash("sha256").update(operationKey(operation)).digest("hex");
export interface ResearchUnresolvedOperation { operationHash: string; threadId: string; turnId: string; cwd: string; projectId?: string; sourceTextSha256: string; createdAt: string }
const normalize = (value: string) => value.trim().replace(/[，,。.!！\s]/g, "");
const affirm = (text: string, operation: string) => /^(?:同意|确认|允许|可以)(?:(?:本次|这次)操作|继续(?:本次|这次)操作)?$/.test(normalize(text)) || operation === "add_account" && /^(?:同意|确认|允许|可以)(?:本次|这次)登记这个账号$/.test(normalize(text));
const deny = (text: string) => /^(?:不|不要|不同意|不允许|取消|拒绝|停止)/.test(normalize(text));
function ownText(input: ConversationTurnInput): string {
  const source = input.composerSource;
  // 预填、引用及仅有旧 composerText 标记的消息不能作本人授权。
  if (!source || !source.text.trim() || source.userRanges.length !== 1 || source.userRanges[0]?.start !== 0 || source.userRanges[0]?.end !== source.text.length || !input.text.startsWith(source.text)) return "";
  return source.text.trim();
}
function directlyRequests(text: string, operation: Operation): boolean {
  if (!text) return false;
  const request = text.replace(/^(?:请帮我|帮我|请|现在|直接)\s*/, "").replace(/[。！!]$/, "").trim();
  const args = operation.args;
  const only = (keys: string[]) => Object.keys(args).every(key => keys.includes(key));
  if (operation.operation === "start_collection" && only(["source", "input"]) && args.source === "link") {
    const match = /^(?:采集|下载|收集)(?:这个链接|链接)?\s*(https?:\/\/\S+)$/.exec(request);
    return !!match && match[1] === args.input;
  }
  if (operation.operation === "add_account" && only(["name", "platform", "url"])) {
    const match = /^(?:登记|添加)账号\s+(\S+)\s+(\S+)\s+(https?:\/\/\S+)$/.exec(request);
    return !!match && match[1] === args.name && match[2] === args.platform && match[3] === args.url;
  }
  if (operation.operation === "device" && only(["platform", "action"])) {
    const match = /^(启动|开启|停止|关闭)\s*(\S+?)\s*(?:读取)?设备$/.exec(request);
    return !!match && match[2] === args.platform && (/^(启动|开启)$/.test(match[1]!) ? args.action === "start" : args.action === "stop");
  }
  return false;
}
function requestMessage(operation: Operation, confirmed = false): string {
  const label = operation.operation === "add_account" ? "登记账号" : operation.operation === "start_collection" ? "采集／下载" : operation.args.action === "start" ? "启动读取设备" : "停止读取设备";
  const impact = operation.operation === "add_account" ? "在当前项目保存账号记录" : operation.operation === "start_collection" ? "访问来源并在当前项目生成采集／下载记录及文件" : "改变该平台读取设备的运行状态";
  const names: Record<string, string> = { name: "账号名称", platform: "平台", url: "主页链接", input: "采集内容", accountId: "账号记录", source: "来源", maxPages: "最多页数", action: "操作" };
  const values: Record<string, string> = { xhs: "小红书", douyin: "抖音", start: "启动", stop: "停止", link: "公开链接", account: "已登记账号" };
  const details = Object.entries(operation.args).map(([key, value]) => `${names[key] ?? key}：${typeof value === "string" ? (["platform", "source", "action"].includes(key) ? values[value] ?? value : value) : JSON.stringify(value)}`).join("\n");
  return `${confirmed ? "已确认本次" : "需要确认本次"}${label}。\n${details}\n影响：${impact}。${confirmed ? "正在处理。" : "请在聊天中明确回复「可以，继续这次操作」或「取消」。本次确认仅用于上述操作与目标。"}`;
}

/** 仅保留当前连接的待确认对象；副作用开始前一次性消费，未知结果不自动重放。 */
export class ResearchChatAuthorization {
  #pending = new Map<string, Pending>();
  #sources = new Map<string, Source>();
  #unsettled = new Set<string>();
  beginTurn(threadId: string, cwd: string, projectId: string | undefined, input: ConversationTurnInput, connectionNonce: string | undefined, emit: Emit): void {
    const text = ownText(input), pending = this.#pending.get(threadId);
    const source: Source = { cwd, projectId, text, connectionNonce };
    if (pending && (pending.cwd !== cwd || pending.projectId !== projectId || pending.connectionNonce !== connectionNonce)) this.#pending.delete(threadId);
    else if (pending && deny(text)) {
      emit({ method: "conversation/researchAuthorization", params: { threadId, pending: false, message: "已取消本次内容雷达操作。" } });
      this.#pending.delete(threadId);
    } else if (pending && affirm(text, pending.operation)) source.approvedKey = pending.key;
    else if (pending) {
      emit({ method: "conversation/researchAuthorization", params: { threadId, pending: false, message: "先前的内容雷达操作尚未获得确认，本次未执行。需要时请重新提出具体操作。" } });
      this.#pending.delete(threadId);
    }
    this.#sources.set(threadId, source);
  }
  bindTurn(threadId: string, turnId: string): void { const source = this.#sources.get(threadId); if (source && !source.turnId) source.turnId = turnId; }
  finishStarting(threadId: string): void { if (!this.#sources.get(threadId)?.turnId) this.#sources.delete(threadId); }
  endTurn(threadId: string, turnId: string): void { if (this.#sources.get(threadId)?.turnId === turnId) this.#sources.delete(threadId); }
  clear(owns: (threadId: string) => boolean = () => true): void { for (const map of [this.#pending, this.#sources]) for (const id of map.keys()) if (owns(id)) map.delete(id); }
  settle(operation: Operation, result: unknown): void {
    if (result && typeof result === "object" && "status" in result && result.status === "unknown") return;
    this.#unsettled.delete(operationKey(operation));
  }
  consume(operation: Operation & { turnId: string }, emit: Emit): ResearchUnresolvedOperation {
    const source = this.#sources.get(operation.threadId);
    if (!source || source.turnId !== operation.turnId || source.cwd !== operation.cwd || source.projectId !== operation.projectId || !operation.connectionNonce || source.connectionNonce !== operation.connectionNonce) throw new Error("内容雷达操作缺少当前本人输入来源，请在原聊天重新说明要求");
    if (source.used) throw new Error("本次内容雷达授权已使用；请先核对执行结果，不能重复执行");
    const key = operationKey(operation), pending = this.#pending.get(operation.threadId);
    if (this.#unsettled.has(key)) throw new Error("上次同目标操作结果未知，请先读取项目记录核对；当前连接不会自动重试该操作");
    if ((pending && pending.key === key && source.approvedKey === key) || (!pending && directlyRequests(source.text, operation))) {
      // 先消费并送出状态，再交给真实执行；执行失败或结果未知也不能复用。
      source.used = true;
      emit({ method: "conversation/researchAuthorization", params: { threadId: operation.threadId, pending: false, message: requestMessage(operation, true) } });
      this.#pending.delete(operation.threadId);
      this.#unsettled.add(key);
      return { operationHash: researchOperationHash(operation), threadId: operation.threadId, turnId: operation.turnId, cwd: operation.cwd, ...(operation.projectId ? {projectId: operation.projectId} : {}), sourceTextSha256: createHash("sha256").update(source.text).digest("hex"), createdAt: new Date().toISOString() };
    }
    if (pending) throw new Error(pending.message + "操作或参数发生变化时须先取消，再重新确认。");
    const message = requestMessage(operation);
    // 发送失败即抛错；没有可见请求不能执行，也不保存为可确认对象。
    emit({ method: "conversation/researchAuthorization", params: { threadId: operation.threadId, pending: true, message } });
    this.#pending.set(operation.threadId, { ...operation, args: { ...operation.args }, key, message });
    throw new Error(message + "请将上述问题明确告知本人并等待答复；本次未执行。");
  }
}
