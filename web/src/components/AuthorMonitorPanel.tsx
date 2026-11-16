import { useEffect, useRef, useState } from 'react';
import type { ResearchAccount } from '@core/social-research/workspace.js';
import type { AuthorTopic, AuthorWorksResponse } from '@core/social-research/author-works.js';
import { socialResearchApi } from '../lib/social-research-api.js';

const dateTime = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'short', timeStyle: 'short', timeZone: 'Asia/Shanghai' });
const number = new Intl.NumberFormat('zh-CN');
const metric = (value: number | null) => value === null ? '—' : number.format(value);

export function AuthorMonitorPanel({ account }: { account: ResearchAccount }) {
  const [view, setView] = useState<AuthorWorksResponse | null>(null);
  const [topics, setTopics] = useState<AuthorTopic[] | null>(null);
  const [busy, setBusy] = useState<'works' | 'topics' | null>('works');
  const [error, setError] = useState('');
  const request = useRef<AbortController | null>(null);
  useEffect(() => {
    void loadWorks(false);
    return () => request.current?.abort();
  }, [account.projectId, account.id]);

  function start(kind: 'works' | 'topics') {
    request.current?.abort();
    request.current = new AbortController();
    setError('');
    setBusy(kind);
    return request.current.signal;
  }
  async function loadWorks(refresh: boolean) {
    const signal = start('works');
    try {
      const data = await socialResearchApi.authorWorks(account.projectId, account.id, refresh, signal);
      if (signal.aborted) return;
      if (data.accountId !== account.id) throw new Error('返回作品与所选账号不一致。');
      setView(data);
      setTopics(null);
    } catch (cause) {
      if (!signal.aborted) setError(cause instanceof Error ? cause.message : '作品读取失败。');
    } finally { if (!signal.aborted) setBusy(null); }
  }
  async function analyze() {
    if (!view) return;
    const signal = start('topics');
    try {
      const result = await socialResearchApi.authorTopics(account.projectId, account.id, view.sampleId, signal);
      if (!signal.aborted) setTopics(result);
    } catch (cause) {
      if (!signal.aborted) setError(cause instanceof Error ? cause.message : '选题分析失败。');
    } finally { if (!signal.aborted) setBusy(null); }
  }
  const recent = view?.items.filter(work => work.publishedOn >= view.days[7]!) ?? [];
  const previous = view?.items.length ? view.items.length - recent.length : 0;
  const daily = view?.days.map(date => ({ date, count: view.items.filter(item => item.publishedOn === date).length })) ?? [];
  const maxDaily = Math.max(1, ...daily.map(day => day.count));
  return <>
    <div className="research-monitor__heading">
      <div><h3>{account.name}</h3><a href={account.url} target="_blank" rel="noreferrer">查看主页</a></div>
      <button className="ghost-button" type="button" disabled={!!busy} onClick={() => void loadWorks(true)}>刷新作品</button>
    </div>
    {busy === 'works' && <p role="status" className="research-muted">正在从易撰读取近期作品…</p>}
    {error && <p role="alert" className="research-error">{error}</p>}
    {view && <>
      <p className="research-muted">易撰收录 · {dateTime.format(new Date(view.fetchedAt))} 取得{view.partial ? ' · 仅取得部分作品' : ''}</p>
      <section className="research-analysis research-monitor__analysis" aria-label="作品分析">
        <div className="research-monitor__heading">
          <h3>近 7 天与前 7 天</h3>
          <button className="ghost-button" type="button" disabled={!!busy || !view.items.length} onClick={() => void analyze()}>
            {busy === 'topics' ? '正在分析选题…' : '分析选题'}
          </button>
        </div>
        <div className="research-monitor__weeks">
          {[{ title: '前 7 天', count: previous, days: daily.slice(0, 7) }, { title: '近 7 天', count: recent.length, days: daily.slice(7) }].map(week =>
            <div key={week.title} className="research-monitor__week">
              <div><strong>{week.count} 篇</strong><small>{week.title} · {week.days[0]?.date.slice(5)} 至 {week.days[6]?.date.slice(5)}</small></div>
              <ol aria-label={week.title + '每日作品数'}>
                {week.days.map(day => <li key={day.date} aria-label={`${day.date} 收录 ${day.count} 篇`}>
                  <span>{day.count}</span><i style={{ height: Math.max(2, day.count / maxDaily * 36) }} /><small>{day.date.slice(8)}</small>
                </li>)}
              </ol>
            </div>)}
        </div>
        {topics && <div className="research-table-scroll"><table aria-label="选题表现对比">
          <thead><tr><th>AI 识别的选题</th><th>前 7 天</th><th>近 7 天</th><th>可参考的作品</th></tr></thead>
          <tbody>{topics.map(topic => <tr key={topic.name}>
            <th scope="row">{topic.name}</th>
            <td>{topic.previous} 篇 · {metric(topic.previousMedian)}
              {topic.previousMeasured < topic.previous && <small>（{topic.previousMeasured} 篇有完整指标）</small>}</td>
            <td>{topic.recent} 篇 · {metric(topic.recentMedian)}
              {topic.recentMeasured < topic.recent && <small>（{topic.recentMeasured} 篇有完整指标）</small>}</td>
            <td>{topic.name !== '未明确选题' && topic.representative ? <a href={topic.representative.url} target="_blank" rel="noreferrer">{topic.representative.title}</a> : '—'}</td>
          </tr>)}</tbody>
        </table></div>}
        {topics && <p className="research-muted">每格显示收录篇数和单篇累计互动中位数（点赞＋收藏＋评论）。作品发布时间不同，互动累积时长也不同。缺少任一指标的作品不参与中位数。</p>}
      </section>
      <section className="research-analysis" aria-label="近 7 天作品">
        <h3>近 7 天作品</h3>
        {!recent.length ? <p className="research-muted">易撰本次未返回近 7 天内可核对的作品。</p> :
          <div className="research-table-scroll"><table aria-label="近 7 天作品列表">
            <thead><tr><th>作品</th><th>发布日</th><th>点赞</th><th>收藏</th><th>评论</th></tr></thead>
            <tbody>{recent.map(item => <tr key={item.id}>
              <td><a href={item.url} target="_blank" rel="noreferrer">{item.title}</a></td>
              <td>{item.publishedOn.slice(5)}</td><td>{metric(item.likes)}</td><td>{metric(item.saves)}</td><td>{metric(item.comments)}</td>
            </tr>)}</tbody>
          </table></div>}
      </section>
    </>}
  </>;
}
