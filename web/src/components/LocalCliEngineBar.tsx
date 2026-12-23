import { useState } from "react";
import {
  LOCAL_CLI_EXECUTION_MODE_LABEL,
  LOCAL_CLI_STATUS_LABEL,
  type LocalCliClientInfo,
  type LocalCliExecutionMode,
  type LocalCliId,
  type LocalCliStatusSnapshot,
} from "../lib/local-cli-api.js";

function statusTone(status: LocalCliClientInfo["status"]): string {
  if (status === "ready") return "is-ready";
  if (status === "needs_login") return "is-needs-login";
  if (status === "probe_timeout") return "is-timeout";
  return "is-missing";
}

export function LocalCliHeaderBar({
  snapshot,
  compact = false,
  busy = false,
  onSelectCli,
  onSelectMode,
  onRefresh,
}: {
  snapshot: LocalCliStatusSnapshot | null;
  compact?: boolean;
  busy?: boolean;
  onSelectCli: (cli: LocalCliId) => void;
  onSelectMode?: (mode: LocalCliExecutionMode) => void;
  onRefresh?: () => void;
}) {
  if (!snapshot || !snapshot.clients.length) return null;
  return (
    <div className={`local-cli-bar${compact ? " local-cli-bar--compact" : ""}`} aria-label="本机 AI 引擎状态">
      <div className="local-cli-bar__clients" role="group" aria-label="切换官方 CLI">
        {snapshot.clients.map(client => {
          const active = client.id === snapshot.activeCli;
          const stateLabel = LOCAL_CLI_STATUS_LABEL[client.status];
          return (
            <button
              key={client.id}
              type="button"
              className={`local-cli-pill${active ? " is-active" : ""} ${statusTone(client.status)}`}
              aria-pressed={active}
              disabled={busy}
              title={`${client.label} · ${stateLabel}${client.version ? `（${client.version}）` : ""}${client.detail ? `\n${client.detail}` : ""}`}
              onClick={() => onSelectCli(client.id)}
            >
              <span className={`local-cli-dot ${statusTone(client.status)}`} aria-hidden="true" />
              <span className="local-cli-pill__name">{client.label}</span>
              <span className="local-cli-pill__badge">{stateLabel}</span>
            </button>
          );
        })}
      </div>

      {onSelectMode && !compact && (
        <div className="local-cli-bar__modes" role="group" aria-label="执行权限模式">
          {(["plan", "auto"] as const).map(mode => (
            <button
              key={mode}
              type="button"
              className={`local-cli-mode${snapshot.executionMode === mode ? " is-active" : ""}`}
              aria-pressed={snapshot.executionMode === mode}
              disabled={busy}
              onClick={() => onSelectMode(mode)}
            >
              {LOCAL_CLI_EXECUTION_MODE_LABEL[mode]}
            </button>
          ))}
        </div>
      )}

      {onRefresh && (
        <button
          type="button"
          className="local-cli-bar__refresh"
          disabled={busy}
          onClick={onRefresh}
          title="重新检查本机 CLI 登录状态"
        >
          {busy ? "检查中…" : "重新检查"}
        </button>
      )}
    </div>
  );
}

