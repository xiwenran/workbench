import React, { useEffect, useState } from "react";
import { SettingsCard, SettingsStatus } from "./SettingsKit.js";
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

export const agentGuideApi = {
  snapshot: () => requestJson<AgentGuideSnapshot>("GET", "/api/agent-guide/snapshot"),
  reveal: (input: { kind: "skill"; skillId: string }) =>
    requestJson<{ ok: boolean; path: string }>("POST", "/api/agent-guide/reveal", input),
  syncLocal: () => requestJson<AgentLocalSyncResult>("POST", "/api/agent-guide/sync-local", {}),
};

export function AgentGuideSettings({
  client = agentGuideApi,
}: {
  client?: typeof agentGuideApi;
}) {
  const [snapshot, setSnapshot] = useState<AgentGuideSnapshot | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [syncNotice, setSyncNotice] = useState("");
  const [syncing, setSyncing] = useState(false);
  const [copiedKey, setCopiedKey] = useState("");
  const [viewingSkill, setViewingSkill] = useState<AgentSkillEntry | null>(null);

  async function loadSnapshot() {
    setLoading(true);
    setError("");
    try {
      const data = await client.snapshot();
      setSnapshot(data);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "读取 Agent 接入信息失败");
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    void loadSnapshot();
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
      <SettingsCard title="接入外部 AI 工具" description="正在检查内置能力与运行环境…">
        <p className="agent-guide__muted">读取中…</p>
      </SettingsCard>
    );
  }

  return (
    <div className="agent-guide">
      {error && (
        <p className="agent-guide__error" role="alert">
          {error}
        </p>
      )}

      <SettingsCard title="接入外部 AI 工具">
        <div className="agent-guide__status-row">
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
        </div>

        <p className="agent-guide__tip">
          工作台已内置全部 6 项业务能力。点击「同步到本机技能目录」可直接安装到本机常用桌面端与 CLI 的技能目录，也可点击「复制接入指引」发送给外部 AI 工具按步骤接入。
        </p>

        {syncNotice && (
          <p className="agent-guide__tip" role="status">
            {syncNotice}
          </p>
        )}

        <div className="agent-guide__hero-actions">
          <button
            type="button"
            className="agent-guide__btn agent-guide__btn--primary"
            disabled={!snapshot || syncing}
            onClick={() => void handleSyncLocal()}
          >
            {syncing ? "同步中…" : "同步到本机技能目录"}
          </button>
          <button
            type="button"
            className="agent-guide__btn"
            disabled={!snapshot}
            onClick={() => snapshot && copyText("master", snapshot.masterPrompt)}
          >
            {copiedKey === "master" ? "已复制接入指引" : "复制接入指引"}
          </button>
          <button
            type="button"
            className="agent-guide__btn"
            disabled={!snapshot}
            onClick={() => snapshot && copyText("mcp", snapshot.mcpConfigToml || snapshot.mcpConfigJson)}
          >
            {copiedKey === "mcp" ? "已复制网盘配置" : "复制网盘配置"}
          </button>
          <button
            type="button"
            className="agent-guide__btn agent-guide__btn--ghost"
            disabled={loading}
            onClick={() => void loadSnapshot()}
          >
            {loading ? "检查中…" : "重新检查"}
          </button>
        </div>

        {snapshot && snapshot.doctor.length > 0 && (
          <div className="agent-guide__doctor" aria-label="运行环境检查">
            {snapshot.doctor.map(item => (
              <div key={item.id} className="agent-guide__doctor-item" title={item.detail}>
                <i className={`agent-guide__dot ${item.ok ? "agent-guide__dot--ok" : "agent-guide__dot--muted"}`} />
                <span className="agent-guide__doctor-label">{item.label}</span>
                <span className={`agent-guide__doctor-state${item.ok ? " is-ok" : ""}`}>
                  {item.ok ? "正常" : "待配置"}
                </span>
              </div>
            ))}
          </div>
        )}
      </SettingsCard>

      {snapshot && (
        <SettingsCard title="百度网盘服务配置">
          <div className="agent-guide__card-bar">
            <span className="agent-guide__muted">
              复用工作台已授权的百度网盘账号，无需重复填写密钥；合并到外部 AI 工具的 TOML（config.toml）或 JSON 配置文件即可启用。
            </span>
            <div className="agent-guide__skill-actions">
              {snapshot.mcpConfigToml && (
                <button
                  type="button"
                  className="agent-guide__btn agent-guide__btn--sm"
                  onClick={() => copyText("mcp-toml", snapshot.mcpConfigToml || "")}
                >
                  {copiedKey === "mcp-toml" ? "已复制 TOML" : "复制 TOML 配置"}
                </button>
              )}
              <button
                type="button"
                className="agent-guide__btn agent-guide__btn--sm agent-guide__btn--ghost"
                onClick={() => copyText("mcp-card", snapshot.mcpConfigJson)}
              >
                {copiedKey === "mcp-card" ? "已复制 JSON" : "复制 JSON 配置"}
              </button>
            </div>
          </div>
          {snapshot.mcpConfigToml && (
            <pre className="agent-guide__code">{snapshot.mcpConfigToml}</pre>
          )}
          <pre className="agent-guide__code">{snapshot.mcpConfigJson}</pre>
        </SettingsCard>
      )}

      {snapshot && (
        <SettingsCard title={`内置业务能力（${snapshot.skills.length} 项）`}>
          <p className="agent-guide__sub-lead">
            所有能力均随正式版工作台打包内置，支持按单项复制接入指引、查看说明或在文件管理器中打开目录。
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
                    className="agent-guide__btn agent-guide__btn--sm"
                    onClick={() => copyText(`skill:${skill.id}`, skill.agentPrompt)}
                  >
                    {copiedKey === `skill:${skill.id}` ? "已复制指引" : "复制接入指引"}
                  </button>
                  <button
                    type="button"
                    className="agent-guide__btn agent-guide__btn--sm agent-guide__btn--ghost"
                    onClick={() => setViewingSkill(skill)}
                  >
                    查看说明
                  </button>
                  <button
                    type="button"
                    className="agent-guide__btn agent-guide__btn--sm agent-guide__btn--ghost"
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
                  className="agent-guide__btn agent-guide__btn--sm"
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
                  className="agent-guide__btn agent-guide__btn--sm"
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
