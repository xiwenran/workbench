import fs from "node:fs/promises";
import path from "node:path";
import type { ConversationService } from "./conversation-service.js";
import type { ConversationEvent, ConversationTurnInput } from "./conversation-types.js";

export interface WechatInbound {
  id: string;
  senderId: string;
  text: string;
  attachments: Array<{ path: string; fileName: string; kind: "image" | "file" }>;
}
export interface WechatReplyPort {
  sendText(text: string): Promise<void>;
  sendImage(file: string): Promise<void>;
  sendFile(file: string): Promise<void>;
  sendImageData?(bytes: Buffer, contentType: string): Promise<void>;
}
type Conversations = Pick<ConversationService, "readPage" | "list" | "start" | "startTurn" | "interrupt" | "compact" | "approve" | "onEvent" | "readBridgeTurnResult">;
type Question = { id: string; question: string; options?: Array<{ label: string }> };
type Approval = { requestId: string; connectionNonce?: string; turnId: string; method: string; questions?: Question[]; answers?: Record<string, { answers: string[] }>; requiresDesktop?: boolean; permissions?: Record<string, unknown> };
type Job = WechatInbound & { threadId: string };
type Active = { threadId: string; turnId?: string; connectionNonce?: string; done: Promise<void>; resolve: () => void; finishing: boolean; fileChanges: Map<string, string>; previousArtifacts: string[] };

/** 微信只操作工作台登记会话。身份和登录由独立传输实例提供，不接受浏览器任意投递。 */
export class WechatConversationBridge {
  #threadId?: string;
  #senderId?: string;
  #queue: Job[] = [];
  #active?: Active;
  #approval?: Approval;
  #seen = new Set<string>();
  #draining = false;
  #closed = false;
  #unsubscribe?: () => void;
  #sessionChoices: string[] = [];
  #lastError?: string;

  constructor(private conversations: Conversations, private port: WechatReplyPort, private attachmentRoot: string,
    private onThreadChanged?: (threadId: string) => Promise<void>) {}

