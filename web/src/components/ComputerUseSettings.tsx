import { useEffect, useRef, useState } from "react";
import type { ComputerUseStatus } from "@core/computer-use-types.js";
import { getNativeBridge } from "../lib/native-bridge.js";
import { SettingsActions, SettingsCard, SettingsFold, SettingsStatus } from "./SettingsKit.js";
import { useRuntimeComponentsContext } from "./RuntimeComponents.js";

export function ComputerUseSettings() {
  const runtimeComponents = useRuntimeComponentsContext();
  const component = runtimeComponents?.snapshot?.mode === "light" ? runtimeComponents.snapshot.components.find((item) => item.id === "computer-use") : undefined;
  const native = getNativeBridge();
  const supported = Boolean(native?.computerUseStatus && native.setComputerUseEnabled);
  const [status, setStatus] = useState<ComputerUseStatus | null>(null);
  const [busy, setBusy] = useState(supported);
  const [error, setError] = useState("");
  const pending = useRef(false);
  const active = useRef(true);

  async function run(action?: boolean | "accessibility" | "screen") {
    if (pending.current || !supported) return;
    pending.current = true;
    setBusy(true);
    setError("");
    try {
      if (typeof action === "boolean") await native!.setComputerUseEnabled!(action);
      else if (action) await native!.openComputerUsePermissions!(action);
      const current = await native!.computerUseStatus!();
      if (active.current) setStatus(current);
    } catch {
      if (action !== undefined) {
        try {
          const current = await native!.computerUseStatus!();
          if (active.current) setStatus(current);
        } catch { /* 保留最后已知的开关状态，读取失败由下方提示说明。 */ }
      }
      if (active.current) {
        setError("电脑操作状态未能确认，请刷新状态后重试。");
      }
    } finally {
      pending.current = false;
      if (active.current) setBusy(false);
    }
  }

  useEffect(() => {
    active.current = true;
    void run();
    return () => { active.current = false; };
  }, [native]);

  const text = !supported ? "仅桌面版可用"
    : !status ? busy ? "正在读取状态…" : "状态待确认"
    : !status.available ? component ? component.state === "ready" ? "组件已准备，电脑操作连接状态待确认" : "电脑操作组件尚未准备，可在下方功能组件中准备" : "本安装包不含电脑操作组件"
    : status.state === "ready" ? "已接入，会话可按需调用"
    : status.state === "permission_required" ? "需要系统权限后才能操作应用"
    : status.state === "error" ? "电脑操作暂时不可用，请刷新状态后重试"
    : "已暂停";
  return <SettingsCard title="电脑操作" description="允许 AI 读取应用界面，并进行点击和输入。">
    <SettingsStatus tone={status?.state === "ready" ? "ok" : error || status?.state === "permission_required" || status?.state === "error" ? "warn" : "off"}>{text}</SettingsStatus>
    {status?.error && <p className="sc__alert" role="alert">{status.error}</p>}
    {error && <p className="sc__alert" role="alert">{error}</p>}
    {supported && <SettingsActions>
      {status?.available && <button type="button" className={status.enabled ? "ghost-button" : "primary-button"} disabled={busy} onClick={() => void run(!status.enabled)}>{status.enabled ? "暂停电脑操作" : "恢复电脑操作"}</button>}
      {status?.available && status.accessibility === "required" && native?.openComputerUsePermissions && <button type="button" className="ghost-button" disabled={busy} onClick={() => void run("accessibility")}>设置辅助功能权限</button>}
      {status?.available && status.screenCapture === "required" && native?.openComputerUsePermissions && <button type="button" className="ghost-button" disabled={busy} onClick={() => void run("screen")}>设置屏幕读取权限</button>}
      <button type="button" className="ghost-button" disabled={busy} onClick={() => void run()}>刷新状态</button>
    </SettingsActions>}
    <SettingsFold summary="使用说明">
      <p className="sc__hint">开启后，内置 AI 可在你需要时读取本机应用窗口并执行点击、输入与快捷键操作，无需额外下载组件。</p>
      <p className="sc__hint">在 macOS 上首次使用需前往「系统设置 → 隐私与安全性」，为「工作台」开启「辅助功能」和「录屏与系统录音」权限，授权后点击上方「刷新状态」即可生效。</p>
      <p className="sc__hint">可随时点击「暂停电脑操作」断开连接；涉及删除、付款或公开发布等敏感操作时仍会先征求你的确认。</p>
    </SettingsFold>
  </SettingsCard>;
}
