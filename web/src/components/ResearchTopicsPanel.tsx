import { useEffect, useRef, useState } from 'react';
import type { CommentPage, CommentPlatform, TopicPlatform, TopicsView } from '@core/social-research/yizhuan-topics.js';
import { socialResearchApi } from '../lib/social-research-api.js';
import { WorkbenchSelect } from './WorkbenchSelect.js';

const platforms = [
  { value: 'douyin', label: '抖音' },
  { value: 'xiaohongshu', label: '小红书' },
  { value: 'bilibili', label: 'B 站' },
  { value: 'weibo', label: '微博' },
] satisfies { value: TopicPlatform; label: string }[];
const chinaTime = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});

function errorText(error: unknown) {
  return error instanceof Error ? error.message : '读取失败，请重试。';
}

function WorkComments({ platform, active }: { platform: CommentPlatform; active: boolean }) {
  const [input, setInput] = useState('');
  const [target, setTarget] = useState('');
  const [page, setPage] = useState<CommentPage>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const pending = useRef<AbortController | undefined>(undefined);
  const name = platform === 'douyin' ? '抖音' : '小红书';
  useEffect(() => {
    if (active) return () => pending.current?.abort();
  }, [active]);
  async function read(more = false) {
    const work = more ? target : input.trim();
    const cursor = more ? page?.nextCursor : undefined;
    if (!active || !work || pending.current || more && cursor == null) return;
    const controller = new AbortController();
    pending.current = controller;
    setBusy(true);
    setError('');
    try {
      const result = await socialResearchApi.topicComments(platform, work, cursor ?? undefined, controller.signal);
      if (controller.signal.aborted) return;
      setTarget(work);
      setPage(previous => more && previous ? { ...result, items: [...previous.items, ...result.items] } : result);
    } catch (error) {
      if (!controller.signal.aborted) setError(errorText(error));
    } finally {
      pending.current = undefined;
      setBusy(false);
    }
  }
  return <details className="research-analysis">
    <summary>看{name}作品评论</summary>
    <form className="research-form" onSubmit={event => { event.preventDefault(); void read(); }}>
      <label className="research-field">作品链接或编号
        <input aria-label={name + '作品链接或编号'} placeholder="输入带作品编号的完整链接" maxLength={2000}
          value={input} disabled={busy} onChange={event => setInput(event.target.value)} />
      </label>
      <button type="submit" className="ghost-button" disabled={busy || !input.trim()}>{busy ? '读取中…' : '读取评论'}</button>
    </form>
    {error && <p className="research-error" role="alert">{error}</p>}
    {page && <>
      <p className="research-muted">已读取 {page.items.length} 条评论样本{input.trim() !== target && '，来自 ' + target}</p>
      {page.items.length > 0 ? <ol>{page.items.map((item, index) => <li key={index}>
        {item.author && <strong>{item.author}</strong>}<p>{item.text}</p>
        {item.likeCount !== null && <small>点赞 {item.likeCount} </small>}
        {item.replyCount !== null && <small>回复 {item.replyCount}</small>}
      </li>)}</ol> : <p>本次未返回评论样本。</p>}
      {page.continuationUnknown && <p className="research-muted">本次没有取得可用的续页位置。</p>}
      {page.nextCursor !== null && <button type="button" className="ghost-button" disabled={busy || input.trim() !== target}
        onClick={() => void read(true)}>加载更多评论</button>}
    </>}
  </details>;
}

export function ResearchTopicsPanel({ active }: { active: boolean }) {
  const [platform, setPlatform] = useState<TopicPlatform>('douyin');
  const [view, setView] = useState<TopicsView>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const refreshRevision = useRef(0);
  const pending = useRef(false);
  useEffect(() => {
    if (!active) return;
    const controller = new AbortController();
    const read = async () => {
      if (pending.current) return;
      const revision = refreshRevision.current;
      try {
        const result = await socialResearchApi.topics(controller.signal);
        if (!controller.signal.aborted && revision === refreshRevision.current) {
          setView(result);
          setError('');
        }
      } catch (error) {
        if (!controller.signal.aborted && revision === refreshRevision.current) setError(errorText(error));
      }
    };
    const onVisibility = () => { if (!document.hidden) void read(); };
    document.addEventListener('visibilitychange', onVisibility);
    void read();
    const timer = setInterval(() => { if (!document.hidden) void read(); }, 30_000);
    return () => { clearInterval(timer); document.removeEventListener('visibilitychange', onVisibility); controller.abort(); };
  }, [active]);
  async function refresh() {
    if (pending.current) return;
    pending.current = true;
    refreshRevision.current++;
    setBusy(true);
    setError('');
    try {
      setView(await socialResearchApi.refreshTopics());
    } catch (error) {
      setError(errorText(error));
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }
  const board = view?.boards[platform];
  const refreshing = busy || !!view?.refreshing;
  return <div className="research-workspace">
    <div className="research-form">
      <label className="research-field">筛选平台
        <WorkbenchSelect label="热点平台" options={platforms} value={platform}
          onChange={value => { const selected = platforms.find(option => option.value === value); if (selected) setPlatform(selected.value); }} />
      </label>
      <button type="button" className="primary-button" disabled={refreshing} onClick={() => void refresh()}>
        {refreshing ? '正在更新…' : '立即更新'}
      </button>
      <p className="research-muted">数据来自易撰。每天 08:00 和 20:00（北京时间）自动更新，错过后当天打开工作台会补上最近一档。</p>
      {(error || view?.refreshProblem) && <p className="research-error" role="alert">{error || view?.refreshProblem}</p>}
    </div>
    <div className="research-result-pane">
      <section className="research-analysis" aria-label="热点榜单">
        <h3>{platforms.find(option => option.value === platform)?.label}热榜</h3>
        <p className="research-muted">{board?.updatedAt ? '上次成功更新：' + chinaTime.format(new Date(board.updatedAt)) + '（北京时间）' : '尚未更新，可以点击「立即更新」。'}</p>
        {board?.problem && <p className="research-error" role="status">{board.problem}</p>}
        {board && board.items.length > 0 ? <div className="research-table-scroll"><table>
          <thead><tr><th scope="col">排名</th><th scope="col">话题</th><th scope="col">热度</th></tr></thead>
          <tbody>{board.items.map((item, index) => <tr key={index}>
            <td>{item.rank ?? index + 1}</td>
            <td>{item.url ? <a href={item.url} target="_blank" rel="noopener noreferrer">{item.title}</a> : item.title}</td>
            <td>{item.hot ?? '—'}</td>
          </tr>)}</tbody>
        </table></div> : board?.updatedAt ? <p>上次成功更新时，榜单没有返回条目。</p> : null}
      </section>
      {(platform === 'douyin' || platform === 'xiaohongshu') && <WorkComments key={platform} platform={platform} active={active} />}
    </div>
  </div>;
}
