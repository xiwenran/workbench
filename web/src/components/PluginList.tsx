import { useEffect, useRef, useState } from "react";
import { conversationApi } from "../lib/conversation-api.js";
import { WorkbenchModal } from "./WorkbenchModal.js";
import { ModuleIcon } from "./ModuleIcon.js";

type Plugin = { id: string; name: string; displayName: string; description: string; installed: boolean; marketplacePath: string };
type Pending = { kind: "install" | "uninstall"; plugin: Plugin };
const errorText = (cause: unknown) => cause instanceof Error ? cause.message : String(cause);

/** 只列工作台本地插件目录里的插件；远程市场条目没有可安装的本地来源。 */
function pluginsFrom(value: Record<string, unknown>): Plugin[] {
  const found = new Map<string, Plugin>();
  const visit = (input: unknown, marketplacePath: string, depth: number) => {
    if (depth > 5 || !input || typeof input !== "object") return;
    if (Array.isArray(input)) { for (const item of input) visit(item, marketplacePath, depth + 1); return; }
    const row = input as Record<string, unknown>;
    const nextPath = typeof row.marketplaceName === "string" || (Array.isArray(row.plugins) && typeof row.name === "string")
      ? typeof row.marketplacePath === "string" ? row.marketplacePath : typeof row.path === "string" ? row.path : "" : marketplacePath;
    if (typeof row.id === "string" && typeof row.name === "string" && row.source && typeof row.source === "object" && nextPath && !row.remotePluginId) {
      const face = row.interface && typeof row.interface === "object" ? row.interface as Record<string, unknown> : {};
      const text = (...values: unknown[]) => values.find((value): value is string => typeof value === "string" && Boolean(value.trim())) ?? "";
      found.set(row.id, { id: row.id, name: row.name, displayName: text(row.displayName, face.displayName) || row.name,
        description: text(row.description, face.shortDescription, face.longDescription), installed: row.installed === true, marketplacePath: nextPath });
    }
    for (const key of ["data", "plugins", "plugin", "marketplaces"]) if (row[key]) visit(row[key], nextPath, depth + 1);
  };
  visit(value, "", 0);
  return [...found.values()];
}

export function PluginList({ onChanged }: { onChanged?: () => void }) {
  const [plugins, setPlugins] = useState<Plugin[] | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState("");
  // 列表读取失败时旧状态不可信，安装／卸载按钮锁定，直到重新读取成功。
  const [stale, setStale] = useState(false);
  const [pending, setPending] = useState<Pending | null>(null);
  const [detail, setDetail] = useState<{ plugin: Plugin; text: string } | null>(null);
  const mounted = useRef(true);
  async function load(refresh: boolean) {
    try {
      const value = await conversationApi.native("global", refresh ? "plugins-refresh" : "plugins", {});
      if (mounted.current) { setPlugins(pluginsFrom(value)); setStale(false); }
      return true;
    } catch (cause) {
      if (mounted.current) { setError(`插件列表读取失败：${errorText(cause)}`); setStale(true); }
      return false;
    }
  }
  useEffect(() => { mounted.current = true; void load(false); return () => { mounted.current = false; }; }, []);
  async function run(action: string, plugin: Plugin, input: Record<string, unknown>) {
    setBusy(plugin.id);
    setError("");
    try { return await conversationApi.native("global", action, input); }
    catch (cause) { setError(`插件操作未完成：${errorText(cause)}`); return null; }
    finally { setBusy(""); }
  }
  async function reread() {
    setBusy("\0list");
    setError("");
    try { await load(true); } finally { setBusy(""); }
  }
  async function confirm() {
    if (!pending) return;
    const { kind, plugin } = pending;
    setPending(null);
    setBusy(plugin.id);
    setError("");
    try {
      await conversationApi.native("global", kind === "install" ? "plugin-install" : "plugin-uninstall", kind === "install"
        ? { confirmed: true, pluginName: plugin.name, marketplacePath: plugin.marketplacePath }
        : { confirmed: true, pluginId: plugin.id });
      onChanged?.();
    } catch (cause) { if (mounted.current) setError(`插件操作未完成：${errorText(cause)}`); }
    // 无论成功与否都回读真实状态，回读完成前保持忙碌，避免按旧状态再次操作。
    try { await load(true); } finally { if (mounted.current) setBusy(""); }
  }
  async function readDetail(plugin: Plugin) {
    const value = await run("plugin-read", plugin, { pluginName: plugin.name, marketplacePath: plugin.marketplacePath });
    if (!value) return;
    const body = (value.plugin ?? value) as Record<string, unknown>;
    const text = [body.description, body.longDescription, body.readme].find((entry) => typeof entry === "string" && entry.trim());
    setDetail({ plugin, text: typeof text === "string" ? text : plugin.description || "这个插件没有提供说明。" });
  }
  return <section className="plugin-list" aria-label="插件">
    {error && <p className="native-skills-panel__error" role="alert">{error}{stale && <> <button type="button" className="skill-row__link" disabled={!!busy} onClick={() => void reread()}>重新读取</button></>}</p>}
    {plugins === null && !error && <p role="status">正在读取插件…</p>}
    {plugins?.length === 0 && <p className="muted">工作台本地插件目录里暂时没有插件。</p>}
    {plugins?.map((plugin) => <article className="skill-row" key={plugin.id}>
      <ModuleIcon kind="skills" />
      <div className="skill-row__text"><strong>{plugin.displayName}</strong>{(plugin.displayName !== plugin.name || plugin.description) && <small>{[plugin.displayName !== plugin.name ? plugin.name : "", plugin.description].filter(Boolean).join(" · ")}</small>}</div>
      <button type="button" className="skill-row__link" disabled={!!busy} onClick={() => void readDetail(plugin)}>说明</button>
      <button type="button" className={plugin.installed ? "ghost-button" : "primary-button"} disabled={!!busy || stale} onClick={() => setPending({ kind: plugin.installed ? "uninstall" : "install", plugin })}>{busy === plugin.id ? "处理中…" : plugin.installed ? "卸载" : "安装"}</button>
    </article>)}
    {pending && <WorkbenchModal compact label={pending.kind === "install" ? `安装「${pending.plugin.displayName}」` : `卸载「${pending.plugin.displayName}」`} onClose={() => setPending(null)}>
      <div className="skill-modal"><p>{pending.kind === "install" ? "插件只安装到工作台自己的目录，可能会增加工具和外部连接。" : "卸载后，这个插件带来的技能和工具将不可用。"}</p>
        <div className="skill-modal__actions"><button type="button" className="ghost-button" onClick={() => setPending(null)}>取消</button><button type="button" className="primary-button" onClick={() => void confirm()}>{pending.kind === "install" ? "安装" : "卸载"}</button></div></div>
    </WorkbenchModal>}
    {detail && <WorkbenchModal label={detail.plugin.displayName} onClose={() => setDetail(null)}><div className="skill-modal"><p className="skill-modal__text">{detail.text}</p></div></WorkbenchModal>}
  </section>;
}
