import { useEffect, useRef, useState } from 'react';
import { knowledgeApi } from '../lib/knowledge-api.js';
import type { PipelineReview, PipelineReviewHandoff, PipelineSource } from '@core/echo-pipeline-review.js';

export function KnowledgePipelineReviewPanel({ source, onClose, onHandoff }: { source: PipelineSource; onClose: () => void; onHandoff: (value: PipelineReviewHandoff) => void }) {
  const [review, setReview] = useState<PipelineReview | null>(null), [error, setError] = useState(''), [busy, setBusy] = useState(true);
  const lock = useRef(false), generation = useRef(0);
  useEffect(() => {
    const token = ++generation.current; setReview(null); setError(''); setBusy(true);
    void knowledgeApi.pipelinePreview(source).then(value => { if (token === generation.current) setReview(value); }).catch(cause => { if (token === generation.current) setError(cause instanceof Error ? cause.message : String(cause)); }).finally(() => { if (token === generation.current) setBusy(false); });
    return () => { generation.current++; };
  }, [source.threadId, source.turnId, source.itemId]);
  async function save() {
    if (!review || lock.current) return; lock.current = true; setBusy(true); setError(''); const token = generation.current;
    try { const handoff = await knowledgeApi.pipelineDraft(review.id); if (token === generation.current) onHandoff(handoff); }
    catch (cause) { if (token === generation.current) setError(cause instanceof Error ? cause.message : String(cause)); }
    finally { lock.current = false; if (token === generation.current) setBusy(false); }
  }
  return <section aria-label="管线成品审阅" className="knowledge-library-panel__preview">
    <h3>审阅管线结果</h3>
    {busy && <p role="status">正在核对来源与当前授权…</p>}
    {error && <p role="alert">{error}</p>}
    {review && <>
      {review.transition ? <><p>选题状态：{review.transition.old_status} → {review.transition.new_status}</p><p>知识页：{review.transition.path}</p><pre>{review.transition.afterContent}</pre><p>下一步打开这篇知识页预览，确认保存后才会修改原文。</p></> : <>
        {review.documents.map((doc, index) => <article key={index}><h4>{doc.suggestedRelativePath}</h4><p>用途：{doc.layer === 'project' ? '当前项目成品' : `新建${doc.layer === 'published' ? '发布记录' : doc.layer === 'topic' ? '选题文稿' : '资料记录'}`}</p><pre>{doc.markdown}</pre></article>)}
        <p>{['draft', 'content-draft', 'topic-card-draft', 'intake', 'publish-status-suggest', 'publish-backfill'].includes(review.command) ? '先保存到当前项目，再进入知识页的新建预览。' : '保存到当前项目；飞书交接仅作为建议，发布包不会自动发布。'}</p>
      </>}
      <button className="primary-button" disabled={busy || !!error} onClick={() => void save()}>{review.transition ? '载入知识页草稿并预览' : '保存到当前项目并继续'}</button>
    </>}
    <button className="ghost-button" disabled={busy} onClick={onClose}>关闭审阅</button>
  </section>;
}
