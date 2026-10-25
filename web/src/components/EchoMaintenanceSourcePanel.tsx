import { useEffect, useState } from 'react';
import type { MaintenanceStatus, MaintenanceContext, MaintenanceSourceFile, SourceChangePlan, SourceChangeCheck } from '@core/echo-maintenance-source.js';
import { WorkbenchSelect } from './WorkbenchSelect.js';

export interface EchoMaintenanceApi {
  status(): Promise<MaintenanceStatus>;
  setRoot(input: { root: string }): Promise<MaintenanceStatus>;
  disconnect(): Promise<MaintenanceStatus>;
  context(input: { sourceFile: MaintenanceSourceFile }): Promise<MaintenanceContext>;
  prepare(input: { sourceFile: MaintenanceSourceFile; expectedSourceSha256: string; proposedContent: string }): Promise<SourceChangePlan>;
  reconcile(input: { planId: string }): Promise<SourceChangeCheck>;
}
/** onProjectHandoff 仅准备用户选定的已有来源项目会话输入，不创建或发送会话。 */
export function EchoMaintenanceSourcePanel({ api, onProjectHandoff }: {
  api: EchoMaintenanceApi;
  onProjectHandoff: (input: { root: string; prompt: string; planId: string }) => void | Promise<void>;
}) {
  const [status, setStatus] = useState<MaintenanceStatus | null>(null), [root, setRoot] = useState('');
  const [file, setFile] = useState<MaintenanceSourceFile>('config/AGENTS.md');
  const [context, setContext] = useState<MaintenanceContext | null>(null), [content, setContent] = useState('');
  const [plan, setPlan] = useState<SourceChangePlan | null>(null), [check, setCheck] = useState<SourceChangeCheck | null>(null);
  const [busy, setBusy] = useState(false), [error, setError] = useState(''), [notice, setNotice] = useState('');
  useEffect(() => { let active = true; void api.status().then(value => { if (active) { setStatus(value); setRoot(value.root ?? ''); } }).catch(cause => { if (active) setError(cause instanceof Error ? cause.message : '来源连接无法读取'); }); return () => { active = false; }; }, [api]);
  const clear = () => { setContext(null); setContent(''); setPlan(null); setCheck(null); setNotice(''); };
  async function run(action: () => Promise<void>) { setBusy(true); setError(''); try { await action(); } catch (cause) { setError(cause instanceof Error ? cause.message : '来源维护操作失败'); } finally { setBusy(false); } }
  return <section className="settings-service-card" aria-label="规则维护来源">
    <h4>规则维护来源</h4><p>连接包含规则与同步映射的来源项目。这里读取原文和准备修改建议；规则批准与执行沿用来源项目的要求。</p>
    <label className="field-label">来源项目目录<input aria-label="来源项目目录" disabled={busy} value={root} onChange={event => { setRoot(event.target.value); clear(); }} /></label>
    <div className="settings-service-actions"><button className="ghost-button" disabled={busy || !root.trim()} onClick={() => void run(async () => { const value = await api.setRoot({ root: root.trim() }); clear(); setStatus(value); })}>连接来源项目</button>
      {status?.configured && <button className="ghost-button" disabled={busy} onClick={() => void run(async () => { setStatus(await api.disconnect()); clear(); setRoot(''); })}>断开来源</button>}</div>
    {status && <p role="status">{status.root && <>已连接：{status.root}。 </>}{status.reason}</p>}{error && <p role="alert">{error}</p>}{notice && <p role="status">{notice}</p>}
    <div aria-label="知识记录类型核对"><h4>知识记录类型核对</h4>
      <button className="ghost-button" disabled={busy} onClick={() => void run(async () => { setStatus(await api.status()); })}>核对知识记录类型</button>
      <p role="status">{status?.captureTypes?.reason ?? '尚未读取类型核对结果。'}</p>
      {status?.captureTypes && <><ul>{status.captureTypes.issues.map(issue => <li key={issue}>{issue}</li>)}</ul>
        {status.captureTypes.runtimeDifferences.length > 0 && <p>当前运行版本与来源不同：{status.captureTypes.runtimeDifferences.join('、')}</p>}
        <details><summary>来源版本与修正文稿</summary><pre>{JSON.stringify(status.captureTypes.sourceSha256, null, 2)}</pre>
          {status.captureTypes.documentationCandidate && <pre>{JSON.stringify(status.captureTypes.documentationCandidate.patch, null, 2)}</pre>}</details>
        {status.captureTypes.handoffPrompt && status.captureTypes.root && <button className="ghost-button" disabled={busy || root.trim() !== status.root} onClick={() => void run(async () => {
          const fresh = await api.status(); setStatus(fresh);
          if (!fresh.captureTypes?.handoffPrompt || !fresh.captureTypes.root) throw new Error('来源已变化，请重新核对类型');
          await onProjectHandoff({ root: fresh.captureTypes.root, prompt: fresh.captureTypes.handoffPrompt, planId: 'capture-types-' + Object.values(fresh.captureTypes.sourceSha256).join('-') });
          setNotice('类型维护建议已放入已有来源项目会话，请审阅后发送。');
        })}>在已有来源项目会话中审阅类型差异</button>}
      </>}
    </div>
    {status?.configured && <>
      <WorkbenchSelect label="规则来源文件" value={file} disabled={busy} options={[{ value: 'config/AGENTS.md', label: 'Codex 规则' }, { value: 'config/CLAUDE.md', label: 'Claude 规则' }]} onChange={value => { clear(); setFile(value as MaintenanceSourceFile); }} />
      <button className="ghost-button" disabled={busy || root.trim() !== status.root} onClick={() => void run(async () => { const value = await api.context({ sourceFile: file }); clear(); setContext(value); setContent(value.content); })}>读取来源当前版本</button>
      {context && <><label className="field-label">来源修改建议<textarea aria-label="来源修改建议" disabled={busy} value={content} onChange={event => { setContent(event.target.value); setPlan(null); setCheck(null); }} /></label>
        <button className="ghost-button" disabled={busy || content === context.content} onClick={() => void run(async () => { setPlan(await api.prepare({ sourceFile: context.sourceFile, expectedSourceSha256: context.sha256, proposedContent: content })); setCheck(null); })}>预览来源修改与影响</button></>}
      {plan && <div aria-label="来源修改预览"><p>待来源项目审阅：{plan.sourceFile}</p><div className="knowledge-save-preview"><section><h3>原文</h3><pre>{plan.before}</pre></section><section><h3>修改建议</h3><pre>{plan.after}</pre></section></div>
        <p>涉及的目标知识区：</p><ul>{plan.targets.map(target => <li key={`${target.article}:${target.zone}`}>{target.article} · {target.zone}</li>)}</ul>{plan.targets.length === 0 && <p>此来源没有固定映射目标。</p>}
        <p>以下操作把建议放入已存在的来源项目会话，由本人审阅后发送。工作台不会在此处修改规则文件。</p>
        <button className="ghost-button" disabled={busy} onClick={() => void run(async () => { await onProjectHandoff({ root: plan.root, prompt: plan.handoffPrompt, planId: plan.id }); setNotice('修改建议已交给已有来源项目会话，请审阅后发送。'); })}>在已有来源项目会话中审阅</button>
        <button className="ghost-button" disabled={busy} onClick={() => void run(async () => { setCheck(await api.reconcile({ planId: plan.id })); })}>核对来源执行结果</button>
        {check && <p role="status">{check.reason}</p>}
      </div>}
    </>}
  </section>;
}
