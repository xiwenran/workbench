import { useEffect, useRef, useState } from 'react';
import type { FeedbackAccount, FeedbackPreview } from '@core/operations-feedback.js';
import { operationsFeedbackApi as api, FeedbackWriteUnconfirmedError, type FeedbackCollectionPlan } from '../lib/operations-feedback-api.js';
import { WorkbenchModal } from './WorkbenchModal.js';
import { WorkbenchSelect } from './WorkbenchSelect.js';

type Source = 'yixiaoer' | 'bitbrowser';
const sourceNames = { yixiaoer: '蚁小二', bitbrowser: '比特浏览器' };
const platforms = { xhs: '小红书', douyin: '抖音', x: 'X' };
const states = { idle: '待更新', running: '更新中', success: '更新成功', failed: '更新失败' };
const date = (value: string | null) => value ? new Date(value).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false }) : '无记录';
const message = (error: unknown) => error instanceof Error ? error.message : '操作未完成。';
type SourcePreview = { account: FeedbackAccount; source: Source; coverage: string; preview: FeedbackPreview };
type UpdateResult = { accountId: string; name: string; text: string; issue?: boolean; collectAttempt?: { previous: string | null } };

export function FeedbackCollectionControls({ projectId, accounts, plans, onChange, refreshing }: {
  projectId: string;
  accounts: FeedbackAccount[];
  plans: FeedbackCollectionPlan[];
  onChange: () => void;
  refreshing: boolean;
}) {
  const [busy, setBusy] = useState('');
  const [preview, setPreview] = useState<SourcePreview | null>(null);
  const [results, setResults] = useState<UpdateResult[]>([]);
  const active = useRef(true);
  useEffect(() => { active.current = true; return () => { active.current = false; }; }, []);
  const planByAccount = new Map(plans.map(plan => [plan.accountId, plan]));
  const updateable = accounts.filter(account => {
    const plan = planByAccount.get(account.id);
    return plan && plan.state !== 'running' && account.platform !== 'x';
  });
  const report = (account: FeedbackAccount, text: string, issue = false, collectAttempt?: UpdateResult['collectAttempt']) => {
    if (active.current) setResults(previous => [...previous.filter(item => item.accountId !== account.id), { accountId: account.id, name: account.name, text, issue, collectAttempt }]);
  };
  function reportError(account: FeedbackAccount, error: unknown, collecting = false) {
    report(account, message(error), true, collecting && error instanceof FeedbackWriteUnconfirmedError ? { previous: planByAccount.get(account.id)?.lastAttemptAt ?? null } : undefined);
  }
  async function updateSelected() {
    if (busy || !updateable.length) return;
    setResults([]);
    try {
      for (const account of updateable) {
        if (!active.current) return;
        setBusy(`正在更新「${account.name}」…`);
        try {
          const result = await api.collect(projectId, account.id);
          report(account, result.duplicate ? '这批数据已保存。' : `已保存 ${result.imported} 条反馈。`);
        } catch (error) {
          reportError(account, error, true);
          if (error instanceof FeedbackWriteUnconfirmedError) break;
        }
      }
    } finally {
      if (active.current) { setBusy(''); onChange(); }
    }
  }
  async function readSource(account: FeedbackAccount, source: Source) {
    if (busy) return;
    setBusy(`正在读取「${account.name}」的${sourceNames[source]}数据…`);
    setResults(previous => previous.filter(item => item.accountId !== account.id));
    try {
      const fetched = await (source === 'bitbrowser' ? api.fetchBitbrowser : api.fetchYixiaoer)(projectId, account.id);
      if (!active.current) return;
      const inspected = await (source === 'bitbrowser' ? api.previewBitbrowser : api.previewYixiaoer)(projectId, fetched.token, fetched.suggestedMapping);
      if (inspected.accountId !== account.id) throw new Error('预览与所选账号不一致，未保存数据。');
      if (active.current) setPreview({ account, source, coverage: fetched.coverage, preview: inspected });
    } catch (error) { reportError(account, error); }
    finally { if (active.current) setBusy(''); }
  }
  async function saveSource() {
    if (!preview || busy) return;
    const { account, source, preview: batch } = preview;
    setBusy('正在保存数据来源和反馈…');
    try {
      const saved = await api.confirm(projectId, batch.token);
      report(account, `已设置${sourceNames[source]}为更新来源。${saved.duplicate ? '这批反馈已有记录。' : `已保存 ${saved.imported} 条反馈。`}`);
    } catch (error) { reportError(account, error); }
    finally {
      if (active.current) { setBusy(''); setPreview(null); onChange(); }
    }
  }
  async function saveSchedule(account: FeedbackAccount, enabled: boolean, intervalHours: FeedbackCollectionPlan['intervalHours']) {
    if (busy) return;
    setBusy('正在保存自动更新设置…');
    try {
      const saved = await api.schedule(projectId, { accountId: account.id, enabled, intervalHours });
      report(account, saved.enabled ? `已开启自动更新，每 ${saved.intervalHours} 小时一次。` : '已关闭自动更新。');
    } catch (error) { reportError(account, error); }
    finally { if (active.current) { setBusy(''); onChange(); } }
  }

  const disabled = Boolean(busy) || refreshing;
  return <details className="ops-feedback__collection">
    <summary>数据更新</summary>
    <div className="ops-feedback__collection-head">
      <p className="research-muted">手动更新当前筛选中已配置来源的账号；自动更新在工作台运行时执行。</p>
      <button type="button" className="primary-button" disabled={disabled || !updateable.length} onClick={() => void updateSelected()}>更新所选账号{updateable.length ? `（${updateable.length}）` : ''}</button>
    </div>
    {busy && <p role="status">{busy}</p>}
    {results.length > 0 && <ul className="ops-feedback__update-results" aria-label="数据更新结果">{results.map(result => {
      const plan = planByAccount.get(result.accountId);
      const checking = result.collectAttempt && plan?.state === 'running';
      const resolved = result.collectAttempt && plan?.lastAttemptAt !== result.collectAttempt.previous && (plan?.state === 'success' || plan?.state === 'failed') ? plan : null;
      const issue = resolved ? resolved.state === 'failed' : result.issue && !checking;
      return <li key={result.accountId} role={issue ? 'alert' : 'status'}>{result.name}：{checking ? '工作台仍在更新此账号，结果会自动刷新。' : resolved?.message || result.text}{issue ? ' 已有记录仍可查看。' : ''}</li>;
    })}</ul>}
    <div className="ops-feedback__collection-list">
      {accounts.map(account => {
        const plan = planByAccount.get(account.id);
        const source = plan ? plan.source ?? 'yixiaoer' : null;
        return <article key={account.id} className="ops-feedback__collection-row" aria-label={`${account.name}数据更新`}>
          <div>
            <strong>{platforms[account.platform]} · {account.name}</strong>
            <small>{source ? `来源：${sourceNames[source]} · ${plan?.enabled ? `每 ${plan.intervalHours} 小时自动更新` : '自动更新已关闭'}` : '尚未设置更新来源'}</small>
            {plan && <><small>最近成功：{date(plan.lastSuccessAt)}{plan.enabled && plan.nextRunAt ? ` · 下次：${date(plan.nextRunAt)}` : ''}</small><small>{states[plan.state]}{plan.lastAttemptAt ? ` · ${date(plan.lastAttemptAt)}` : ''} · {plan.message}</small></>}
          </div>
          {account.platform === 'x' ? <small>暂未接入 X 的数据来源。</small> : <div className="ops-feedback__collection-actions">
            {plan && <>
              <label className="ops-feedback__check"><input type="checkbox" role="switch" aria-label={`${account.name}自动更新`} checked={plan.enabled} disabled={disabled || plan.state === 'running'} onChange={event => void saveSchedule(account, event.target.checked, plan.intervalHours)}/>自动更新</label>
              <WorkbenchSelect label={`${account.name}更新间隔`} value={String(plan.intervalHours)} disabled={disabled || plan.state === 'running'} options={[6,12,24].map(hours => ({ value: String(hours), label: `${hours} 小时` }))} onChange={value => void saveSchedule(account, plan.enabled, Number(value) as FeedbackCollectionPlan['intervalHours'])}/>
            </>}
            <WorkbenchSelect label={`${account.name}数据来源`} displayLabel={source ? '核对来源' : '设置来源'} value="" disabled={disabled || plan?.state === 'running'} options={[
              { value: 'yixiaoer', label: sourceNames.yixiaoer, ...(source === 'yixiaoer' ? { description: '当前来源' } : {}) },
              ...(account.platform === 'xhs' ? [{ value: 'bitbrowser', label: sourceNames.bitbrowser, ...(source === 'bitbrowser' ? { description: '当前来源' } : {}) }] : [])
            ]} onChange={value => void readSource(account, value as Source)}/>
          </div>}
        </article>;
      })}
      {!accounts.length && <p className="research-muted">当前范围内没有账号。</p>}
    </div>
    {preview && <WorkbenchModal label="核对数据来源" compact onClose={() => { if (!busy) setPreview(null); }}>
      <div className="ops-feedback__source-preview">
        <p>{platforms[preview.account.platform]} · {preview.account.name} · {sourceNames[preview.source]}</p>
        <p>预览 {preview.preview.rows.length} 篇作品。{preview.coverage}</p>
        <p>取得时间：{date(preview.preview.observedAt)}</p>
        <p>识别到的字段：{Object.values(preview.preview.mapping).join('、')}</p>
        <ul aria-label="作品示例">{preview.preview.rows.slice(0, 3).map(row => <li key={row.platformPostId}>{row.title}</li>)}</ul>
        <p>确认后保存累计反馈，并将此来源用于后续更新；自动更新默认关闭，可重新开启。</p>
        {busy && <p role="status">{busy}</p>}
        <div className="ops-feedback__dialog-actions"><button type="button" className="ghost-button" disabled={Boolean(busy)} onClick={() => setPreview(null)}>取消</button><button type="button" className="primary-button" disabled={Boolean(busy)} onClick={() => void saveSource()}>确认来源并保存</button></div>
      </div>
    </WorkbenchModal>}
  </details>;
}
