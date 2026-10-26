import { pathToFileURL } from "node:url";
import { resolveComputerUseRuntime } from "../../../packages/core/src/computer-use-runtime.js";
import type { ComputerUseMcpConnection, ComputerUseStatus } from "../../../packages/core/src/computer-use-types.js";

interface Connection { generation: string; driverVersion: string; mcp: ComputerUseMcpConnection }
interface Host {
  start(): Promise<Connection>;
  stop(): Promise<void>;
  waitForExit(generation: string): Promise<unknown>;
  uniffiDestroy(): void;
}
interface Sdk {
  EmbeddedCuaDriverHost: new (binary: string, bundleId: string) => Host;
  requestMacOsPermissions(): { accessibility: boolean; screenRecording: boolean };
}
type Runtime = Awaited<ReturnType<typeof resolveComputerUseRuntime>>;

/** 官方 SDK 拥有子进程、私有连接及退出；工作台默认准备并提供暂停与恢复。 */
export class DesktopComputerUse {
  #runtime?: Runtime;
  #sdk?: Sdk;
  #host?: Host;
  #enabled = false;
  #permissionsAtStart?: { accessibility: boolean; screenRecording: boolean };
  #error?: string;
  #disposed = false;
  #queue: Promise<unknown> = Promise.resolve();
  constructor(private readonly options: {
    resourceRoot: string; bundleId: string; platform: NodeJS.Platform; arch: string;
    permissions(): { accessibility: boolean; screenRecording: boolean };
    configure(connection: ComputerUseMcpConnection | null): Promise<void>;
    resolve?: () => Promise<Runtime>;
    loadSdk?: (runtime: Runtime) => Promise<Sdk>;
  }) {}

  async #resolve() {
    return this.#runtime ??= await (this.options.resolve?.() ?? resolveComputerUseRuntime(this.options.resourceRoot, this.options.platform, this.options.arch));
  }
  async status(): Promise<ComputerUseStatus> {
    const mac = this.options.platform === "darwin";
    const p = this.options.permissions();
    const permission = { accessibility: mac ? p.accessibility ? "granted" as const : "required" as const : "not_required" as const,
      screenCapture: mac ? p.screenRecording ? "granted" as const : "required" as const : "not_required" as const };
    try { await this.#resolve(); }
    catch (error) {
      const missing = (error as NodeJS.ErrnoException).code === "ENOENT";
      return { available: false, enabled: false, state: missing ? "unavailable" : "error", ...permission,
        ...(!missing ? { error: "电脑操作组件校验失败，请使用完整的工作台安装包。" } : {}) };
    }
    return { available: true, enabled: this.#enabled, state: this.#error ? "error" : mac && (!p.accessibility || !p.screenRecording) ? "permission_required" : this.#enabled ? "ready" : "off",
      version: this.#runtime!.version, ...permission, ...(this.#error ? { error: this.#error } : {}) };
  }
  setEnabled(enabled: boolean): Promise<ComputerUseStatus> {
    if (typeof enabled !== "boolean") return Promise.reject(new Error("电脑操作开关无效"));
    const work = this.#queue.then(() => this.#setEnabled(enabled, true));
    this.#queue = work.catch(() => {});
    return work;
  }
  prepare(): Promise<ComputerUseStatus> {
    const work = this.#queue.then(() => this.#setEnabled(true, false));
    this.#queue = work.catch(() => {});
    return work;
  }
  async refresh(): Promise<ComputerUseStatus> {
    await this.#queue;
    const p = this.options.permissions();
    if (this.#enabled && this.#permissionsAtStart && (p.accessibility !== this.#permissionsAtStart.accessibility || p.screenRecording !== this.#permissionsAtStart.screenRecording)) return this.prepare();
    return this.status();
  }
  async #setEnabled(enabled: boolean, requestPermissions: boolean) {
    if (this.#disposed && enabled) throw new Error("工作台正在退出");
    this.#error = undefined;
    if (!enabled) {
      await this.#stop();
      return this.status();
    }
    const current = await this.status();
    if (!current.available) return current;
    const p = this.options.permissions();
    if (this.#enabled && this.#permissionsAtStart && p.accessibility === this.#permissionsAtStart.accessibility && p.screenRecording === this.#permissionsAtStart.screenRecording) return current;
    try {
      const runtime = await this.#resolve();
      this.#sdk ??= await (this.options.loadSdk?.(runtime) ?? import(pathToFileURL(runtime.sdk).href) as Promise<Sdk>);
      if (this.options.platform === "darwin") {
        const permission = this.options.permissions();
        if (requestPermissions && (!permission.accessibility || !permission.screenRecording)) {
          this.#sdk.requestMacOsPermissions();
        }
      }
      if (this.#host) await this.#stop();
      const host = new this.#sdk.EmbeddedCuaDriverHost(runtime.binary, this.options.bundleId);
      this.#host = host;
      const connection = await host.start();
      if (connection.driverVersion !== runtime.version) throw new Error("电脑操作版本不匹配");
      await this.options.configure(connection.mcp);
      this.#permissionsAtStart = this.options.permissions();
      this.#enabled = true;
      const exited = (unconfirmed: boolean) => {
        const work = this.#queue.then(() => this.#unexpectedExit(host, unconfirmed));
        this.#queue = work.catch(() => {});
      };
      void host.waitForExit(connection.generation).then(() => exited(false), () => exited(true));
    } catch (error) {
      if (this.options.platform === "win32") console.error("Windows 电脑操作准备失败：", error instanceof Error ? error.message : "未取得错误详情");
      try { await this.#stop(); } catch { /* 驱动停止与连接撤销都已尝试，错误状态保留。 */ }
      this.#error = "电脑操作未能连接，请暂停后恢复；仍失败时请检查安装包与系统权限。";
    }
    return this.status();
  }
  async #unexpectedExit(host: Host, unconfirmed: boolean) {
    if (this.#host !== host) return;
    if (unconfirmed) {
      try { await this.#stop(); this.#error = "电脑操作进程监测中断，已停止，请恢复后重试。"; }
      catch { this.#error = "电脑操作进程状态未能确认，请暂停重试或退出工作台。"; }
      return;
    }
    this.#host = undefined;
    this.#enabled = false;
    this.#permissionsAtStart = undefined;
    this.#error = "电脑操作进程已退出，请恢复后重试。";
    try { await this.options.configure(null); } catch { this.#error += "工具连接尚未撤销，请重启工作台。"; }
    host.uniffiDestroy();
  }
  async #stop() {
    const host = this.#host;
    this.#host = undefined;
    this.#enabled = false;
    // 即使引擎连接失败，也必须停止实际持有电脑权限的进程。
    const results = await Promise.allSettled([this.options.configure(null), host?.stop() ?? Promise.resolve()]);
    if (results[1]!.status === "fulfilled") host?.uniffiDestroy();
    else { this.#host = host; this.#enabled = true; }
    if (results.some(result => result.status === "rejected")) {
      this.#error = "电脑操作关闭未能完全确认，请退出工作台。";
      throw new Error(this.#error);
    }
  }
  async dispose() {
    this.#disposed = true;
    await this.#queue;
    await this.#stop();
  }
}
