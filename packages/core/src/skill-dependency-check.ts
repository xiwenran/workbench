import { constants } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { codexChildEnv, type CodexRuntimeDescription } from "./codex-runtime.js";
import type { NativeSkill, SkillDependencyCheck } from "./conversation-types.js";
import { skillMcpConnectionCheck, type SkillMcpSnapshot } from "./skill-mcp-connections.js";

type Dependency = NonNullable<NativeSkill["dependencies"]>["tools"][number];
const unverified = (reason: string): SkillDependencyCheck => ({ status: "unverified", evidence: "none", reason });

async function checkProgram(dependency: Dependency, runtime?: CodexRuntimeDescription): Promise<SkillDependencyCheck> {
  if (dependency.type !== "mcp") return unverified(`尚未核验：不支持声明类型「${dependency.type}」。`);
  if (dependency.transport !== "stdio") return unverified("尚未验证连接：声明未提供可核对的本机程序，未主动连接服务。");
  const command = dependency.command;
  if (!command) return unverified("尚未核验：本机服务未声明 command，无法核对前置程序。");
  // 只接受单个文件标识；永不把声明交给 shell 或子进程。
  if (command.length > 4096 || /[\s\0`$;&|<>"'(){}*?!]/u.test(command)) {
    return unverified("尚未核验：command 含参数或命令语法，无法确定单个程序；未执行命令。");
  }
  if (!runtime) return unverified("尚未核验：当前连接的程序查找环境无法确认。");
  const pathApi = runtime.platform === "win32" ? path.win32 : path;
  const absolute = pathApi.isAbsolute(command);
  if (!absolute && /[/\\]/u.test(command)) return unverified("尚未核验：command 为相对路径，无法确认服务启动目录。");
  const env = codexChildEnv(runtime);
  const pathKey = Object.keys(env).find((key) => key.toUpperCase() === "PATH") ?? "PATH";
  const entries = (env[pathKey] ?? "").split(runtime.platform === "win32" ? ";" : ":");
  if (!absolute && entries.length > 64) return unverified("尚未核验：程序查找目录超过检查上限。");
  // 空或相对 PATH 项需要进程 cwd；未确知 MCP cwd 时不推断。
  const candidates = absolute ? [command] : [...new Set(entries.filter((entry) => pathApi.isAbsolute(entry)))]
    .map((entry) => pathApi.join(entry, command));
  if (runtime.platform === "win32" && !pathApi.extname(command)) {
    return unverified("尚未核验：Windows 程序声明需带可执行文件扩展名。");
  }
  let invalid = false;
  for (const file of candidates) {
    try {
      if (!(await fs.stat(file)).isFile()) { invalid = true; continue; }
      await fs.access(file, runtime.platform === "win32" ? constants.F_OK : constants.X_OK);
      if (runtime.platform === "win32" && !/\.(exe|com)$/i.test(file)) {
        return unverified("尚未核验：Windows 声明不是可直接启动的程序文件。");
      }
      return { status: "program_found", evidence: "local_executable", executablePath: file,
        reason: "本机程序已找到；仅核对程序文件，尚未验证连接、参数或技能整体可用性。" };
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "EACCES" || code === "EPERM") { invalid = true; continue; }
      if (code !== "ENOENT" && code !== "ENOTDIR") return unverified(`尚未核验：程序文件检查失败（${code ?? "未知错误"}）。`);
    }
  }
  if (!absolute && entries.some((entry) => !pathApi.isAbsolute(entry))) {
    return unverified("尚未核验：绝对查找目录未找到程序，其他 PATH 项依赖未确认的启动目录。");
  }
  return { status: "missing", evidence: "none", reason: invalid
    ? `前置程序缺失：${command} 不是程序文件或没有执行权限；尚未验证连接。`
    : `前置程序缺失：未找到 ${command}；尚未验证连接。` };
}

/** 每次清单读取重新核对，单次去重；最多四项同时检查，总预算 1.5 秒。 */
export async function checkSkillDependencies(skills: NativeSkill[], runtime?: CodexRuntimeDescription, snapshot?: SkillMcpSnapshot): Promise<NativeSkill[]> {
  const checks = new Map<string, { dependency: Dependency; result?: SkillDependencyCheck }>();
  for (const skill of skills) for (const dependency of skill.dependencies?.tools ?? []) {
    const key = JSON.stringify([dependency.type, dependency.transport, dependency.command]);
    if (!checks.has(key)) checks.set(key, { dependency });
  }
  const queue = [...checks.values()];
  let cursor = 0;
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const work = Promise.all(Array.from({ length: Math.min(4, queue.length) }, async () => {
    while (!stopped && cursor < queue.length) {
      const entry = queue[cursor++]!;
      const result = await checkProgram(entry.dependency, runtime);
      if (!stopped) entry.result = result;
    }
  }));
  try {
    await Promise.race([work, new Promise<void>((resolve) => { timer = setTimeout(() => { stopped = true; resolve(); }, 1500); })]);
  } finally { if (timer) clearTimeout(timer); }
  return skills.map((skill) => ({ ...skill, dependencyChecks: (skill.dependencies?.tools ?? []).map((dependency) =>
    skillMcpConnectionCheck(skill, dependency, checks.get(JSON.stringify([dependency.type, dependency.transport, dependency.command]))!.result ??
    unverified("尚未核验：本次程序检查超时，请刷新重试。"), snapshot)) }));
}
