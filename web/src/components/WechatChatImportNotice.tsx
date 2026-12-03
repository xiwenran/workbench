import { useEffect, useState } from 'react';
import type { WechatChatTask } from '@core/wechat-chat-import-types.js';
import { wechatChatImportApi as api } from '../lib/wechat-chat-import-api.js';

const labels: Record<string, string> = { received: '已接收', importing: '正在整理文字', waiting: '正在准备分析', submitting: '正在发送分析', analysing: '正在分析', needs_answer: '需要确认聊天身份', replied: '会话已有回复', failed: '需要处理', uncertain: '需要核对原会话', duplicate: '已有相同记录' };
export function WechatChatImportNotice({ onOpen }: { onOpen: (threadId: string, cwd: string) => void }) {
  const [tasks, setTasks] = useState<WechatChatTask[]>([]);
  const [error, setError] = useState('');
  const [dismissed, setDismissed] = useState<Record<string, string>>({});
  useEffect(() => {
    let active = true, reading = false;
    const refresh = async () => {
      if (reading) return; reading = true;
      try { const s = await api.status(); if (active) { const list = Array.isArray(s?.tasks) ? s.tasks : []; setTasks(list); setError(list.length ? s.error ?? '' : ''); } }
      catch (e) { if (active) setError(current => current || '聊天导入连接暂不可用，请在设置中查看'); }
      finally { reading = false; }
    };
    const onVisibility = () => { if (!document.hidden) void refresh(); };
    document.addEventListener('visibilitychange', onVisibility);
    void refresh(); const timer = setInterval(() => { if (!document.hidden) void refresh(); }, 8000);
    return () => { active = false; clearInterval(timer); document.removeEventListener('visibilitychange', onVisibility); };
  }, []);
  const task = tasks.find(t => t.seenState !== t.state && dismissed[t.id] !== t.state);
  const target = task?.threadId ? task : tasks.find(t => t.id === task?.duplicateOf);
  async function dismiss() {
    if (!task) return;
    try { await api.acknowledge(task.id, task.state); setDismissed(s => ({ ...s, [task.id]: task.state })); }
    catch (e) { setError(e instanceof Error ? e.message : '回执保存失败'); }
  }
  if (!task) return null;
  return <aside className="wechat-chat-import-notice" aria-label="微信聊天导入进度">
    <p role="status">微信聊天导入 · {task ? labels[task.state] : '需要处理'}</p>
    {(task?.error || error) && <p role="alert">{task?.error || error}</p>}
    {target?.threadId && target.cwd && <button type="button" className="primary-button" onClick={() => { onOpen(target.threadId!, target.cwd!); void dismiss(); }}>打开 AI 会话</button>}
    {task?.state === 'failed' && !task.threadId && <button type="button" className="ghost-button" onClick={() => void api.retry(task.id).then(s => { setTasks(s.tasks); setError(''); }).catch(e => setError(e.message))}>重试</button>}
    <button type="button" className="ghost-button" aria-label="暂时收起聊天导入进度" onClick={() => void dismiss()}>收起</button>
  </aside>;
}