  status() {
    return { threadId: this.#threadId ?? null, connected: !!this.#senderId && !this.#closed,
      busy: !!this.#active, queued: this.#queue.length, awaitingApproval: !!this.#approval, error: this.#lastError ?? null };
  }

  async bind(senderId: string, threadId: string) {
    if (!senderId || typeof senderId !== "string" || !threadId || this.#active || this.#queue.length) throw new Error("请先结束当前微信任务，再绑定工作台会话");
    await this.#owned(threadId);
    this.#senderId = senderId; this.#threadId = threadId; this.#closed = false; this.#lastError = undefined;
  }

  async #owned(threadId: string) {
    const page = await this.conversations.readPage(threadId);
    if (!page.link || page.link.threadId !== threadId || page.thread.id !== threadId || page.thread.cwd !== page.link.cwd) throw new Error("只能选择工作台登记或主动导入的会话");
    return page;
  }

  async receive(input: WechatInbound): Promise<void> {
    if (!this.#senderId || input.senderId !== this.#senderId) return;
    if (this.#closed) { await this.port.sendText("工作台微信连接已暂停，本条消息未执行。请在工作台检查任务并重新连接。"); return; }
    if (!input.id || input.id.length > 256 || typeof input.text !== "string" || !Array.isArray(input.attachments)) throw new Error("微信消息格式有误");
    if (this.#seen.has(input.id)) return;
    this.#seen.add(input.id);
    if (this.#seen.size > 500) this.#seen.delete(this.#seen.values().next().value!);
    if (input.text.trim() === "/status" || input.text.trim() === "/help") {
      await this.#command({ ...input, threadId: this.#threadId ?? "" }); return;
    }
    if (input.text.trim() === "/stop") {
      this.#queue = [];
      if (this.#active?.turnId) await this.conversations.interrupt(this.#active.threadId, this.#active.turnId);
      await this.port.sendText(this.#active ? "已请求停止当前任务，待发送消息已取消。" : "当前没有微信任务。");
      return;
    }
    if (/^\/(?:confirm|deny)$/.test(input.text.trim())) {
      const approval = this.#approval;
      if (!approval || !this.#active?.turnId || approval.turnId !== this.#active.turnId) throw new Error("当前没有可确认的审批请求");
      if (approval.questions) throw new Error("当前需要回答问题，请使用 /answer 问题编号 回答");
      const decline = input.text.trim() === "/deny";
      if (!decline && approval.requiresDesktop) throw new Error("本次操作详情未完整显示，请在工作台确认，或发送 /deny 拒绝");
      await this.conversations.approve(this.#active.threadId, approval.requestId, approval.permissions
        ? { permissions: decline ? {} : approval.permissions, scope: "turn", connectionNonce: approval.connectionNonce }
        : { decision: decline ? "decline" : "accept", connectionNonce: approval.connectionNonce });
      this.#approval = undefined;
      await this.port.sendText(decline ? "已拒绝本次操作。" : "已允许本次操作。");
      return;
    }
    const answer = /^\/answer ([1-9]) ([\s\S]+)$/.exec(input.text.trim());
    if (answer) {
      const approval = this.#approval;
      const question = approval?.questions?.[Number(answer[1]) - 1];
      if (!question || !this.#active?.turnId || approval!.turnId !== this.#active.turnId) throw new Error("当前没有对应的问题");
      const raw = answer[2]!.trim();
      const option = /^[1-9]$/.test(raw) ? question.options?.[Number(raw) - 1]?.label : undefined;
      approval!.answers ??= {};
      approval!.answers[question.id] = { answers: [option ?? raw] };
      if (approval!.questions!.every(item => approval!.answers![item.id])) {
        await this.conversations.approve(this.#active.threadId, approval!.requestId, { answers: approval!.answers, connectionNonce: approval!.connectionNonce });
        this.#approval = undefined; await this.port.sendText("回答已发送，继续处理。");
      } else await this.port.sendText("已记录，请继续回答其余问题。");
      return;
    }
    if (!this.#threadId) throw new Error("请先在工作台设置中选择微信会话");
    if (this.#queue.length >= 20) throw new Error("待发送消息已满，请等待当前任务结束");
    this.#queue.push({ ...input, attachments: structuredClone(input.attachments), threadId: this.#threadId });
    if (this.#active || this.#draining) await this.port.sendText(`消息已排队，前方还有 ${this.#queue.length - 1} 条。`);
    void this.#drain();
  }

  async #drain() {
    if (this.#draining || this.#closed) return;
    this.#draining = true;
    try {
      while (this.#queue.length && !this.#closed) {
        const job = this.#queue.shift()!;
        try {
          if (await this.#command(job)) continue;
          await this.#execute(job);
        } catch (error) {
          this.#lastError = error instanceof Error ? error.message : "微信任务处理失败";
          try { await this.port.sendText(this.#lastError); }
          catch { this.#closed = true; this.#queue = []; }
        }
      }
    } finally { this.#draining = false; }
  }

  async #command(job: Job): Promise<boolean> {
    const text = job.text.trim();
    if (!text.startsWith("/")) return false;
    if (job.attachments.length) throw new Error("会话指令请单独发送，附件另发一条消息");
    if (text === "/status") { await this.port.sendText(`工作台会话：${this.#threadId}\n任务状态：${this.#approval ? "等待确认" : this.#active ? "正在处理" : "空闲"}\n待发送：${this.#queue.length} 条`); return true; }
    if (text === "/help") {
      await this.port.sendText("发送文字、图片或文件即可继续工作台会话。\n/new 新建会话\n/sessions 查看会话\n/use 数字 切换会话\n/compact 压缩会话\n/stop 停止任务\n/confirm 允许本次审批\n/deny 拒绝本次审批\n/answer 问题编号 回答\n/status 查看状态");
      return true;
    }
    if (text === "/sessions") {
      const result = await this.conversations.list();
      this.#sessionChoices = result.threads.slice(0, 10).map(thread => thread.id);
      await this.port.sendText(this.#sessionChoices.length ? result.threads.slice(0, 10).map((thread, index) => `${index + 1}. ${typeof thread.name === "string" ? thread.name : thread.id}`).join("\n") + "\n发送 /use 数字 切换。" : "尚无工作台会话。");
      return true;
    }
    const use = /^\/use ([1-9]|10)$/.exec(text);
    if (use) {
      const selected = this.#sessionChoices[Number(use[1]) - 1];
      if (!selected) throw new Error("请先发送 /sessions，再选择列表中的会话");
      await this.#owned(selected); this.#threadId = selected;
      await this.onThreadChanged?.(selected);
      for (const queued of this.#queue) queued.threadId = selected;
      await this.port.sendText("已切换工作台会话。"); return true;
    }
    if (text === "/new") {
      const { link } = await this.#owned(job.threadId);
      const started = await this.conversations.start({ cwd: link!.cwd, ...(link!.projectId ? { projectId: link!.projectId } : {}) });
      this.#threadId = started.thread.id;
      await this.onThreadChanged?.(started.thread.id);
      for (const queued of this.#queue) queued.threadId = started.thread.id;
      await this.port.sendText("已新建工作台会话。"); return true;
    }
    if (text === "/compact") { await this.#owned(job.threadId); await this.conversations.compact(job.threadId); await this.port.sendText("已请求压缩当前会话。"); return true; }
    throw new Error("未识别的会话指令，发送 /help 查看可用指令");
  }

  async #attachments(job: Job): Promise<NonNullable<ConversationTurnInput["attachments"]>> {
    const root = await fs.realpath(this.attachmentRoot);
    const attachments: NonNullable<ConversationTurnInput["attachments"]> = [];
    if (job.attachments.length > 10) throw new Error("单条消息最多接收 10 个附件");
    for (const item of job.attachments) {
      if (!path.isAbsolute(item.path) || !["image", "file"].includes(item.kind)) throw new Error("附件路径或类型有误");
      const actual = await fs.realpath(item.path);
      if (actual !== item.path || !actual.startsWith(root + path.sep) || !(await fs.stat(actual)).isFile()) throw new Error("附件不属于工作台独立微信目录");
      attachments.push({ path: actual, name: path.basename(item.fileName), type: item.kind === "image" ? "localImage" : "mention" });
    }
    return attachments;
  }

  async #execute(job: Job) {
    const page = await this.#owned(job.threadId);
    if (typeof page.eventEpoch !== "string" || !Number.isSafeInteger(page.eventCursor)) throw new Error("工作台事件位置无法确认，微信消息未执行");
    const attachments = await this.#attachments(job);
    let resolve!: () => void;
    const done = new Promise<void>(accept => { resolve = accept; });
    const active: Active = { threadId: job.threadId, done, resolve, finishing: false, fileChanges: new Map(), previousArtifacts: [...(page.link?.artifactPaths ?? [])] };
    this.#active = active;
    const early: ConversationEvent[] = [];
    this.#unsubscribe = this.conversations.onEvent(job.threadId, event => {
      if (this.#active !== active) return;
      if (!active.turnId) early.push(event);
      else void this.#event(active, event);
    }, `${page.eventEpoch}:${page.eventCursor}`);
    try {
      const result = await this.conversations.startTurn(job.threadId, { text: job.text.trim() || "处理本条消息的附件。", attachments });
      active.turnId = result.turnId;
      for (const event of early) await this.#event(active, event);
      await done;
    } finally {
      this.#unsubscribe?.(); this.#unsubscribe = undefined;
      if (this.#active === active) { this.#active = undefined; this.#approval = undefined; }
    }
  }

  async #event(active: Active, event: ConversationEvent) {
    if (this.#active !== active) return;
    if (event.method === "serverRequest/resolved") {
      if (this.#approval?.requestId === String(event.params.requestId) && this.#approval.connectionNonce === event.connectionNonce) this.#approval = undefined;
      return;
    }
    if (event.method === "conversation/connectionLost") {
      if (!active.connectionNonce || event.connectionNonce !== active.connectionNonce) return;
      this.#approval = undefined;
      this.#lastError = "工作台执行连接已中断，审批已失效。待发送消息保留，请在工作台检查当前任务后处理。";
      this.#closed = true; active.resolve();
      try { await this.port.sendText(this.#lastError); } catch { /* 本地状态仍保留断线错误和待发送数量。 */ }
      return;
    }
    const turnId = typeof event.params.turnId === "string" ? event.params.turnId
      : (event.params.turn as { id?: string } | undefined)?.id;
    if (this.#active !== active || turnId !== active.turnId) return;
    if (event.connectionNonce) {
      if (active.connectionNonce && active.connectionNonce !== event.connectionNonce) return;
      active.connectionNonce = event.connectionNonce;
    }
    try {
      const item = event.params.item as { id?: string; type?: string; changes?: unknown } | undefined;
      if ((event.method === "item/started" || event.method === "item/completed") && item?.type === "fileChange" && typeof item.id === "string" && Array.isArray(item.changes)) {
        active.fileChanges.set(item.id, JSON.stringify(item.changes, null, 2));
      } else if (event.method === "item/tool/requestUserInput" && event.requestId) {
        const questions = event.params.questions as Question[];
        if (!Array.isArray(questions) || !questions.length || questions.length > 9 || questions.some(question => typeof question.id !== "string" || typeof question.question !== "string")) throw new Error("微信问题格式无法确认，请在工作台回答");
        this.#approval = { requestId: event.requestId, connectionNonce: event.connectionNonce, turnId: active.turnId!, method: event.method, questions: structuredClone(questions) };
        await this.port.sendText(questions.map((question, index) => `${index + 1}. ${question.question}\n${question.options?.map((option, i) => `  ${i + 1}）${option.label}`).join("\n") ?? ""}`).join("\n") + "\n发送 /answer 问题编号 回答（或选项数字）。");
      } else if (/\/requestApproval$/.test(event.method) && event.requestId) {
        const command = typeof event.params.command === "string" ? event.params.command : Array.isArray(event.params.command) ? event.params.command.join(" ") : undefined;
        const changes = typeof event.params.itemId === "string" ? active.fileChanges.get(event.params.itemId) : undefined;
        const permissions = event.method === "item/permissions/requestApproval" && event.params.permissions && typeof event.params.permissions === "object" && !Array.isArray(event.params.permissions)
          ? event.params.permissions as Record<string, unknown> : undefined;
        const detail = command ?? changes ?? (permissions ? JSON.stringify(permissions, null, 2) : undefined);
        const requiresDesktop = !detail || detail.length > 8000;
        this.#approval = { requestId: event.requestId, connectionNonce: event.connectionNonce, turnId: active.turnId!, method: event.method, requiresDesktop, ...(permissions ? { permissions: structuredClone(permissions) } : {}) };
        await this.port.sendText(requiresDesktop
          ? "需要确认操作，但微信未取得完整详情。请在工作台查看并确认；也可发送 /deny 拒绝。"
          : `需要确认：\n${detail}\n/confirm 允许本次操作；/deny 拒绝。`);
      } else if (event.method === "turn/completed" && !active.finishing) {
        active.finishing = true;
        const result = await this.conversations.readBridgeTurnResult(active.threadId, active.turnId!, active.previousArtifacts);
        if (result.text) await this.port.sendText(result.text);
        else await this.port.sendText(result.status === "completed" ? "本次任务已结束，没有文字回复。" : "本次任务已停止或失败，请在工作台查看详情。");
        for (const artifact of result.artifacts) {
          if (artifact.kind === "image") await this.port.sendImage(artifact.path);
          else await this.port.sendFile(artifact.path);
        }
        for (const image of result.images ?? []) {
          if (!this.port.sendImageData) throw new Error("微信图片回传服务不可用");
          await this.port.sendImageData(image.bytes, image.contentType);
        }
        active.resolve();
      }
    } catch (error) {
      this.#lastError = error instanceof Error ? error.message : "微信结果回传失败";
      this.#closed = true; active.resolve();
      try { await this.port.sendText(`本轮结果回传未完成：${this.#lastError}。待发送消息已保留，请在工作台处理。`); } catch { /* 断线状态仍可在工作台查看。 */ }
    }
  }

  close() {
    this.#closed = true; this.#senderId = undefined; this.#queue = [];
    this.#unsubscribe?.(); this.#unsubscribe = undefined; this.#approval = undefined;
    this.#active?.resolve();
  }

  cancelQueue() { const cancelled = this.#queue.length; this.#queue = []; return { cancelled }; }
}
