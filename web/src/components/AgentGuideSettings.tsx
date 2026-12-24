import React, { useEffect, useState } from "react";
import { SettingsActions, SettingsCard, SettingsFold, SettingsStatus } from "./SettingsKit.js";
import { WorkbenchModal } from "./WorkbenchModal.js";

async function requestJson<T>(method: string, url: string, body?: unknown): Promise<T> {
  const response = await fetch(url, {
    method,
    credentials: "same-origin",
    cache: "no-store",
    headers: { "Content-Type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const payload = await response.json().catch(() => null) as { error?: string } | null;
  if (!response.ok) {
    throw new Error(payload?.error || `请求失败（${response.status}）`);
  }
  return payload as T;
}

export interface AgentDoctorItem {
  id: string;
  label: string;
  ok: boolean;
  optional?: boolean;
  detail: string;
}

export interface AgentSkillEntry {
  id: string;
  name: string;
  category: string;
  summary: string;
  platformSupport: string;
  ready: boolean;
  readyLabel: string;
  missingHints: string[];
  skillDir: string;
  skillFile: string;
  verifyCommand: string;
  agentPrompt: string;
  markdown: string;
}

export interface AgentGuideSnapshot {
  platform: string;
  platformNote: string;
  readyCount: number;
  totalCount: number;
  paths: {
    appBundle: string;
    executable: string;
    resources: string;
    appData: string;
    bundledNode: string;
    radarDataDir: string;
  };
  mcpConfigJson: string;
  mcpConfigToml?: string;
  doctor: AgentDoctorItem[];
  skills: AgentSkillEntry[];
  masterPrompt: string;
}

export interface AgentLocalSyncResult {
  ok: boolean;
  syncedSkills: number;
  mcpSynced: boolean;
  targets: string[];
  message: string;
}

let cachedDefaultSnapshot: AgentGuideSnapshot | null = null;

export const agentGuideApi = {
  snapshot: (refresh = false) =>
    requestJson<AgentGuideSnapshot>("GET", refresh ? "/api/agent-guide/snapshot?refresh=1" : "/api/agent-guide/snapshot"),
  reveal: (input: { kind: "skill"; skillId: string }) =>
    requestJson<{ ok: boolean; path: string }>("POST", "/api/agent-guide/reveal", input),
  syncLocal: () => requestJson<AgentLocalSyncResult>("POST", "/api/agent-guide/sync-local", {}),
};

export function AgentGuideSettings({
  client = agentGuideApi,
}: {
  client?: typeof agentGuideApi;
}) {
  const isDefaultClient = client === agentGuideApi;
  const [snapshot, setSnapshot] = useState<AgentGuideSnapshot | null>(() => (isDefaultClient ? cachedDefaultSnapshot : null));
  const [loading, setLoading] = useState(() => !(isDefaultClient && cachedDefaultSnapshot));
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState("");
  const [syncNotice, setSyncNotice] = useState("");
  const [syncing, setSyncing] = useState(false);
  const [copiedKey, setCopiedKey] = useState("");
  const [viewingSkill, setViewingSkill] = useState<AgentSkillEntry | null>(null);

  async function loadSnapshot(forceRefresh = false) {
    if (forceRefresh || snapshot) {
      setRefreshing(true);
    } else {
      setLoading(true);
    }
    setError("");
    try {
      const data = await client.snapshot(forceRefresh);
      if (isDefaultClient) {
        cachedDefaultSnapshot = data;
      }
      setSnapshot(data);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "读取 Agent 接入信息失败");
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }

  useEffect(() => {
    void loadSnapshot(false);
  }, []);

  function copyText(key: string, text: string) {
    if (!text) return;
    void navigator.clipboard?.writeText(text).then(() => {
      setCopiedKey(key);
      window.setTimeout(() => {
        setCopiedKey(current => (current === key ? "" : current));
      }, 1800);
    }).catch(() => {
      setError("复制到剪贴板失败，请检查系统权限或手动选中复制");
    });
  }

  async function handleReveal(skillId: string) {
    setError("");
    try {
      await client.reveal({ kind: "skill", skillId });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "无法在系统文件管理器中打开");
    }
  }

  async function handleSyncLocal() {
    if (!client.syncLocal) return;
    setSyncing(true);
    setError("");
    setSyncNotice("");
    try {
      const res = await client.syncLocal();
      setSyncNotice(res.message);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "同步到本机技能目录失败");
    } finally {
      setSyncing(false);
    }
  }

  if (loading && !snapshot) {
    return (
      <div className="settings-page-stack agent-guide">
        <SettingsCard title="外部 AI 工具接入">
          <SettingsStatus tone="off">正在检查内置能力与本机运行环境…</SettingsStatus>
        </SettingsCard>
      </div>
    );
  }

  return (
    <div className="settings-page-stack agent-guide">
      {error && (
        <p className="sc__alert" role="alert">
          {error}
        </p>
      )}

      <SettingsCard title="外部 AI 工具接入">
        <SettingsStatus
          tone={
            snapshot && snapshot.readyCount === snapshot.totalCount
              ? "ok"
              : snapshot
                ? "warn"
                : "off"
          }
        >
          {snapshot ? `${snapshot.readyCount}/${snapshot.totalCount} 项能力已就绪` : "未检测"}
          {snapshot?.platformNote ? ` · ${snapshot.platformNote}` : ""}
        </SettingsStatus>

        <p className="sc__hint">
          将工作台内置的 6 项业务能力同步至本机桌面端与 CLI 的技能目录，或复制接入指引发送给外部 AI 工具按步骤接入。
        </p>

        {syncNotice && (
          <p className="sc__hint agent-guide__notice" role="status">
            {syncNotice}
          </p>
        )}

        {snapshot && snapshot.doctor.length > 0 && (
          <div className="agent-guide__doctor" aria-label="运行环境检查">
            {snapshot.doctor.map(item => {
              const stateText = item.ok ? "正常" : item.optional ? "未安装" : "待配置";
              return (
                <div key={item.id} className="agent-guide__doctor-item" title={item.detail}>
                  <span className="agent-guide__doctor-main">
                    <i
                      className={`agent-guide__dot ${
                        item.ok
                          ? "agent-guide__dot--ok"
                          : item.optional
                            ? "agent-guide__dot--muted"
                            : "agent-guide__dot--warn"
                      }`}
                    />
                    <span className="agent-guide__doctor-label">{item.label}</span>
                  </span>
                  <span className={`agent-guide__doctor-state${item.ok ? " is-ok" : ""}`}>
                    {stateText}
                  </span>
                </div>
              );
            })}
          </div>
        )}

        <SettingsActions>
          <button
            type="button"
            className="primary-button"
            disabled={!snapshot || syncing}
            onClick={() => void handleSyncLocal()}
          >
            {syncing ? "正在同步…" : "同步到本机技能目录"}
          </button>
          <button
            type="button"
            className="ghost-button"
            disabled={!snapshot}
            onClick={() => snapshot && copyText("master", snapshot.masterPrompt)}
          >
            {copiedKey === "master" ? "已复制接入指引" : "复制接入指引"}
          </button>
          <button
            type="button"
            className="ghost-button"
            disabled={loading || refreshing}
            onClick={() => void loadSnapshot(true)}
          >
            {refreshing ? "正在检查…" : "重新检查"}
          </button>
        </SettingsActions>
      </SettingsCard>

      {snapshot && (
        <SettingsCard title="百度网盘 MCP 配置">
          <p className="sc__hint">
            复用工作台已授权的百度网盘账号，无需单独填写密钥。执行「同步到本机技能目录」会自动写入配置；如需手动接入其他外部工具，可按格式复制配置片段。
          </p>
          <SettingsActions>
            {snapshot.mcpConfigToml && (
              <button
                type="button"
                className="ghost-button"
                onClick={() => copyText("mcp-toml", snapshot.mcpConfigToml || "")}
              >
                {copiedKey === "mcp-toml" ? "已复制 TOML 配置" : "复制 TOML 配置"}
              </button>
            )}
            <button
              type="button"
              className="ghost-button"
              onClick={() => copyText("mcp-card", snapshot.mcpConfigJson)}
            >
              {copiedKey === "mcp-card" ? "已复制 JSON 配置" : "复制 JSON 配置"}
            </button>
          </SettingsActions>
          <SettingsFold summary="查看 TOML 与 JSON 配置片段">
            <div className="agent-guide__code-stack">
              {snapshot.mcpConfigToml && (
                <pre className="agent-guide__code">{snapshot.mcpConfigToml}</pre>
              )}
              <pre className="agent-guide__code">{snapshot.mcpConfigJson}</pre>
            </div>
          </SettingsFold>
        </SettingsCard>
      )}

      {snapshot && (
        <SettingsCard title={`内置业务能力（${snapshot.skills.length} 项）`}>
          <p className="sc__hint">
            所有能力均随应用内置，支持按单项复制接入指引、查看说明或在系统文件管理器中打开目录。
          </p>
          <div className="agent-guide__skills">
            {snapshot.skills.map(skill => (
              <article key={skill.id} className="agent-guide__skill">
                <div className="agent-guide__skill-head">
                  <div className="agent-guide__skill-title">
                    <span className="agent-guide__cat">{skill.category}</span>
                    <strong>{skill.name}</strong>
                  </div>
                  <span className={`agent-guide__skill-status${skill.ready ? " is-ready" : ""}`}>
                    <i className={`agent-guide__dot ${skill.ready ? "agent-guide__dot--ok" : "agent-guide__dot--warn"}`} />
                    {skill.readyLabel}
                  </span>
                </div>
                <p className="agent-guide__skill-desc">{skill.summary}</p>
                <div className="agent-guide__skill-meta">{skill.platformSupport}</div>
                {skill.missingHints.length > 0 && (
                  <ul className="agent-guide__hints">
                    {skill.missingHints.map((hint, idx) => (
                      <li key={idx}>{hint}</li>
                    ))}
                  </ul>
                )}
                <div className="agent-guide__skill-actions">
                  <button
                    type="button"
                    className="ghost-button agent-guide__action-btn"
                    onClick={() => copyText(`skill:${skill.id}`, skill.agentPrompt)}
                  >
                    {copiedKey === `skill:${skill.id}` ? "已复制指引" : "复制接入指引"}
                  </button>
                  <button
                    type="button"
                    className="ghost-button agent-guide__action-btn"
                    onClick={() => setViewingSkill(skill)}
                  >
                    查看说明
                  </button>
                  <button
                    type="button"
                    className="ghost-button agent-guide__action-btn"
                    onClick={() => void handleReveal(skill.id)}
                  >
                    打开目录
                  </button>
                </div>
              </article>
            ))}
          </div>
        </SettingsCard>
      )}

      {viewingSkill && (
        <WorkbenchModal
          label={viewingSkill.name}
          onClose={() => setViewingSkill(null)}
        >
          <div className="agent-guide__modal">
            <div className="agent-guide__modal-block">
              <div className="agent-guide__modal-head">
                <strong>快速校验命令</strong>
                <button
                  type="button"
                  className="ghost-button agent-guide__action-btn"
                  onClick={() => copyText(`verify:${viewingSkill.id}`, viewingSkill.verifyCommand)}
                >
                  {copiedKey === `verify:${viewingSkill.id}` ? "已复制" : "复制命令"}
                </button>
              </div>
              <pre className="agent-guide__code">{viewingSkill.verifyCommand}</pre>
            </div>
            <div className="agent-guide__modal-block">
              <div className="agent-guide__modal-head">
                <strong>能力说明文档</strong>
                <button
                  type="button"
                  className="ghost-button agent-guide__action-btn"
                  onClick={() => copyText(`prompt:${viewingSkill.id}`, viewingSkill.agentPrompt)}
                >
                  {copiedKey === `prompt:${viewingSkill.id}` ? "已复制指引" : "复制接入指引"}
                </button>
              </div>
              <pre className="agent-guide__doc">
                {viewingSkill.markdown || "当前环境尚未包含该能力说明文档。"}
              </pre>
            </div>
          </div>
        </WorkbenchModal>
      )}
    </div>
  );
}
