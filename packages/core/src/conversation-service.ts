import fs from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { CodexConversationClient } from "./codex-conversation-client.js";
import { listProjectContents } from "./project-content-store.js";
import type { WorkbenchService } from "./workbench-service.js";
import type {
  CodexThread, ConversationApprovalInput, ConversationEvent, ConversationLink,
  ConversationListResult, ConversationPreferences, ConversationReadResult, ConversationStartInput,
  ConversationToolResult, ConversationTurnInput
} from "./conversation-types.js";

const DEFAULT_MODEL = "gpt-6-sol";
const MAX_PREFERENCES = 500;

export class InvalidConversationPreferencesError extends Error {}

function preferences(value: unknown): ConversationPreferences {
  const invalid = (message: string): never => { throw new InvalidConversationPreferencesError(`会话偏好无效：${message}`); };
  if (!value || typeof value !== "object" || Array.isArray(value)) invalid("必须是对象");
  const input = value as Record<string, unknown>;
  if (Object.keys(input).some((key) => !["pinnedThreads", "collapsedCwds"].includes(key))) invalid("包含未知字段");
  if (!Array.isArray(input.pinnedThreads) || !Array.isArray(input.collapsedCwds)) invalid("列表格式错误");
  const pinnedInput = input.pinnedThreads as unknown[];
  const collapsedInput = input.collapsedCwds as unknown[];
  if (pinnedInput.length > MAX_PREFERENCES || collapsedInput.length > MAX_PREFERENCES) invalid("列表超过上限");
  const pinnedThreads: ConversationPreferences["pinnedThreads"] = [];
  const ids = new Set<string>();
  for (const item of pinnedInput) {
    if (!item || typeof item !== "object" || Array.isArray(item)) invalid("置顶项格式错误");
    const entry = item as Record<string, unknown>;
    if (Object.keys(entry).some((key) => !["id", "title", "cwd"].includes(key))) invalid("置顶项包含未知字段");
    if (typeof entry.id !== "string" || !entry.id.trim() || entry.id.length > 256) invalid("会话 ID 无效");
    if (typeof entry.title !== "string" || entry.title.length > 160) invalid("标题不能超过 160 字符");
    if (typeof entry.cwd !== "string" || !path.isAbsolute(entry.cwd)) invalid("工作目录必须是绝对路径");
    const { id, title, cwd } = entry as { id: string; title: string; cwd: string };
    if (!ids.has(id)) {
      ids.add(id);
      pinnedThreads.push({ id, title, cwd });
    }
  }
  const collapsedCwds: string[] = [];
  const cwds = new Set<string>();
  for (const cwd of collapsedInput) {
    if (typeof cwd !== "string" || !path.isAbsolute(cwd)) invalid("折叠目录必须是绝对路径");
    const absoluteCwd = cwd as string;
    if (!cwds.has(absoluteCwd)) { cwds.add(absoluteCwd); collapsedCwds.push(absoluteCwd); }
  }
  return { pinnedThreads, collapsedCwds };
}
type ToolWorkbench = Pick<WorkbenchService,
  "getProject" | "listProjectArtifacts" | "listVisualCatalogs" | "runCatalogVisualSkill" | "generateAiImages">;
type DynamicToolRequest = { threadId: string; tool: string; arguments: unknown };
type DynamicToolSpec = { type: "function"; name: string; description: string; inputSchema: Record<string, unknown> };

