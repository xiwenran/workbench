import { useEffect, useRef, useState } from "react";
import type { EchoRulePackage, EchoRuleStatus } from "@core/echo-rule-package.js";
import { echoApi, describeEchoTargetCheck, type EchoHookPackageStatus } from "../lib/echo-api.js";
import type { EchoKnowledgeTargetCheck } from "@core/echo-knowledge-target-check.js";

export function EchoRulePanel() {
  const [status, setStatus] = useState<EchoRuleStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  const [checked, setChecked] = useState<{ changed: boolean; attention: boolean; hooksChanged: boolean; target?: EchoKnowledgeTargetCheck } | null>(null);
  const [pack, setPack] = useState<EchoRulePackage | null>(null);
  const [expanded, setExpanded] = useState(false);
  const [hookStatus, setHookStatus] = useState<EchoHookPackageStatus | null>(null);
  const [hookBusy, setHookBusy] = useState(false);
  const [hookError, setHookError] = useState(false);
  const hookSequence = useRef(0);
  useEffect(() => {
    let active = true;
    echoApi.status().then(next => { if (active) setStatus(next); }).catch(() => { if (active) setError(true); });
    const sequence = ++hookSequence.current;
    echoApi.hookStatus().then(next => { if (active && sequence === hookSequence.current) setHookStatus(next); })
      .catch(() => { if (active && sequence === hookSequence.current) setHookError(true); });
    return () => { active = false; ++hookSequence.current; };
  }, []);
  async function run(operation: () => Promise<void>) {
    setBusy(true); setError(false);
    try { await operation(); } catch { setError(true); } finally { setBusy(false); }
  }
  async function runHooks(operation: () => Promise<EchoHookPackageStatus>) {
    const sequence = ++hookSequence.current;
    setHookBusy(true); setHookError(false);
    try { const next = await operation(); if (sequence === hookSequence.current) setHookStatus(next); }
    catch { if (sequence === hookSequence.current) setHookError(true); }
    finally { if (sequence === hookSequence.current) setHookBusy(false); }
  }
  const snapshot = status?.snapshot;
  const currentError = error || Boolean(status?.error);
  const validPackage = Boolean(snapshot && !status?.error);
  const displayedPack = pack?.sha256 === snapshot?.sha256 ? pack : null;
  const readDate = snapshot && Number.isFinite(Date.parse(snapshot.readAt)) ? new Intl.DateTimeFormat("zh-CN", { year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false }).format(new Date(snapshot.readAt)) : "暂未获取";
  return <section className="echo-rule-panel" aria-label="任务规则设置">
    <section className="studio-settings-ai-block echo-rule-panel__card" aria-label="创作规则">
      <div className="studio-settings-ai-block__head"><h4>创作规则</h4><p className="muted">将个人约定用于创作会话、内容做图和文字任务。</p></div>
      <dl className="echo-rule-panel__metadata">
        <dt>使用状态</dt><dd>{currentError ? "状态未确认" : !status ? "正在读取…" : status.enabled ? "已启用" : "未启用"}</dd>
        <dt>规则版本</dt><dd>{snapshot ? "已保存" : "尚未准备"}</dd>
        {snapshot && <><dt>更新时间</dt><dd>{readDate}</dd></>}
      </dl>
      {currentError && <p role="alert">规则读取或更新失败，请重试。{snapshot ? "上次保存的版本已保留。" : "尚无可用版本。"}</p>}
      <label className="echo-rule-panel__toggle"><input aria-label="在新会话使用规则" type="checkbox" checked={status?.enabled ?? false} disabled={busy || !status || (!status.enabled && !validPackage)}
        onChange={event => { const enabled = event.target.checked; void run(async () => setStatus(await echoApi.setEnabled(enabled))); }} />在新会话使用规则</label>
      <div className="echo-rule-panel__actions">
        <button type="button" className="primary-button" disabled={busy} onClick={() => void run(async () => {
          setStatus(await echoApi.readSource()); setChecked(null); setPack(null); setExpanded(false);
        })}>{snapshot ? "更新规则" : "准备规则"}</button>
        <button type="button" className="ghost-button" disabled={busy || hookBusy} onClick={() => void run(async () => {
          setChecked(null);
          const [source, sync, hooks, matrix] = await Promise.all([echoApi.checkSource(), echoApi.checkSynchronization(), hookStatus?.selectedSha256 ? echoApi.checkHookSource() : Promise.resolve(null), echoApi.checkMatrix()]);
          setChecked({ changed: source.changed, attention: !sync.consistent || matrix.state !== "passed", hooksChanged: Boolean(hooks?.changed), target: matrix.targetCheck });
        })}>检查更新</button>
      </div>
      {checked && <div className="echo-rule-panel__source-check" role="status">
        <p>{checked.changed ? "发现规则更新，可更新后用于新会话。" : "规则已是当前版本。"}</p>
        {checked.attention && <p>规则来源尚未一致，当前版本保持不变。</p>}
        {checked.hooksChanged && <p>操作检查的来源有变化，可重新准备检查。</p>}
        <p>{checked.target ? describeEchoTargetCheck(checked.target) : "目标区块未核验。"}</p>
      </div>}
      <p className="muted">准备、更新和开关仅影响新会话，已有会话保留原版本。</p>
      {snapshot && <details className="echo-rule-panel__content" open={expanded} onToggle={event => {
        const open = event.currentTarget.open; setExpanded(open);
        if (open && !displayedPack && !busy) void run(async () => setPack(await echoApi.package(snapshot.sha256)));
      }}><summary>查看规则内容</summary>{displayedPack ? <pre aria-label="个人规则内容"><code>{displayedPack.commonKernel}</code></pre> : <p className="muted">{busy ? "正在读取规则…" : "展开后读取已保存的规则。"}</p>}</details>}
    </section>
    <section className="studio-settings-ai-block echo-rule-panel__card" aria-label="操作检查">
      <div className="studio-settings-ai-block__head"><h4>操作检查</h4><p className="muted">在处理文件和申请权限时，执行已接入的操作检查。</p></div>
      <dl className="echo-rule-panel__metadata">
        <dt>准备状态</dt><dd>{hookError ? "状态未确认" : !hookStatus ? "正在读取…" : hookStatus.available ? "已准备" : "尚未准备"}</dd>
        <dt>使用状态</dt><dd>{hookError ? "状态未确认" : hookStatus?.enabled ? "已开启" : "已关闭"}</dd>
      </dl>
      {hookError && <p role="alert">操作检查未能更新，请重试或刷新状态。</p>}
      {hookBusy && <p role="status">正在更新操作检查…</p>}
      <label className="echo-rule-panel__toggle"><input aria-label="在新会话使用操作检查" type="checkbox" checked={!hookError && (hookStatus?.enabled ?? false)} disabled={hookBusy || hookError || !hookStatus || (!hookStatus.enabled && !hookStatus.available)}
        onChange={event => { const enabled = event.target.checked; void runHooks(() => echoApi.setHooksEnabled(enabled)); }} />在新会话使用操作检查</label>
      <div className="echo-rule-panel__actions">
        <button type="button" className="primary-button" disabled={busy || hookBusy} onClick={() => void runHooks(echoApi.importHooks)}>准备检查</button>
        <button type="button" className="ghost-button" disabled={busy || hookBusy} onClick={() => void runHooks(echoApi.hookStatus)}>刷新状态</button>
      </div>
      <p className="muted">开关仅影响新会话。操作检查目前支持 macOS。</p>
    </section>
  </section>;
}
