import { useEffect, useState } from "react";
import type { EchoRulePackage, EchoRuleStatus } from "@core/echo-rule-package.js";
import { echoApi, type EchoRuleSourceCheck } from "../lib/echo-api.js";

export function EchoRulePanel() {
  const [status, setStatus] = useState<EchoRuleStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [checked, setChecked] = useState<EchoRuleSourceCheck | null>(null);
  const [pack, setPack] = useState<EchoRulePackage | null>(null);
  const [expanded, setExpanded] = useState(false);

  useEffect(() => {
    let active = true;
    echoApi.status().then((next) => { if (active) setStatus(next); })
      .catch((reason: unknown) => { if (active) setError(reason instanceof Error ? reason.message : String(reason)); });
    return () => { active = false; };
  }, []);

  async function run(operation: () => Promise<void>) {
    setBusy(true); setError("");
    try { await operation(); }
    catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)); }
    finally { setBusy(false); }
  }
  const snapshot = status?.snapshot;
  const currentError = error || status?.error;
  const validPackage = Boolean(snapshot && !status?.error);
  const displayedPack = pack?.sha256 === snapshot?.sha256 ? pack : null;

  return <section className="echo-rule-panel" aria-label="Echo 规则设置">
    <p>读取 Echo 来源，保存为固定版本。个人约定包含在通用规则中，此处只读；Skills 在「技能管理」中单独管理。</p>
    <div className="echo-rule-panel__actions">
      <button type="button" className="ghost-button" disabled={busy} onClick={() => void run(async () => {
        const next = await echoApi.readSource(); setStatus(next); setChecked(null); setPack(null); setExpanded(false);
      })}>读取来源</button>
      <button type="button" className="ghost-button" disabled={busy} onClick={() => void run(async () => setChecked(await echoApi.checkSource()))}>检查来源更新</button>
    </div>
    {currentError && <p role="alert">{currentError}。{snapshot ? "下方是上次成功读取的版本，尚未确认本次来源。" : "尚无可用版本，请显式读取来源。"}</p>}
    <dl className="echo-rule-panel__metadata">
      <dt>来源</dt><dd>{status?.sourcePath || "状态尚未读取"}</dd>
      <dt>已选版本（SHA-256）</dt><dd>{snapshot?.sha256 || "尚未读取来源"}</dd>
      <dt>字节数</dt><dd>{snapshot ? snapshot.bytes : "—"}</dd>
      <dt>读取时间</dt><dd>{snapshot?.readAt || "—"}</dd>
      <dt>使用状态</dt><dd>{status?.enabled ? "已启用" : "未启用"}</dd>
    </dl>
    {checked && <div className="echo-rule-panel__source-check" role="status">
      <p>{checked.changed ? "来源与已选版本不同。点击「读取来源」才会选择新版本，已有会话继续保留原版本。" : "来源与已选版本一致。"}</p>
      <p>本次检查 SHA-256：{checked.sha256}；字节数：{checked.bytes}</p>
    </div>}
    <label className="echo-rule-panel__toggle">
      <input type="checkbox" checked={status?.enabled ?? false} disabled={busy || !status || (!status.enabled && !validPackage)}
        onChange={(event) => { const enabled = event.target.checked; void run(async () => setStatus(await echoApi.setEnabled(enabled))); }} />
      在新创作会话使用通用规则
    </label>
    {!snapshot && <p className="muted">成功读取有效版本后才能开启。关闭时继续使用原有 Codex 行为。</p>}
    <p className="muted">当前仅将通用核用于新创作会话；已有会话保留绑定的版本。内容做图与文字工作流继续使用各自合同，未载入此包。桌面 Hook、接单和派发机制尚未接线，此开关不代表规则全部生效或形成机械防线。</p>
    {snapshot && <details open={expanded} onToggle={(event) => {
      const open = event.currentTarget.open; setExpanded(open);
      if (open && !displayedPack && !busy) void run(async () => setPack(await echoApi.package(snapshot.sha256)));
    }}>
      <summary>查看已选版本正文（只读）</summary>
      <p>运行时载入通用核字节范围：{snapshot.sections.commonKernel.startByte}–{snapshot.sections.commonKernel.endByte}（结束位置不含）。桌面机制字节范围：{snapshot.sections.desktopMechanism.startByte}–{snapshot.sections.desktopMechanism.endByte}，仅供查看。</p>
      {displayedPack ? <pre aria-label="Echo 版本全文"><code>{displayedPack.content}</code></pre> : <p className="muted">{busy ? "正在读取版本正文…" : "展开时读取已保存版本正文。"}</p>}
    </details>}
  </section>;
}