const PROJECT_TOOL_NAMES = ["tuyan_list_contents", "tuyan_project_artifacts", "tuyan_generate_visual", "tuyan_generate_image"] as const;
const EMPTY_ARGS = { type: "object", properties: {}, additionalProperties: false };
const TOOL_SPECS: DynamicToolSpec[] = [
  { type: "function", name: "tuyan_list_contents", description: "列出当前图言项目中的正文与已生成内容。", inputSchema: EMPTY_ARGS },
  { type: "function", name: "tuyan_project_artifacts", description: "列出当前图言项目的图片、幻灯片和文字工具产物。", inputSchema: EMPTY_ARGS },
  { type: "function", name: "tuyan_generate_visual", description: "按图言已有视觉目录技能生成当前项目产物。只在用户要求生成时调用。", inputSchema: {
    type: "object", additionalProperties: false, required: ["skillName", "dimensions"],
    properties: { skillName: { type: "string" }, dimensions: { type: "object", additionalProperties: { type: "string" } },
      aspectRatio: { type: "string" }, articleContext: { type: "string" }, extraRequirements: { type: "string" },
      sourceMode: { type: "string", enum: ["project", "paste"] } }
  } },
  { type: "function", name: "tuyan_generate_image", description: "用图言当前出图服务给当前项目生成图片。只在用户要求生成时调用。", inputSchema: {
    type: "object", additionalProperties: false, required: ["prompt", "count", "aspectRatio"],
    properties: { prompt: { type: "string" }, count: { type: "integer", minimum: 1, maximum: 4 },
      aspectRatio: { type: "string", enum: ["1:1", "3:2", "2:3"] } }
  } }
];

function objectArgs(value: unknown, allowed: readonly string[]): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("工具参数必须是对象");
  const args = value as Record<string, unknown>;
  const unknown = Object.keys(args).find((key) => !allowed.includes(key));
  if (unknown) throw new Error(`工具参数不支持 ${unknown}`);
  return args;
}

function requiredString(value: unknown, label: string): string {
  if (typeof value !== "string" || !value.trim()) throw new Error(`${label} 不能为空`);
  return value.trim();
}

function optionalString(value: unknown, label: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string") throw new Error(`${label} 必须是文字`);
  return value;
}

export class ConversationService {
  readonly client: CodexConversationClient;
  #linksPath: string;
  #preferencesPath: string;
  #loaded = false;
  #loading?: Promise<void>;
  #saving: Promise<void> = Promise.resolve();
  #preferencesSaving: Promise<void> = Promise.resolve();
  #links = new Map<string, ConversationLink>();
  #loadedThreads = new Set<string>();
  #newThreads = new Map<string, CodexThread>();
  #turnLocks = new Map<string, Promise<void>>();
  #ownTurns = new Map<string, string>();
  #startingTurns = new Set<string>();
  #completedBeforeStart = new Map<string, string>();
  #events = new Map<string, ConversationEvent[]>();
  #listRequests = new Map<string, Promise<ConversationListResult>>();
  #workbench?: ToolWorkbench;

