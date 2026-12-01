import { useEffect, useState } from 'react';
import { conversationApi, type ConversationPublishingImportPreview } from '../lib/conversation-api.js';

export function ConversationPublishingPreview({ threadId }: { threadId: string }) {
  const [preview, setPreview] = useState<ConversationPublishingImportPreview | null>(null);
  const [finding, setFinding] = useState(false);
  const [jobId, setJobId] = useState('');
  const [error, setError] = useState('');
  useEffect(() => {
    const controller = new AbortController();
    void conversationApi.publishingImportPreview(threadId, controller.signal).then(value => {
      if (!controller.signal.aborted) setPreview(value);
    }).catch(cause => {
      if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : '发布预览读取失败');
    });
    return () => controller.abort();
  }, [threadId]);
  if (!preview) return error ? <p role="alert">{error}</p> : null;
  async function confirm(previewId: string) {
    setFinding(true);
    setError('');
    try { setJobId((await conversationApi.confirmPublishingImport(threadId, previewId)).jobId); }
    catch (cause) { setError(cause instanceof Error ? cause.message : '建档结果待核对'); }
    finally { setFinding(false); }
  }
  return <section className="conversation__approval" aria-label="发布预览">
    <strong>发布预览</strong>
    <p>{preview.summary.ready} 篇待导入，{preview.summary.skipped} 篇已有记录</p>
    {preview.approvals?.map((approval, index) => approval.message && <p key={index}>{approval.message}</p>)}
    {preview.records.filter(row => row.status === 'preview').map((row, index) =>
      <details key={`${row.noteKey}:${index}`}>
        <summary>{row.title} · {row.accountName} · {row.scheduledAt?.replace('T', ' ').replace('+08:00', '')} · 商品卡：{row.productCard?.name ?? '无'}{row.productCard && <small>（规格 ID {row.productCard.skuId}）</small>}</summary>
        <p>{row.description}</p>
        {Boolean(row.tags?.length) && <p>{row.tags?.join(' ')}</p>}
      </details>
    )}
    {jobId || preview.jobId ? <p role="status">飞书建档已开始，任务编号 {jobId || preview.jobId}</p> :
      <button type="button" disabled={finding} onClick={() => void confirm(preview.previewId)}>{finding ? '正在确认' : '确认导入飞书'}</button>}
    {error && <p role="alert">{error}</p>}
  </section>;
}