export function LocalCliLoginCard({
  activeClient,
  allNotInstalled,
  refreshing = false,
  onOpenLogin,
  onRefresh,
}: {
  activeClient: LocalCliClientInfo | null;
  allNotInstalled: boolean;
  refreshing?: boolean;
  onOpenLogin: (cli: LocalCliId) => Promise<{ ok: boolean; detail?: string; message?: string }>;
  onRefresh: () => void;
}) {
  const [copied, setCopied] = useState(false);
  const [opening, setOpening] = useState(false);
  const [feedback, setFeedback] = useState("");

  if (allNotInstalled) {
    return (
      <section className="local-cli-alert local-cli-alert--missing" role="status" aria-label="未检测到本机官方 CLI">
        <div className="local-cli-alert__head">
          <strong>未检测到本机官方 AI 命令行工具</strong>
        </div>
        <p className="local-cli-alert__desc">
          AI 对话需要本机已安装 <code>codex</code>、<code>agy</code> 或 <code>grok</code> 官方 CLI。未安装时，「笔记制作」「发布管理」「商品与网盘」「运营数据」等其余 4 个业务模块仍可正常使用。
        </p>
        <div className="local-cli-alert__actions">
          <button type="button" className="ghost-button" disabled={refreshing} onClick={onRefresh}>
            {refreshing ? "正在检查…" : "重新检查状态"}
          </button>
        </div>
      </section>
    );
  }

  if (!activeClient || activeClient.status === "ready") return null;

  if (activeClient.status === "probe_timeout") {
    return (
      <section className="local-cli-alert local-cli-alert--timeout" role="status" aria-label="状态检查超时">
        <div className="local-cli-alert__head">
          <strong>{activeClient.label} 状态检查超时</strong>
        </div>
        <p className="local-cli-alert__desc">
          状态检查超时，可点击重试。{activeClient.detail ? `（${activeClient.detail}）` : ""}
        </p>
        <div className="local-cli-alert__actions">
          <button type="button" className="primary-button" disabled={refreshing} onClick={onRefresh}>
            {refreshing ? "正在检查…" : "重新检查状态"}
          </button>
        </div>
      </section>
    );
  }

  if (activeClient.status === "not_installed") {
    return (
      <section className="local-cli-alert local-cli-alert--missing" role="status" aria-label="当前引擎未安装">
        <div className="local-cli-alert__head">
          <strong>本机尚未安装 {activeClient.label}</strong>
        </div>
        <p className="local-cli-alert__desc">
          请切换至其他已就绪的官方 CLI，或在本机安装 {activeClient.label} 后重新检查状态。
        </p>
        <div className="local-cli-alert__actions">
          <button type="button" className="ghost-button" disabled={refreshing} onClick={onRefresh}>
            {refreshing ? "正在检查…" : "重新检查状态"}
          </button>
        </div>
      </section>
    );
  }

  async function handleCopy() {
    if (!activeClient) return;
    setFeedback("");
    try {
      await navigator.clipboard?.writeText(activeClient.loginCommand);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      setFeedback(`无法写入剪贴板，请手动在终端运行：${activeClient.loginCommand}`);
    }
  }

  async function handleOpenTerminal() {
    if (!activeClient) return;
    setOpening(true);
    setFeedback("");
    try {
      const result = await onOpenLogin(activeClient.id);
      setFeedback(result.detail || result.message || "已打开系统终端执行官方登录。完成登录后切回工作台窗口将自动刷新状态。");
    } catch (cause) {
      setFeedback(cause instanceof Error ? cause.message : "未能打开系统终端，请复制登录命令手动执行。");
    } finally {
      setOpening(false);
    }
  }

  return (
    <section className="local-cli-alert local-cli-alert--login" role="alert" aria-label="CLI 未登录提醒">
      <div className="local-cli-alert__head">
        <strong>已检测到本机 {activeClient.label}，当前尚未登录账号</strong>
        <code className="local-cli-alert__cmd">{activeClient.loginCommand}</code>
      </div>
      <p className="local-cli-alert__desc">
        请完成官方登录后继续对话。完成登录切回工作台窗口时会自动复检并恢复发送；输入框已有内容会保留。
      </p>
      <div className="local-cli-alert__actions">
        <button type="button" className="primary-button" disabled={opening} onClick={() => void handleOpenTerminal()}>
          {opening ? "正在打开终端…" : "打开终端登录"}
        </button>
        <button type="button" className="ghost-button" onClick={() => void handleCopy()}>
          {copied ? "已复制登录命令" : "复制登录命令"}
        </button>
        <button type="button" className="ghost-button" disabled={refreshing} onClick={onRefresh}>
          {refreshing ? "正在检查…" : "重新检查状态"}
        </button>
      </div>
      {feedback && <p className="local-cli-alert__feedback" role="status">{feedback}</p>}
    </section>
  );
}
