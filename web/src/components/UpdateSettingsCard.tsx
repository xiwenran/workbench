import { useEffect, useState } from "react";
import { APP_VERSION } from "../lib/app-version.js";
import {
  checkForUpdates,
  describeUpdateLevel,
  fetchUpdateStatus,
  formatBytes,
  pullOverlayUpdate,
  saveUpdateConfig,
  type UpdateChannel,
  type UpdateCheckResult,
  type UpdatePullResult,
  type UpdateStatus
} from "../lib/updates-api.js";
import { SettingsCard, SettingsRow, SettingsStatus } from "./SettingsKit.js";
import { WorkbenchSelect } from "./WorkbenchSelect.js";

const CHANNEL_OPTIONS: { value: UpdateChannel; label: string }[] = [
  { value: "release", label: "稳定版（默认）" },
  { value: "main", label: "测试版（抢先体验）" }
];

export function UpdateSettingsCard() {
  const [status, setStatus] = useState<UpdateStatus | null>(null);
  const [checkResult, setCheckResult] = useState<UpdateCheckResult | null>(null);
  const [pullResult, setPullResult] = useState<UpdatePullResult | null>(null);
  const [busy, setBusy] = useState<"idle" | "saving" | "checking" | "pulling">("idle");
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [noticeMessage, setNoticeMessage] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    fetchUpdateStatus()
      .then((next) => {
        if (active) setStatus(next);
      })
      .catch(() => {
        // 开发态无 Rust 后端时静默忽略，展示基础版本号即可
      });
    return () => {
      active = false;
    };
  }, []);

  const currentChannel: UpdateChannel = status?.channel ?? "release";

  async function handleChannelChange(next: string) {
    const channel: UpdateChannel = next === "main" ? "main" : "release";
    setBusy("saving");
    setErrorMessage(null);
    setNoticeMessage(null);
    setCheckResult(null);
    try {
      const updated = await saveUpdateConfig({ channel });
      setStatus(updated);
      setNoticeMessage(channel === "main" ? "已切换到测试版通道，可手动点击检查更新。" : "已切回稳定版通道。");
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : "切换更新通道失败");
    } finally {
      setBusy("idle");
    }
  }

  async function handleCheck() {
    setBusy("checking");
    setErrorMessage(null);
    setNoticeMessage(null);
    setPullResult(null);
    try {
      const result = await checkForUpdates(currentChannel);
      setCheckResult(result);
    } catch (error) {
      setCheckResult(null);
      setErrorMessage(error instanceof Error ? error.message : "检查更新失败");
    } finally {
      setBusy("idle");
    }
  }

  async function handlePull() {
    setBusy("pulling");
    setErrorMessage(null);
    setNoticeMessage(null);
    try {
      const result = await pullOverlayUpdate(currentChannel);
      setPullResult(result);
      const refreshed = await fetchUpdateStatus().catch(() => null);
      if (refreshed) setStatus(refreshed);
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : "拉取更新失败");
    } finally {
      setBusy("idle");
    }
  }

  const versionText = status
    ? status.activeOverlay
      ? `v${status.hostVersion} · 增量 ${status.activeOverlay.commit}`
      : status.bundledCommit
        ? `v${status.hostVersion} (${status.bundledCommit})`
        : `v${status.hostVersion}`
    : APP_VERSION;

  const levelInfo = checkResult ? describeUpdateLevel(checkResult.level) : null;

  return (
    <SettingsCard title="版本与更新">
      <SettingsRow label="当前版本">
        <span className="sc-version">{versionText}</span>
      </SettingsRow>
      <SettingsRow label="更新通道">
        <WorkbenchSelect
          label="更新通道"
          value={currentChannel}
          onChange={(value) => void handleChannelChange(value)}
          options={CHANNEL_OPTIONS}
          disabled={busy !== "idle"}
        />
      </SettingsRow>
      <SettingsRow label="手动更新">
        <div className="sc-row__stack">
          <div className="sc-inline">
            <button
              type="button"
              className="ghost-button"
              onClick={() => void handleCheck()}
              disabled={busy !== "idle"}
            >
              {busy === "checking" ? "检查中…" : "检查更新"}
            </button>
            {checkResult?.canPullOverlay && !pullResult ? (
              <button
                type="button"
                className="primary-button"
                onClick={() => void handlePull()}
                disabled={busy !== "idle"}
              >
                {busy === "pulling" ? "拉取中…" : "拉取更新"}
              </button>
            ) : null}
          </div>
          {noticeMessage ? <SettingsStatus tone="ok">{noticeMessage}</SettingsStatus> : null}
          {errorMessage ? <p className="sc__alert" role="alert">{errorMessage}</p> : null}
          {checkResult && levelInfo ? (
            <div className="sc-row__stack">
              <SettingsStatus tone={levelInfo.tone === "ok" ? "ok" : "warn"}>
                {levelInfo.label}（{checkResult.releaseTag} · {checkResult.manifest.commit}）
              </SettingsStatus>
              {checkResult.manifest.notes ? (
                <p className="sc__hint">{checkResult.manifest.notes}</p>
              ) : null}
              {checkResult.level === "l1_overlay" && checkResult.manifest.overlay ? (
                <p className="sc__hint">
                  轻量更新包：{formatBytes(checkResult.manifest.overlay.size)}，下载校验后重开工作台生效。
                </p>
              ) : null}
              {(checkResult.level === "l2_host" || checkResult.level === "l3_full") && checkResult.releaseUrl ? (
                <p className="sc__hint">
                  此版本需要更新程序包，请前往发布页下载：{checkResult.releaseUrl}
                </p>
              ) : null}
            </div>
          ) : null}
          {pullResult ? (
            <div className="sc-row__stack">
              <SettingsStatus tone={pullResult.canRestartNow ? "ok" : "warn"}>
                {pullResult.canRestartNow
                  ? `更新已就绪（${pullResult.installed.commit}），关闭并重新打开工作台即可生效。`
                  : `更新已下载就绪（${pullResult.installed.commit}），但当前有进行中的任务，请等待完成后再重开工作台。`}
              </SettingsStatus>
              {!pullResult.canRestartNow && pullResult.blockingTasks.length > 0 ? (
                <p className="sc__hint">进行中：{pullResult.blockingTasks.join("、")}</p>
              ) : null}
            </div>
          ) : null}
        </div>
      </SettingsRow>
    </SettingsCard>
  );
}
