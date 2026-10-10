/** User-initiated native client operations; this is not a model tool or arbitrary RPC proxy. */
export type NativeField = { key: string; label: string; type?: "number" | "boolean" | "list"; required?: boolean };
export type NativeAction = { id: string; group: string; label: string; method: string; fields?: NativeField[]; thread?: boolean; confirm?: string; idle?: boolean };
export const nativeActions: NativeAction[] = [
  { id: "rename", group: "会话", label: "重命名", method: "thread/name/set", thread: true, fields: [{ key: "name", label: "会话名称", required: true }] },
  { id: "fork", group: "会话", label: "从当前记录创建分支", method: "thread/fork", thread: true, idle: true, fields: [{ key: "lastTurnId", label: "分支截至回合（留空为最新）" }] },
  { id: "archive", group: "会话", label: "归档会话", method: "thread/archive", thread: true, idle: true, confirm: "归档当前会话及其原生子线程，之后可从归档记录恢复。" },
  { id: "restore", group: "会话", label: "恢复归档", method: "thread/unarchive", thread: true },
  { id: "revert", group: "会话", label: "回退会话历史", method: "thread/revert", thread: true, idle: true, fields: [{ key: "beforeTurnId", label: "回退到此回合之前", required: true }], confirm: "将该回合及后续回合移出当前原生会话历史。这不会撤销已执行的文件或外部操作，请先创建分支保留记录。" },
  { id: "delete", group: "会话", label: "永久删除会话", method: "thread/delete", thread: true, idle: true, confirm: "永久删除当前会话及其原生子线程，不能通过归档恢复。确认只删除所选记录？" },
  { id: "goal-read", group: "任务目标", label: "查看持续任务目标", method: "thread/goal/get", thread: true },
  { id: "goal-set", group: "任务目标", label: "设置持续任务目标", method: "thread/goal/set", thread: true, idle: true, fields: [{ key: "objective", label: "完整任务目标", required: true }, { key: "tokenBudget", label: "Token 预算（留空不设置）", type: "number" }] },
  { id: "goal-clear", group: "任务目标", label: "清除持续任务目标", method: "thread/goal/clear", thread: true, idle: true, confirm: "清除当前持续任务目标，不删除聊天记录。" },
  { id: "goal-pause", group: "任务目标", label: "暂停持续任务目标", method: "thread/goal/set", thread: true },
  { id: "goal-resume", group: "任务目标", label: "恢复持续任务目标", method: "thread/goal/set", thread: true, idle: true },
  { id: "sections", group: "会话分区", label: "查看分区", method: "threadSection/list", fields: [{ key: "cursor", label: "下一页标识（可选）" }] },
  { id: "section-create", group: "会话分区", label: "新建分区", method: "threadSection/create", fields: [{ key: "name", label: "分区名称", required: true }] },
  { id: "section-update", group: "会话分区", label: "重命名分区", method: "threadSection/update", fields: [{ key: "sectionId", label: "选择分区编号", required: true }, { key: "name", label: "新名称", required: true }] },
  { id: "section-move", group: "会话分区", label: "移动到分区", method: "thread/section/move", thread: true, fields: [{ key: "sectionId", label: "目标分区编号", required: true }] },
  { id: "section-delete", group: "会话分区", label: "删除会话分区", method: "threadSection/delete", fields: [{ key: "sectionId", label: "分区编号", required: true }], confirm: "删除所选分区。会话记录按原生服务返回结果处理，请先检查分区内容。" },
  { id: "attachments", group: "附件", label: "查看会话附件", method: "thread/attachment/list", thread: true, fields: [{ key: "cursor", label: "下一页标识（可选）" }] },
  { id: "attachment-remove", group: "附件", label: "移除附件引用", method: "thread/attachment/remove", thread: true, fields: [{ key: "attachmentType", label: "附件类型", required: true }, { key: "identityKey", label: "附件标识", required: true }], confirm: "只移除会话附件引用，源文件保留。" },
  { id: "mcp", group: "工具连接", label: "查看 MCP 连接和工具", method: "mcpServerStatus/list", thread: true, fields: [{ key: "cursor", label: "下一页标识（可选）" }] },
  { id: "mcp-login", group: "工具连接", label: "连接 MCP 账号", method: "mcpServer/oauth/login", thread: true, fields: [{ key: "name", label: "服务名称", required: true }] },
  { id: "mcp-configure", group: "工具连接", label: "配置 MCP 服务", method: "config/value/write", fields: [{ key: "name", label: "服务名称", required: true }, { key: "url", label: "远端 MCP 地址（与本机程序二选一）" }, { key: "command", label: "已安装的本机 MCP 程序（可选）" }, { key: "args", label: "启动参数（每行一个）", type: "list" }], confirm: "此配置只写入图言独立目录。连接地址或运行所选本机程序会增加工具能力，请确认来源。" },
  { id: "mcp-disable", group: "工具连接", label: "停用 MCP 服务", method: "config/value/write", fields: [{ key: "name", label: "服务名称", required: true }], confirm: "停用图言中的所选 MCP 服务，其配置保留。" },
  { id: "mcp-resource", group: "工具连接", label: "读取 MCP 资源", method: "mcpServer/resource/read", thread: true, fields: [{ key: "server", label: "服务名称", required: true }, { key: "uri", label: "资源地址", required: true }] },
  { id: "apps", group: "应用", label: "查看可连接应用", method: "app/list", thread: true, fields: [{ key: "cursor", label: "下一页标识（可选）" }] },
  { id: "apps-installed", group: "应用", label: "查看已连接应用", method: "app/installed", thread: true },
  { id: "apps-read", group: "应用", label: "查看应用及工具说明", method: "app/read", thread: true, fields: [{ key: "appIds", label: "应用编号（每行一个）", type: "list", required: true }] },
  { id: "plugins", group: "插件", label: "查看本地插件目录", method: "plugin/list" },
  { id: "plugins-search", group: "插件", label: "搜索官方插件", method: "plugin/search", fields: [{ key: "searchTerm", label: "插件关键词", required: true }, { key: "cursor", label: "下一页标识（可选）" }] },
  { id: "plugins-refresh", group: "插件", label: "同步远端插件目录", method: "plugin/list" },
  { id: "plugins-installed", group: "插件", label: "查看已安装插件", method: "plugin/installed" },
  { id: "plugin-read", group: "插件", label: "查看插件说明", method: "plugin/read", fields: [{ key: "pluginName", label: "插件名称", required: true }, { key: "marketplacePath", label: "本地插件目录（可选）" }, { key: "remoteMarketplaceName", label: "官方远端目录名称（可选）" }] },
  { id: "plugin-install", group: "插件", label: "安装所选插件", method: "plugin/install", fields: [{ key: "pluginName", label: "插件名称", required: true }, { key: "marketplacePath", label: "本地插件目录（可选）" }, { key: "remoteMarketplaceName", label: "官方远端目录名称（可选）" }], confirm: "安装所选来源的插件。官方远端来源会更新当前账户的共享插件清单，可能影响其他客户端；本地来源只安装到图言目录。插件可能增加工具和外部连接，请先阅读插件说明。" },
  { id: "plugin-uninstall", group: "插件", label: "卸载所选插件", method: "plugin/uninstall", fields: [{ key: "pluginId", label: "插件编号", required: true }], confirm: "卸载所选插件，相关工具将不可用。" },
  { id: "terminals", group: "后台工作", label: "查看后台终端", method: "thread/backgroundTerminals/list", thread: true, fields: [{ key: "cursor", label: "下一页标识（可选）" }] },
  { id: "terminal-stop", group: "后台工作", label: "停止所选后台终端", method: "thread/backgroundTerminals/terminate", thread: true, fields: [{ key: "processId", label: "本会话进程编号", required: true }], confirm: "停止这个会话中的所选后台终端，未完成的命令会被中断。" },
  { id: "permissions", group: "权限", label: "查看可选权限配置", method: "permissionProfile/list" },
  { id: "usage", group: "账号", label: "查看账号使用统计", method: "account/usage/read" },
];
export function nativeParams(action: NativeAction, input: Record<string, unknown>, threadId: string): Record<string, unknown> {
  const allowed = new Set([...(action.fields ?? []).map((field) => field.key), "confirmed"]);
  if (Object.keys(input).some((key) => !allowed.has(key))) throw new Error("会话操作包含不支持的字段");
  if (action.confirm && input.confirmed !== true) throw new Error("需要明确确认此操作的影响");
  const params: Record<string, unknown> = action.thread ? { threadId } : {};
  for (const field of action.fields ?? []) {
    const value = input[field.key];
    if (value === undefined || value === "") { if (field.required) throw new Error(`请填写${field.label}`); continue; }
    if (field.type === "number") {
      if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) throw new Error(`${field.label}必须是正整数`);
    } else if (field.type === "list") {
      if (!Array.isArray(value) || !value.length || value.some((entry) => typeof entry !== "string" || !entry.trim())) throw new Error(`${field.label}无效`);
    } else if (typeof value !== "string" || !value.trim() || value.length > 100_000) throw new Error(`${field.label}无效`);
    params[field.key] = value;
  }
  return params;
}
export function isPrivateNativeField(key: string): boolean {
  return /^(?:token|(?:access|refresh|id|auth|session)[_-]?token|api[_-]?key|password|secret|credentials|authorization|env|headers|rawContent|bytes|base64)$/i.test(key);
}
export function publicNativeResult(value: unknown, depth = 0): unknown {
  if (depth > 8) return "[内容过深]";
  if (Array.isArray(value)) return value.slice(0, 300).map((entry) => publicNativeResult(entry, depth + 1));
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).filter(([key]) => !isPrivateNativeField(key)).map(([key, entry]) => [key, publicNativeResult(entry, depth + 1)]));
  return typeof value === "string" && /^(?:Bearer\s|sk-|cli_)/.test(value) ? "[认证信息已隐藏]" : value;
}
