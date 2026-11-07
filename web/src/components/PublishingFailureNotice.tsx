import { useEffect, useState } from 'react';
import { publishingWorkspaceApi as api, type PublishingWorkspaceView } from '../lib/publishing-workspace-api.js';

/** 只读现有发布状态；不写入会话历史，也不触发发布或登录检查。 */
export function PublishingFailureNotice({ projectId, active = true, onOpenTasks }: { projectId: string | null; active?: boolean; onOpenTasks?: () => void }) {
  const [snapshot, setSnapshot] = useState<{ projectId: string; view?: PublishingWorkspaceView; error?: string } | null>(null);
  useEffect(() => {
    if (!active || !projectId) return;
    let cancelled = false, loading = false;
    const refresh = async () => {
      if (loading) return;
      loading = true;
      try {
        const view = await api.read(projectId);
        if (!cancelled) setSnapshot({ projectId, view });
      } catch {
        if (!cancelled) setSnapshot({ projectId, error: '发布状态暂时无法读取，请到发布区刷新查看。' });
      } finally { loading = false; }
    };
    void refresh();
    const timer = setInterval(() => { void refresh(); }, 15_000);
    return () => { cancelled = true; clearInterval(timer); };
  }, [projectId, active]);
  if (!active || !projectId || snapshot?.projectId !== projectId) return null;
  if (snapshot.error) return <div className="conversation__notice" role="status" aria-label="发布提醒">{snapshot.error}</div>;
  const view = snapshot.view;
  if (!view) return null;
  const tasks = view.tasks.filter(item => item.status === 'failed' || item.status === 'unknown' || item.requiredAction === 'login');
  const stops = view.accountStates.filter(state => state.stop && !tasks.some(item => item.bindingId === state.bindingId) && view.bindings.some(binding => binding.id === state.bindingId && binding.enabled));
  if (!tasks.length && !stops.length) return null;
  return <div className="conversation__notice" role="status" aria-label="发布提醒"><div>
    {tasks.map(item => <p key={item.id}>{view.bindings.find(binding => binding.id === item.bindingId)?.name || '发布账号'} · {item.task.title}：{item.status === 'unknown' ? '发送结果未确认，请先查看原作品，避免重复发布。' : item.requiredAction === 'login' ? `本篇尚未发出，请在原窗口重新登录后，到发布区${item.status === 'failed' ? '重新准备原任务' : '重新确认原任务内容与排期'}。${item.feishu ? '飞书已记为「发布失败」时，将原记录改回「待发布」。' : ''}` : '发布未完成，请到发布区查看原任务的失败原因。'}</p>)}
    {stops.map(state => <p key={state.bindingId}>{view.bindings.find(binding => binding.id === state.bindingId)?.name}：此前一篇的发布异常尚未处理，请到发布区查看原记录，确认发送结果后再继续。</p>)}
    {onOpenTasks && <button type="button" onClick={onOpenTasks}>查看发布任务</button>}
  </div></div>;
}
