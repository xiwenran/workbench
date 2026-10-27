import { useEffect, useRef, useState } from 'react';
import { assistanceApi, type AssistanceProposal } from '../lib/publishing-assistance-api.js';
import { PublishingConversation, type PublishingConversationProps } from './PublishingConversation.js';
import { WorkbenchModal } from './WorkbenchModal.js';

const labels: Record<string, string> = { ai: '图片服务', cache: '缓存', yixiaoer: '蚁小二', feishu: '飞书', schedule: '时间安排', aiWriting: '写作服务', baseUrl: '服务地址', apiBaseUrl: '服务地址', model: '模型', enabled: '启用写作', provider: '服务类型', autoCleanup: '自动清理缓存', retentionDays: '缓存保留天数', teamId: '团队编号', clientId: '客户端编号', appId: '应用编号', tableId: '表格编号', wikiUrl: '资料页面', tables: '平台表格', xiaohongshu: '小红书', douyin: '抖音', defaultMusic: '默认音乐', id: '编号', text: '名称', periods: '发布时间窗' };
function settingsRows(value: Record<string, unknown>, prefix = ''): { label: string; text: string }[] {
  return Object.entries(value).flatMap(([key, item]) => {
    const label = [prefix, labels[key] || key].filter(Boolean).join(' · ');
    if (Array.isArray(item)) return [{ label, text: item.map(period => period && typeof period === 'object' && 'startTime' in period ? `${period.startTime}—${period.endTime}，间隔 ${period.intervalMinutes} 分钟` : String(period)).join('；') }];
    if (item && typeof item === 'object') return settingsRows(item as Record<string, unknown>, label);
    return [{ label, text: item === null ? '清空' : typeof item === 'boolean' ? item ? '是' : '否' : String(item) }];
  });
}
export function SettingsAssistancePanel(props: { projectId: string; conversation?: PublishingConversationProps; onApplied: () => void }) {
  return props.projectId ? <ProjectSettingsAssistance key={props.projectId} {...props} /> : <p className="settings-inline-notice">先选择一个项目，再通过 AI 对话整理设置。</p>;
}
function ProjectSettingsAssistance({ projectId, conversation, onApplied }: { projectId: string; conversation?: PublishingConversationProps; onApplied: () => void }) {
  const [proposals, setProposals] = useState<AssistanceProposal[]>([]), [error, setError] = useState('');
  const [confirm, setConfirm] = useState<AssistanceProposal>(), [busy, setBusy] = useState(false);
  const live = useRef(true), pending = useRef(false), generation = useRef(0);
  async function refresh() {
    if (pending.current) return;
    const current = ++generation.current;
    try { const result = await assistanceApi.read(projectId); if (live.current && current === generation.current) { setProposals(result.proposals.filter(value => value.kind === 'settings' && !value.applied && !value.dismissed)); setError(''); } }
    catch (error) { if (live.current && current === generation.current) setError(error instanceof Error ? error.message : '建议读取未完成'); }
  }
  useEffect(() => { live.current = true; void refresh(); const timer = setInterval(() => { void refresh(); }, 10000); return () => { live.current = false; ++generation.current; clearInterval(timer); }; }, [projectId]);
  async function apply() {
    if (!confirm || pending.current || !proposals.some(value => value.id === confirm.id && value.digest === confirm.digest)) return;
    pending.current = true; ++generation.current; setBusy(true);
    try { const next = await assistanceApi.applySettings(projectId, confirm.id, confirm.digest); if (live.current) { setProposals(next.proposals.filter(value => value.kind === 'settings' && !value.applied && !value.dismissed)); setConfirm(undefined); onApplied(); } }
    catch (error) { if (live.current) setError(error instanceof Error ? error.message : '设置尚未保存'); }
    finally { pending.current = false; if (live.current) setBusy(false); }
  }
  async function dismiss(proposal: AssistanceProposal) {
    if (pending.current) return;
    pending.current = true; ++generation.current; setBusy(true);
    try { const next = await assistanceApi.dismiss(projectId, proposal.id, proposal.digest); if (live.current) { setProposals(next.proposals.filter(value => value.kind === 'settings' && !value.applied && !value.dismissed)); if (confirm?.id === proposal.id) setConfirm(undefined); } }
    catch (error) { if (live.current) setError(error instanceof Error ? error.message : '建议尚未忽略'); }
    finally { pending.current = false; if (live.current) setBusy(false); }
  }
  return <section className="settings-assistance" aria-label="AI 填写设置"><details open><summary>让 AI 帮忙填写设置</summary><p>描述要调整的服务、模型、缓存或发布时间窗，AI 会整理成建议。核对后才保存；密钥、登录授权与发布主机开关仍在安全入口操作。</p>
    {conversation ? <PublishingConversation {...conversation} purpose="settings" onTurnCompleted={() => { conversation.onTurnCompleted?.(); void refresh(); }} /> : <p>连接 AI 对话后可生成设置建议。</p>}
    <button type="button" disabled={busy} onClick={() => { void refresh(); }}>刷新填写建议</button>
    {error && <p role="alert">{error}</p>}
    {proposals.map(proposal => <article key={proposal.id}><h3>{proposal.target === 'rongjing' ? '融景设置建议' : '知发设置建议'}</h3><dl>{settingsRows(proposal.value).map(row => <div key={row.label}><dt>{row.label}</dt><dd>{row.text}</dd></div>)}</dl><button type="button" disabled={busy} onClick={() => setConfirm(proposal)}>核对并保存所列设置</button><button type="button" disabled={busy} onClick={() => { void dismiss(proposal); }}>忽略建议</button></article>)}
    {confirm && <WorkbenchModal label="确认保存 AI 设置建议" compact onClose={() => { if (!busy) setConfirm(undefined); }}><p>只保存当前列出的设置，不验证账号、不上传或发布。若设置已在别处变更，本次建议将被拒绝。</p><dl>{settingsRows(confirm.value).map(row => <div key={row.label}><dt>{row.label}</dt><dd>{row.text}</dd></div>)}</dl><button type="button" disabled={busy} onClick={() => setConfirm(undefined)}>返回检查</button><button type="button" disabled={busy} onClick={() => { void apply(); }}>确认保存</button></WorkbenchModal>}
  </details></section>;
}
