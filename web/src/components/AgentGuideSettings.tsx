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
  doctor: AgentDoctorItem[];
  skills: AgentSkillEntry[];
  masterPrompt: string;
}

export interface AgentBundleExportReceipt {
  ok: boolean;
  fileName: string;
  path: string;
  skillCount: number;
  fileCount: number;
  sizeBytes: number;
  sanitized: boolean;
}

export const agentGuideApi = {
  snapshot: () => requestJson<AgentGuideSnapshot>("GET", "/api/agent-guide/snapshot"),
  exportBundle: () => requestJson<AgentBundleExportReceipt>("POST", "/api/agent-guide/export-bundle", {}),
  reveal: (input: { kind: "skill" | "bundle"; skillId?: string; bundleName?: string }) =>
    requestJson<{ ok: boolean; path: string }>("POST", "/api/agent-guide/reveal", input),
};

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${bytes} B`;
}

export function AgentGuideSettings({
  client = agentGuideApi,
}: {
  client?: typeof agentGuideApi;
}) {
  const [snapshot, setSnapshot] = useState<AgentGuideSnapshot | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [copiedKey, setCopiedKey] = useState("");
  const [exporting, setExporting] = useState(false);
  const [exportReceipt, setExportReceipt] = useState<AgentBundleExportReceipt | null>(null);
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

  async function handleExportBundle() {
    if (exporting) return;
    setExporting(true);
    setError("");
    try {
      const receipt = await client.exportBundle();
      setExportReceipt(receipt);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "导出脱敏分享包失败");
    } finally {
      setExporting(false);
    }
  }

  async function handleReveal(input: { kind: "skill" | "bundle"; skillId?: string; bundleName?: string }) {
    setError("");
    try {
      await client.reveal(input);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "无法在系统文件管理器中打开");
    }
  }

  if (loading && !snapshot) {
    return (
      <SettingsCard title="外部 Agent 接入" description="正在检测工作台随包技能与运行环境…">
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

      <SettingsCard title="外部 Agent 接入与分享">
        <SettingsStatus
          tone={
            snapshot && snapshot.readyCount === snapshot.totalCount
              ? "ok"
              : snapshot
                ? "warn"
                : "off"
          }
        >
          {snapshot ? `${snapshot.readyCount}/${snapshot.totalCount} 项已就绪` : "未检测"}
          {snapshot?.platformNote ? ` · ${snapshot.platformNote}` : ""}
        </SettingsStatus>

        <div className="agent-guide__hero-actions">
          <button
            type="button"
            className="agent-guide__btn agent-guide__btn--primary"
            disabled={!snapshot}
            onClick={() => snapshot && copyText("master", snapshot.masterPrompt)}
          >
            {copiedKey === "master" ? "已复制完整接入提示词" : "复制完整接入提示词"}
          </button>
          <button
            type="button"
            className="agent-guide__btn"
            disabled={!snapshot}
            onClick={() => snapshot && copyText("mcp", snapshot.mcpConfigJson)}
          >
            {copiedKey === "mcp" ? "已复制网盘 MCP 配置" : "复制网盘 MCP 配置"}
          </button>
          <button
            type="button"
            className="agent-guide__btn"
            disabled={!snapshot || exporting}
            onClick={() => void handleExportBundle()}
          >
            {exporting ? "正在脱敏打包…" : "导出脱敏分享包"}
          </button>
          <button
            type="button"
            className="agent-guide__btn agent-guide__btn--ghost"
            disabled={loading}
            onClick={() => void loadSnapshot()}
          >
            {loading ? "检测中…" : "重新体检"}
          </button>
        </div>

        <p className="agent-guide__tip">
          推荐用法：点击「复制完整接入提示词」粘贴发给对方或你自己的 Agent，提示词已自动填入当前电脑的应用路径、随包 Node 与百度网盘 MCP 配置；如需发给同事，点「导出脱敏分享包」配合工作台安装包一起发送。
        </p>

        {exportReceipt && (
          <div className="agent-guide__receipt" role="status">
            <div className="agent-guide__receipt-main">
              <strong>已导出脱敏分享包：{exportReceipt.fileName}</strong>
              <span>
                含 {exportReceipt.skillCount} 项技能、{exportReceipt.fileCount} 个文件（{formatBytes(exportReceipt.sizeBytes)}），已通过个人路径与密钥脱敏检查。
              </span>
            </div>
            <button
              type="button"
              className="agent-guide__btn agent-guide__btn--sm"
              onClick={() => void handleReveal({ kind: "bundle", bundleName: exportReceipt.fileName })}
            >
              在访达中显示
            </button>
          </div>
        )}

        {snapshot && snapshot.doctor.length > 0 && (
          <div className="agent-guide__doctor" aria-label="运行环境体检">
            {snapshot.doctor.map(item => (
              <div key={item.id} className="agent-guide__doctor-item" title={item.detail}>
                <i className={`agent-guide__dot ${item.ok ? "agent-guide__dot--ok" : "agent-guide__dot--muted"}`} />
                <span className="agent-guide__doctor-label">{item.label}</span>
                <span className="agent-guide__doctor-state">{item.ok ? "正常" : "待配置"}</span>
              </div>
            ))}
          </div>
        )}
      </SettingsCard>

      {snapshot && (
        <SettingsCard title="百度网盘官方 MCP 配置">
          <div className="agent-guide__card-bar">
            <span className="agent-guide__muted">
              复用工作台已登录的百度网盘授权，复制到 Claude Code / Codex / Cursor 的 MCP 配置文件即可启用。
            </span>
            <button
              type="button"
              className="agent-guide__btn agent-guide__btn--sm"
              onClick={() => copyText("mcp-card", snapshot.mcpConfigJson)}
            >
              {copiedKey === "mcp-card" ? "已复制" : "复制 JSON"}
            </button>
          </div>
          <pre className="agent-guide__code">{snapshot.mcpConfigJson}</pre>
        </SettingsCard>
      )}

      {snapshot && (
        <SettingsCard title={`内置业务技能清单（${snapshot.skills.length} 项）`}>
          <p className="agent-guide__sub-lead">
            所有技能均随正式版工作台打包内置，支持按单项复制接入指引、查看完整说明文档或在访达定位源文件。
          </p>
          <div className="agent-guide__skills">
            {snapshot.skills.map(skill => (
              <article key={skill.id} className="agent-guide__skill">
                <div className="agent-guide__skill-head">
                  <div className="agent-guide__skill-title">
                    <span className="agent-guide__cat">{skill.category}</span>
                    <strong>{skill.name}</strong>
                    <code className="agent-guide__id">{skill.id}</code>
                  </div>
                  <span className="agent-guide__skill-status">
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
                    className="agent-guide__btn agent-guide__btn--sm"
                    onClick={() => setViewingSkill(skill)}
                  >
                    查看说明
                  </button>
                  <button
                    type="button"
                    className="agent-guide__btn agent-guide__btn--sm"
                    onClick={() => void handleReveal({ kind: "skill", skillId: skill.id })}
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
          open
          title={`${viewingSkill.name}（${viewingSkill.id}）`}
          onClose={() => setViewingSkill(null)}
        >
          <div className="agent-guide__modal">
            <div className="agent-guide__modal-block">
              <div className="agent-guide__modal-head">
                <strong>10 秒只读验通命令</strong>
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
                <strong>SKILL.md 原文</strong>
                <button
                  type="button"
                  className="agent-guide__btn agent-guide__btn--sm"
                  onClick={() => copyText(`prompt:${viewingSkill.id}`, viewingSkill.agentPrompt)}
                >
                  {copiedKey === `prompt:${viewingSkill.id}` ? "已复制指引" : "复制接入指引"}
                </button>
              </div>
              <pre className="agent-guide__doc">
                {viewingSkill.markdown || "当前环境尚未打包该技能文档。"}
              </pre>
            </div>
          </div>
        </WorkbenchModal>
      )}
    </div>
  );
}
