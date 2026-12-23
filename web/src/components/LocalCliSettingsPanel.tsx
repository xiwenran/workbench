import { useState } from "react";
import {
  LOCAL_CLI_EXECUTION_MODE_LABEL,
  LOCAL_CLI_STATUS_LABEL,
  useLocalCliStatus,
  type LocalCliExecutionMode,
  type LocalCliId,
} from "../lib/local-cli-api.js";
import { readUiPreference, writeUiPreference } from "../lib/ui-preferences.js";
import { SettingsActions, SettingsCard, SettingsRow, SettingsStatus, SettingsSwitch } from "./SettingsKit.js";
import { WorkbenchSelect } from "./WorkbenchSelect.js";

export function LocalCliSettingsPanel() {
  const cli = useLocalCliStatus(true);
  const [copiedId, setCopiedId] = useState("");
  const [feedback, setFeedback] = useState("");
  const [notify, setNotify] = useState(() => readUiPreference("notify"));
  const [reduceMotion, setReduceMotion] = useState(() => readUiPreference("reduceMotion"));

  const readyCount = cli.snapshot?.clients.filter(item => item.status === "ready").length ?? 0;
  const totalCount = cli.snapshot?.clients.length ?? 0;

  async function handleCopyCommand(id: LocalCliId, command: string) {
    setFeedback("");
    try {
      await navigator.clipboard?.writeText(command);
      setCopiedId(id);
      window.setTimeout(() => setCopiedId(current => (current === id ? "" : current)), 1800);
    } catch {
      setFeedback(`复制失败，请手动在终端运行：${command}`);
    }
  }

  async function handleOpenLogin(id: LocalCliId) {
    setFeedback("");
    try {
      const result = await cli.openLogin(id);
      setFeedback(result.detail || result.message || "已打开系统终端。完成登录后切回工作台窗口将自动刷新状态。");
    } catch (cause) {
      setFeedback(cause instanceof Error ? cause.message : "未能打开系统终端，请复制登录命令手动执行。");
    }
  }

  return (
    <div className="settings-page-stack">
      <SettingsCard
        title="本机官方 AI 命令行"
        description="工作台直接调用本机已安装的官方 CLI（Codex、AGY、Grok），不随包捆绑模型引擎，也不保存第三方 API 密钥。"
      >
        <SettingsStatus tone={readyCount > 0 ? "ok" : cli.loading ? "off" : "warn"}>
          {cli.loading
            ? "正在探测本机官方 CLI…"
            : cli.snapshot
              ? cli.activeClient
                ? `${readyCount} / ${totalCount} 端已就绪 · 当前使用 ${cli.activeClient.label}`
                : `${readyCount} / ${totalCount} 端已就绪 · 未检测到可用 CLI`
              : "尚未读取到本机 CLI 状态"}
        </SettingsStatus>

        {cli.error && <p className="sc__alert" role="alert">{cli.error}</p>}
        {feedback && <p className="sc__hint" role="status">{feedback}</p>}

        {cli.snapshot && (
          <div className="local-cli-settings-list">
            {cli.snapshot.clients.map(client => {
              const active = client.id === cli.snapshot?.activeCli;
              const statusLabel = LOCAL_CLI_STATUS_LABEL[client.status];
              return (
                <article key={client.id} className={`local-cli-card${active ? " is-active" : ""}`}>
                  <div className="local-cli-card__head">
                    <div className="local-cli-card__title">
                      <strong>{client.label}</strong>
                      {client.version && <span className="local-cli-card__version">{client.version}</span>}
                      {active && <span className="local-cli-card__current">当前引擎</span>}
                    </div>
                    <span className={`local-cli-badge is-${client.status}`}>{statusLabel}</span>
                  </div>
                  {client.detail && <p className="sc__hint">{client.detail}</p>}
                  {client.skillsDir && (
                    <p className="sc__hint">技能目录：<code>{client.skillsDir}</code></p>
                  )}
                  <div className="local-cli-card__actions">
                    {!active && (
                      <button
                        type="button"
                        className="ghost-button"
                        disabled={cli.refreshing}
                        onClick={() => void cli.select({ cli: client.id })}
                      >
                        设为当前引擎
                      </button>
                    )}
                    {client.status === "needs_login" && (
                      <>
                        <button
                          type="button"
                          className="primary-button"
                          disabled={cli.refreshing}
                          onClick={() => void handleOpenLogin(client.id)}
                        >
                          打开终端登录
                        </button>
                        <button
                          type="button"
                          className="ghost-button"
                          onClick={() => void handleCopyCommand(client.id, client.loginCommand)}
                        >
                          {copiedId === client.id ? "已复制登录命令" : `复制「${client.loginCommand}」`}
                        </button>
                      </>
                    )}
                  </div>
                </article>
              );
            })}
          </div>
        )}

        <SettingsActions>
          <button
            type="button"
            className="ghost-button"
            disabled={cli.refreshing}
            onClick={() => void cli.refresh(true)}
          >
            {cli.refreshing ? "正在检查…" : "重新检查状态"}
          </button>
        </SettingsActions>
      </SettingsCard>

      <SettingsCard title="执行权限与默认模式">
        <SettingsRow label="执行模式">
          <WorkbenchSelect
            label="执行模式"
            value={cli.snapshot?.executionMode ?? "auto"}
            disabled={!cli.snapshot || cli.refreshing}
            options={[
              { value: "plan", label: `${LOCAL_CLI_EXECUTION_MODE_LABEL.plan}（仅分析与出方案，不改文件）` },
              { value: "auto", label: `${LOCAL_CLI_EXECUTION_MODE_LABEL.auto}（允许在当前项目目录内自动执行）` },
            ]}
            onChange={value => void cli.select({ executionMode: value as LocalCliExecutionMode })}
          />
        </SettingsRow>
        <p className="sc__hint">
          执行权限模式同步作用于「AI 对话」与各业务模块右侧 AI 抽屉，避免无终端交互时发生审批阻塞。
        </p>
      </SettingsCard>

      <SettingsCard title="提示与动效">
        <SettingsSwitch
          label="完成时提醒"
          checked={notify}
          onChange={on => {
            setNotify(on);
            writeUiPreference("notify", on);
          }}
        />
        <SettingsSwitch
          label="减少动态效果"
          checked={reduceMotion}
          onChange={on => {
            setReduceMotion(on);
            writeUiPreference("reduceMotion", on);
          }}
        />
      </SettingsCard>
    </div>
  );
}
