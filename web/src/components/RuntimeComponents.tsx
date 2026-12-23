import { createContext, useContext, type ReactNode } from "react";
import type { RuntimeComponentSnapshot } from "@core/runtime-component-types.js";
import { runtimePreparing, useRuntimeComponents, type RuntimeComponentsController } from "../lib/use-runtime-components.js";
import { SettingsActions, SettingsCard, SettingsFold, SettingsStatus } from "./SettingsKit.js";
import { WorkbenchModal } from "./WorkbenchModal.js";

const Context = createContext<RuntimeComponentsController | null>(null);
const componentLabels: Record<RuntimeComponentSnapshot["id"], string> = {
  codex: "AI 引擎",
  "echo-runtime": "任务规则与扩展",
  "windows-git": "Windows 执行工具",
  rongjing: "笔记制作",
  video: "视频制作",
  "computer-use": "桌面辅助",
  "social-research": "运营数据",
};
export const useRuntimeComponentsContext = () => useContext(Context);

function bytes(value: number) {
  return value < 1048576 ? `${(value / 1024).toFixed(1)} KB` : `${(value / 1048576).toFixed(1)} MB`;
}
function ComponentStatus({ item, controller }: { item: RuntimeComponentSnapshot; controller: RuntimeComponentsController }) {
  const label = componentLabels[item.id];
  const busy = controller.pending.includes(item.id) || runtimePreparing(item.state);
  const downloaded = item.downloadedBytes;
  const total = item.totalBytes;
  const measured = typeof downloaded === "number" && Number.isFinite(downloaded) && downloaded >= 0;
  const knownTotal = typeof total === "number" && Number.isFinite(total) && total > 0;
  return <div className="runtime-component" data-component-id={item.id}>
    <strong>{label}</strong>
    <SettingsStatus tone={item.state === "ready" ? "ok" : item.state === "failed" ? "warn" : "off"}>{item.message}</SettingsStatus>
    {item.state === "downloading" && <><progress aria-label={`${label}下载进度`} {...(measured && knownTotal ? { max: total, value: Math.min(downloaded, total) } : {})} />{measured && <p className="sc__hint">{bytes(downloaded)}{knownTotal ? ` / ${bytes(total)}` : ""}</p>}</>}
    {item.error && <p role="alert" className="sc__alert">{item.error.message}</p>}
    {item.supported && (item.state === "not_prepared" || (item.state === "failed" && item.error?.retryable)) && <SettingsActions><button type="button" className="ghost-button" disabled={busy} onClick={() => void controller.prepare(item.id)}>{busy ? "正在准备…" : item.state === "failed" ? "重试准备" : "准备组件"}</button></SettingsActions>}
    {item.version && <SettingsFold summary="版本信息"><p>{item.version}</p></SettingsFold>}
  </div>;
}

export function RuntimeComponentsCard() {
  const controller = useRuntimeComponentsContext();
  if (!controller || controller.snapshot?.mode === "full") return null;
  return <SettingsCard title="功能组件" description="首次使用时自动准备，完成后会在本机复用。组件准备完成后，仍需确认 AI 登录、系统权限及服务连接。">
    {controller.error && <p role="alert" className="sc__alert">{controller.error}</p>}
    {!controller.snapshot && !controller.error && <SettingsStatus tone="off">正在读取准备状态…</SettingsStatus>}
    {controller.snapshot?.components.map((item) => <ComponentStatus key={item.id} item={item} controller={controller} />)}
    <SettingsActions><button type="button" className="ghost-button" onClick={() => void controller.refresh()}>刷新组件状态</button></SettingsActions>
  </SettingsCard>;
}

export function RuntimeComponentsProvider({ children, onOpenSettings }: { children: ReactNode; onOpenSettings?: () => void }) {
  const controller = useRuntimeComponents();
  const item = controller.snapshot?.components.find((value) => value.id === controller.dialogId);
  return <Context.Provider value={controller}>{children}{controller.snapshot?.mode === "light" && item && <WorkbenchModal compact label={item.state === "failed" ? "功能组件准备失败" : item.state === "ready" ? "功能组件已准备" : "正在准备功能组件"} onClose={controller.closeDialog}>
    <ComponentStatus item={item} controller={controller} />
    {controller.error && <p role="alert" className="sc__alert">{controller.error}</p>}
    
    <SettingsActions>{onOpenSettings && <button type="button" className="ghost-button" onClick={() => { controller.closeDialog(); onOpenSettings(); }}>查看软件准备</button>}<button type="button" className="primary-button" onClick={controller.closeDialog}>关闭提示</button></SettingsActions>
  </WorkbenchModal>}</Context.Provider>;
}
