import type { NativeSkill, SkillDependencyCheck } from "./conversation-types.js";

export interface SkillMcpServer { name: string; pluginId: string | null; runtimeStatus: string | null; httpOrigin: string | null; toolsError: string | null }
export type SkillMcpSnapshot = { state: "read"; servers: SkillMcpServer[] } | { state: "unverified"; reason: string };
const states = new Set(["notStarted", "starting", "connected", "authenticationRequired", "failed", "cancelled", "disabled"]);

/** 只读取已绑定线程的原生状态；分页有界，不发起连接、登录或工具调用。 */
export async function readSkillMcpConnections(threadId: string, request: (params: object) => Promise<unknown>): Promise<SkillMcpSnapshot> {
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const work = (async (): Promise<SkillMcpSnapshot> => {
    const servers: SkillMcpServer[] = [], cursors = new Set<string>();
    let cursor: string | undefined;
    try {
      for (let page = 0; page < 8; page++) {
        if (stopped) return { state: "unverified", reason: "工具状态读取超时" };
        const raw = await request({ threadId, detail: "toolsAndAuthOnly", limit: 64, ...(cursor ? { cursor } : {}) });
        if (stopped) return { state: "unverified", reason: "工具状态读取超时" };
        if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error();
        const response = raw as Record<string, unknown>;
        if (!Array.isArray(response.data) || response.data.length > 64 || response.nextCursor !== null && (typeof response.nextCursor !== "string" || !response.nextCursor || response.nextCursor.length > 4096)) throw new Error();
        for (const item of response.data) {
          if (!item || typeof item !== "object" || Array.isArray(item)) throw new Error();
          const value = item as Record<string, unknown>;
          if (typeof value.name !== "string" || !value.name || value.name.length > 256 || value.pluginId !== null && (typeof value.pluginId !== "string" || value.pluginId.length > 256) || value.runtimeStatus !== null && !states.has(value.runtimeStatus as string) || value.httpOrigin !== null && typeof value.httpOrigin !== "string" || value.toolsError !== null && typeof value.toolsError !== "string") throw new Error();
          if (typeof value.httpOrigin === "string") {
            const origin = new URL(value.httpOrigin);
            if (!["http:", "https:"].includes(origin.protocol) || origin.origin !== value.httpOrigin) throw new Error();
          }
          servers.push({ name: value.name, pluginId: value.pluginId as string | null, runtimeStatus: value.runtimeStatus as string | null, httpOrigin: value.httpOrigin as string | null, toolsError: value.toolsError as string | null });
        }
        if (response.nextCursor === null) return { state: "read", servers };
        cursor = response.nextCursor as string;
        if (cursors.has(cursor)) throw new Error();
        cursors.add(cursor);
      }
      return { state: "unverified", reason: "工具状态分页超过检查上限" };
    } catch (cause) {
      return { state: "unverified", reason: cause instanceof Error && /-32600/.test(cause.message) && /not loaded/i.test(cause.message)
        ? "当前会话尚未装载工具连接状态，暂未核验"
        : "当前会话的原生工具状态无法读取或格式不支持" };
    }
  })();
  try {
    return await Promise.race([work, new Promise<SkillMcpSnapshot>(resolve => { timer = setTimeout(() => { stopped = true; resolve({ state: "unverified", reason: "工具状态读取超时" }); }, 2000); })]);
  } finally { if (timer) clearTimeout(timer); }
}

export function skillMcpConnectionCheck(skill: NativeSkill, dependency: NonNullable<NativeSkill["dependencies"]>["tools"][number], local: SkillDependencyCheck, snapshot?: SkillMcpSnapshot): SkillDependencyCheck {
  if (dependency.type !== "mcp" || !snapshot) return local;
  const unverified = (reason: string): SkillDependencyCheck => ({ ...local, reason: `${local.status === "program_found" ? "本机程序已找到。" : local.reason} ${reason}；技能整体可用性尚未核验。` });
  if (snapshot.state === "unverified") return unverified(snapshot.reason);
  const matches = snapshot.servers.filter(server => server.name === dependency.value && (!skill.pluginId || server.pluginId === skill.pluginId));
  if (matches.length !== 1) return unverified(matches.length ? "服务来源不唯一" : "当前会话未发现对应服务");
  const server = matches[0]!;
  const httpTransports = ["http", "streamable_http", "streamable-http", "sse"];
  if (dependency.transport && dependency.transport !== "stdio" && !httpTransports.includes(dependency.transport)) return unverified("声明的传输方式尚不支持核对");
  if (dependency.transport === "stdio" && (dependency.url || server.httpOrigin !== null)) return unverified("声明传输方式与会话服务不符");
  if (dependency.transport && httpTransports.includes(dependency.transport) && server.httpOrigin === null) return unverified("声明传输方式与会话服务不符");
  if (dependency.url) {
    try {
      const url = new URL(dependency.url);
      if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.origin !== server.httpOrigin) return unverified("声明地址与会话服务来源无法对应");
    } catch { return unverified("声明地址无法核对"); }
  }
  if (server.runtimeStatus !== "connected" || server.toolsError !== null) {
    const labels: Record<string, string> = { authenticationRequired: "服务需要登录", failed: "服务连接失败", disabled: "服务已停用", starting: "服务正在连接", cancelled: "服务连接已取消", notStarted: "服务尚未启动" };
    return unverified(server.toolsError !== null ? "服务工具清单读取失败" : labels[server.runtimeStatus ?? ""] ?? "服务连接状态尚未确认");
  }
  return { status: "connection_ready", evidence: "native_connection", reason: "已核对当前会话中的同名工具服务连接；尚未执行技能。" };
}