  constructor(appDataDir: string, client = new CodexConversationClient(), workbench?: ToolWorkbench) {
    this.client = client;
    this.#linksPath = path.join(appDataDir, "conversation-links.json");
    this.#preferencesPath = path.join(appDataDir, "conversation-preferences.json");
    this.#workbench = workbench;
    this.client.on("event", (event: ConversationEvent) => {
      const threadId = event.params.threadId as string | undefined;
      if (!threadId) return;
      const buffer = this.#events.get(threadId) ?? [];
      buffer.push(event);
      if (buffer.length > 100) buffer.shift();
      this.#events.set(threadId, buffer);
      if (event.method === "turn/completed") {
        const turnId = (event.params.turn as { id?: unknown } | undefined)?.id;
        if (typeof turnId === "string") {
          if (this.#ownTurns.get(threadId) === turnId) this.#ownTurns.delete(threadId);
          if (this.#startingTurns.has(threadId)) this.#completedBeforeStart.set(threadId, turnId);
        }
      }
      if (event.method === "item/tool/call" && event.requestId) {
        void this.#handleToolCall(event.requestId, event.params as DynamicToolRequest);
      }
    });
    this.client.on("disconnect", () => {
      this.#loadedThreads.clear();
      this.#newThreads.clear();
      this.#ownTurns.clear();
    });
  }

  async #loadLinks(): Promise<void> {
    if (this.#loaded) return;
    this.#loading ??= (async () => {
      try {
        const links = JSON.parse(await fs.readFile(this.#linksPath, "utf8")) as ConversationLink[];
        if (!Array.isArray(links)) throw new Error("会话关联索引格式错误");
        this.#links = new Map(links.map((link) => [link.threadId, link]));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
      this.#loaded = true;
    })();
    try { await this.#loading; } finally { this.#loading = undefined; }
  }

  async #saveLinks(): Promise<void> {
    const snapshot = JSON.stringify([...this.#links.values()], null, 2);
    this.#saving = this.#saving.catch(() => {}).then(async () => {
      await fs.mkdir(path.dirname(this.#linksPath), { recursive: true });
      const temp = `${this.#linksPath}.${randomUUID()}.tmp`;
      await fs.writeFile(temp, snapshot, "utf8");
      await fs.rename(temp, this.#linksPath);
    });
    await this.#saving;
  }

  async list(cwd?: string, cursor?: string, scan = false): Promise<ConversationListResult> {
    const key = JSON.stringify([cwd ?? null, cursor ?? null, scan]);
    const existing = this.#listRequests.get(key);
    if (existing) return existing;
    const request = this.client.request<{ data: CodexThread[]; nextCursor?: string | null }>("thread/list", {
      ...(cwd ? { cwd } : {}),
      ...(cursor ? { cursor } : {}),
      limit: 30,
      sortKey: "recency_at",
      sourceKinds: ["cli", "vscode", "appServer"],
      useStateDbOnly: !scan
    }).then((response) => ({ threads: response.data, nextCursor: response.nextCursor ?? null }));
    this.#listRequests.set(key, request);
    try { return await request; }
    finally { if (this.#listRequests.get(key) === request) this.#listRequests.delete(key); }
  }

  async getPreferences(): Promise<ConversationPreferences> {
    await this.#preferencesSaving;
    let data: string;
    try { data = await fs.readFile(this.#preferencesPath, "utf8"); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return { pinnedThreads: [], collapsedCwds: [] };
      throw error;
    }
    try { return preferences(JSON.parse(data)); }
    catch (error) {
      if (error instanceof SyntaxError || error instanceof InvalidConversationPreferencesError) {
        throw new Error("会话偏好文件格式错误");
      }
      throw error;
    }
  }

  async setPreferences(value: unknown): Promise<ConversationPreferences> {
    const next = preferences(value);
    const snapshot = JSON.stringify(next, null, 2);
    this.#preferencesSaving = this.#preferencesSaving.catch(() => {}).then(async () => {
      await fs.mkdir(path.dirname(this.#preferencesPath), { recursive: true });
      const temp = `${this.#preferencesPath}.${randomUUID()}.tmp`;
      await fs.writeFile(temp, snapshot, "utf8");
      await fs.rename(temp, this.#preferencesPath);
    });
    await this.#preferencesSaving;
    return next;
  }

  async start(input: ConversationStartInput): Promise<{ thread: CodexThread; link: ConversationLink }> {
    if (!path.isAbsolute(input.cwd)) throw new Error("cwd 必须是绝对路径");
    const response = await this.client.request<{ thread: CodexThread }>("thread/start", {
      cwd: input.cwd,
      model: input.model ?? DEFAULT_MODEL,
      sandbox: "workspace-write",
      approvalPolicy: "on-request",
      config: { model_reasoning_effort: "medium" },
      ...(input.projectId ? { dynamicTools: TOOL_SPECS } : {})
    });
    const link: ConversationLink = {
      threadId: response.thread.id,
      cwd: input.cwd,
      ...(input.projectId ? { projectId: input.projectId } : {}),
      createdAt: new Date().toISOString()
    };
    await this.#loadLinks();
    this.#links.set(link.threadId, link);
    await this.#saveLinks();
    this.#loadedThreads.add(link.threadId);
    this.#newThreads.set(link.threadId, response.thread);
    return { thread: response.thread, link };
  }

  async read(threadId: string): Promise<ConversationReadResult> {
    const response = await this.client.request<{ thread: CodexThread }>("thread/read", { threadId, includeTurns: true });
    await this.#loadLinks();
    return { thread: response.thread, turns: response.thread.turns ?? [], link: this.#links.get(threadId) };
  }

  async startTurn(threadId: string, input: ConversationTurnInput): Promise<{ turnId: string }> {
    if (!input.text?.trim()) throw new Error("请输入消息");
    const previous = this.#turnLocks.get(threadId) ?? Promise.resolve();
    let unlock!: () => void;
    const currentLock = new Promise<void>((resolve) => { unlock = resolve; });
    this.#turnLocks.set(threadId, currentLock);
    await previous;
    try {
      const newThread = this.#newThreads.get(threadId);
      const newStatus = newThread?.status;
      const isNewIdleThread = newThread && Array.isArray(newThread.turns) && newThread.turns.length === 0 && newStatus &&
        typeof newStatus === "object" && (newStatus.type === "idle" || newStatus.type === "notLoaded");
      const current: ConversationReadResult = isNewIdleThread
        ? { thread: newThread, turns: [] }
        : await this.read(threadId);
      const last = current.turns.at(-1);
      const status = current.thread.status;
      if (last && !["completed", "failed", "interrupted", "cancelled"].includes(last.status)) {
        throw new Error("此 Codex 会话仍有进行中的回合，请等待完成后再发送");
      }
      if (typeof status !== "object" || !status || status.type === "active" || status.type === "systemError" ||
          (status.type !== "idle" && status.type !== "notLoaded")) {
        throw new Error("无法确认此 Codex 会话已空闲，请在原入口处理后再续接");
      }
      const skills = input.skillPaths ?? [];
      if (!Array.isArray(skills)) throw new Error("Skill 列表格式无效");
      if (skills.length) {
        const cwd = current.thread.cwd;
        if (typeof cwd !== "string" || !path.isAbsolute(cwd)) throw new Error("无法确认会话工作目录，拒绝附加 Skill");
        const available = await this.skills(cwd);
        const selected = new Set<string>();
        for (const skill of skills) {
          if (!skill || typeof skill.name !== "string" || typeof skill.path !== "string" ||
              !available.some((item) => item.name === skill.name && item.path === skill.path)) {
            throw new Error("Skill 名称和路径不属于此会话工作目录的可用清单");
          }
          const key = `${skill.name}\0${skill.path}`;
          if (selected.has(key)) throw new Error("Skill 不可重复选择");
          selected.add(key);
        }
      }
      if (!this.#loadedThreads.has(threadId)) {
        await this.client.request("thread/resume", { threadId });
        this.#loadedThreads.add(threadId);
      }
      this.#newThreads.delete(threadId);
      this.#startingTurns.add(threadId);
      try {
        const response = await this.client.request<{ turn: { id: string } }>("turn/start", {
          threadId,
          input: [{ type: "text", text: input.text }, ...skills.map(({ name, path }) => ({ type: "skill", name, path }))]
        });
        const turnId = response.turn.id;
        if (this.#completedBeforeStart.get(threadId) !== turnId) this.#ownTurns.set(threadId, turnId);
        return { turnId };
      } finally {
        this.#startingTurns.delete(threadId);
        this.#completedBeforeStart.delete(threadId);
      }
    } finally {
      unlock();
      if (this.#turnLocks.get(threadId) === currentLock) this.#turnLocks.delete(threadId);
    }
  }

  async interrupt(threadId: string): Promise<void> {
    const ownTurnId = this.#ownTurns.get(threadId);
    if (ownTurnId) {
      this.#ownTurns.delete(threadId);
      await this.client.request("turn/interrupt", { threadId, turnId: ownTurnId });
      return;
    }
    const current = await this.read(threadId);
    const last = current.turns.at(-1);
    if (!last || last.status !== "inProgress") throw new Error("此会话没有正在运行的回合");
    await this.client.request("turn/interrupt", { threadId, turnId: last.id });
  }

  async skills(cwd: string): Promise<Array<{ name: string; description?: string; path?: string }>> {
    if (!path.isAbsolute(cwd)) throw new Error("cwd 必须是绝对路径");
    const response = await this.client.request<{ data: Array<{ cwd: string; skills: Array<{ name: string; description?: string; path?: string }> }> }>("skills/list", { cwds: [cwd] });
    return response.data.filter((entry) => entry.cwd === cwd)
      .flatMap((entry) => entry.skills.map(({ name, description, path }) => ({ name, description, path })));
  }

  async runTool(threadId: string, tool: string, rawArgs: unknown): Promise<ConversationToolResult> {
    if (!(PROJECT_TOOL_NAMES as readonly string[]).includes(tool)) throw new Error(`图言工具不存在：${tool}`);
    await this.#loadLinks();
    const link = this.#links.get(threadId);
    if (!link?.projectId) throw new Error("此会话未关联图言项目，请先选择项目再使用图言工具");
    const workbench = this.#workbench;
    if (!workbench) throw new Error("图言工作台服务不可用");
    const project = await workbench.getProject(link.projectId);

    if (tool === "tuyan_list_contents") {
      objectArgs(rawArgs, []);
      const items = await listProjectContents(project.path);
      return { summary: `当前项目有 ${items.length} 项内容`, artifactPaths: [], items };
    }
    if (tool === "tuyan_project_artifacts") {
      objectArgs(rawArgs, []);
      const entries = await workbench.listProjectArtifacts(link.projectId);
      const artifacts = entries.map((entry) => entry.kind === "visual"
        ? { id: entry.id, kind: entry.kind, skillName: entry.skillName, timestamp: entry.timestamp,
            imagePaths: entry.imagePaths, promptPaths: entry.promptPaths, pptxPaths: entry.pptxPaths }
        : { id: entry.id, kind: entry.kind, fileName: entry.fileName, path: entry.path, timestamp: entry.timestamp });
      return { summary: `当前项目有 ${artifacts.length} 组产物`, artifactPaths: [], artifacts };
    }
    if (tool === "tuyan_generate_image") {
      const args = objectArgs(rawArgs, ["prompt", "count", "aspectRatio"]);
      const prompt = requiredString(args.prompt, "图片描述");
      if (!Number.isInteger(args.count) || (args.count as number) < 1 || (args.count as number) > 4) {
        throw new Error("生成数量必须为 1 到 4");
      }
      if (args.aspectRatio !== "1:1" && args.aspectRatio !== "3:2" && args.aspectRatio !== "2:3") {
        throw new Error("图片比例只能是 1:1、3:2 或 2:3");
      }
      const result = await workbench.generateAiImages({ projectId: link.projectId, prompt,
        count: args.count as number, aspectRatio: args.aspectRatio });
      const artifactPaths = [...result.imagePaths, ...result.promptPaths];
      await this.#recordArtifacts(link, project.path, artifactPaths);
      return { summary: `已生成 ${result.imagePaths.length} 张图片`, artifactPaths,
        imagePaths: result.imagePaths, promptPaths: result.promptPaths };
    }

    const args = objectArgs(rawArgs, ["skillName", "dimensions", "aspectRatio", "articleContext", "extraRequirements", "sourceMode"]);
    const skillName = requiredString(args.skillName, "视觉技能");
    const catalog = workbench.listVisualCatalogs().find((item) => item.skillName === skillName && item.kind === "visual");
    if (!catalog) throw new Error(`不是可用的视觉技能：${skillName}`);
    if (!args.dimensions || typeof args.dimensions !== "object" || Array.isArray(args.dimensions)) {
      throw new Error("视觉维度必须是对象");
    }
    const dimensions = { ...(args.dimensions as Record<string, unknown>) };
    for (const key of Object.keys(dimensions)) {
      const dimension = catalog.dimensions.find((item) => item.key === key);
      if (!dimension || typeof dimensions[key] !== "string" || !dimension.options.some((option) => option.value === dimensions[key])) {
        throw new Error(`视觉维度 ${key} 的选项无效`);
      }
    }
    for (const dimension of catalog.dimensions) {
      if (dimensions[dimension.key] === undefined && dimension.default !== undefined) dimensions[dimension.key] = dimension.default;
      if (dimension.required && dimensions[dimension.key] === undefined) throw new Error(`视觉维度 ${dimension.key} 不能为空`);
    }
    const aspectRatio = optionalString(args.aspectRatio, "图片比例");
    if (aspectRatio && !catalog.aspectRatios.some((item) => item.value === aspectRatio)) throw new Error("图片比例不受该视觉技能支持");
    const articleContext = optionalString(args.articleContext, "文章内容");
    const extraRequirements = optionalString(args.extraRequirements, "补充要求");
    const sourceMode = args.sourceMode === undefined ? undefined : args.sourceMode;
    if (sourceMode !== undefined && sourceMode !== "project" && sourceMode !== "paste") throw new Error("内容来源无效");
    if (sourceMode === "paste" && !articleContext?.trim()) throw new Error("粘贴内容不能为空");
    const result = await workbench.runCatalogVisualSkill({ projectId: link.projectId, skillName,
      dimensions: dimensions as Record<string, string>, aspectRatio, articleContext, extraRequirements,
      sourceMode: sourceMode as "project" | "paste" | undefined });
    if (result.task.status !== "completed") throw new Error(result.task.error ?? "视觉生成失败");
    const artifactPaths = [...result.imagePaths, ...result.promptFilePaths, ...(result.pptxPath ? [result.pptxPath] : [])];
    await this.#recordArtifacts(link, project.path, artifactPaths);
    return { summary: `视觉技能 ${skillName} 已生成 ${result.imagePaths.length} 张图片`, artifactPaths,
      imagePaths: result.imagePaths, promptPaths: result.promptFilePaths, pptxPath: result.pptxPath };
  }

  async #recordArtifacts(link: ConversationLink, projectPath: string, paths: string[]): Promise<void> {
    const projectRoot = await fs.realpath(projectPath);
    for (const candidate of paths) {
      const actual = await fs.realpath(candidate);
      const relative = path.relative(projectRoot, actual);
      if (relative.startsWith("..") || path.isAbsolute(relative)) throw new Error("产物路径不属于当前图言项目");
    }
    link.artifactPaths = [...new Set([...(link.artifactPaths ?? []), ...paths])];
    await this.#saveLinks();
  }

  async #handleToolCall(requestId: string, request: DynamicToolRequest): Promise<void> {
    try {
      const result = await this.runTool(request.threadId, request.tool, request.arguments);
      this.client.respond(request.threadId, requestId, {
        success: true, contentItems: [{ type: "inputText", text: JSON.stringify(result) }]
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      try {
        this.client.respond(request.threadId, requestId, {
          success: false, contentItems: [{ type: "inputText", text: message }]
        });
      } catch { /* 连接断开时原生请求已经失效。 */ }
    }
  }

  approve(threadId: string, requestId: string, input: ConversationApprovalInput): void {
    const result = input.answers ? { answers: input.answers }
      : input.permissions ? { permissions: input.permissions, scope: input.scope ?? "turn" }
      : { decision: input.decision };
    if (!input.answers && !input.permissions && !input.decision) throw new Error("审批决定不能为空");
    this.client.respondApproval(threadId, requestId, result);
  }

  onEvent(threadId: string, listener: (event: ConversationEvent) => void): () => void {
    const filtered = (event: ConversationEvent) => {
      if (event.params.threadId === threadId) listener(event);
    };
    this.client.on("event", filtered);
    for (const event of this.#events.get(threadId) ?? []) listener(event);
    return () => this.client.off("event", filtered);
  }

  dispose(): void { this.client.dispose(); }
}
