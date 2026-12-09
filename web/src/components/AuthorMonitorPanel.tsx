import { useEffect, useRef, useState } from 'react';
import type { ResearchAccount } from '@core/social-research/workspace.js';
import type { AuthorTopic, AuthorWork, AuthorWorksResponse } from '@core/social-research/author-works.js';
import { socialResearchApi } from '../lib/social-research-api.js';

const dateTime = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'short', timeStyle: 'short', timeZone: 'Asia/Shanghai' });
const number = new Intl.NumberFormat('zh-CN');
const metric = (value: number | null) => value === null ? '—' : number.format(value);
const knownNumber = (value: number | null): value is number => value !== null;
// 易撰在有公开互动的作品上也可能返回 0 浏览量。
const availableViews = (work: AuthorWork) => work.views !== null && work.views > 0 ? work.views : null;

function workInteractions(work: AuthorWork) {
  const metrics = [work.likes, work.saves, work.comments];
  return metrics.every(knownNumber) ? metrics.reduce((total, value) => total + value, 0) : null;
}

export function AuthorMonitorPanel({ account }: { account: ResearchAccount }) {
  const [view, setView] = useState<AuthorWorksResponse | null>(null);
  const [topics, setTopics] = useState<AuthorTopic[] | null>(null);
  const [busy, setBusy] = useState<'cache' | 'refresh' | 'topics' | null>('cache');
  const [error, setError] = useState('');
  const request = useRef<AbortController | null>(null);
  useEffect(() => {
    void loadWorks(false);
    return () => request.current?.abort();
  }, [account.projectId, account.id]);

  function start(kind: 'cache' | 'refresh' | 'topics') {
    request.current?.abort();
    request.current = new AbortController();
    setError('');
    setBusy(kind);
    return request.current.signal;
  }
  async function loadWorks(refresh: boolean) {
    const signal = start(refresh ? 'refresh' : 'cache');
    try {
      const data = await socialResearchApi.authorWorks(account.projectId, account.id, refresh, signal);
      if (signal.aborted) return;
      if (data && data.accountId !== account.id) throw new Error('返回作品与所选账号不一致。');
      setView(data);
      setTopics(null);
    } catch (cause) {
      if (!signal.aborted) {
        const raw = cause instanceof Error ? cause.message : '作品读取失败。';
        const problem = raw.includes('请求的功能不可用')
          ? '桌面版动态监控数据接口尚未接入，可先点上方「查看主页」或切到「作品采集」粘贴链接分析。'
          : raw;
        setError(refresh && view ? `${problem} 已保留上次保存的数据。` : problem);
      }
    } finally { if (!signal.aborted) setBusy(null); }
  }
  async function analyze() {
    if (!view) return;
    const signal = start('topics');
    try {
      const result = await socialResearchApi.authorTopics(account.projectId, account.id, view.sampleId, signal);
      if (!signal.aborted) setTopics(result);
    } catch (cause) {
      if (!signal.aborted) {
        const raw = cause instanceof Error ? cause.message : '选题分析失败。';
        setError(raw.includes('请求的功能不可用')
          ? '桌面版选题分析请直接在下方对话框提问，由 AI 结合上方作品整理选题。'
          : raw);
      }
    } finally { if (!signal.aborted) setBusy(null); }
  }
  const recent = view?.items.filter(work => work.publishedOn >= view.days[7]!) ?? [];
  const previous = view?.items.length ? view.items.length - recent.length : 0;
  const daily = view?.days.map(date => ({ date, count: view.items.filter(item => item.publishedOn === date).length })) ?? [];
  const maxDaily = Math.max(1, ...daily.map(day => day.count));
  const viewCounts = recent.map(availableViews).filter(knownNumber);
  const engagement = recent.map(workInteractions).filter(knownNumber).sort((a, b) => a - b);
  const median = engagement.length ? (engagement[Math.floor(engagement.length / 2)]! + engagement[Math.floor((engagement.length - 1) / 2)]!) / 2 : null;
  const viewsLabel = account.platform === 'xhs' ? '浏览量' : '播放量';
  const rankLabel = viewCounts.length ? viewsLabel : '累计互动';
  const sourceLabel = view?.source === 'monitor' ? '易撰账号监控' : '易撰作品库';
  const ranked = recent.map(work => ({ work, score: viewCounts.length ? availableViews(work) : workInteractions(work) }))
    .filter((item): item is { work: AuthorWork; score: number } => item.score !== null)
    .sort((a, b) => b.score - a.score).slice(0, 3);
  return <>
    <div className="research-monitor__heading">
      <div><h3>{account.name}</h3><a href={account.url} target="_blank" rel="noreferrer">查看主页</a></div>
      <button className="ghost-button" type="button" disabled={!!busy} onClick={() => void loadWorks(true)}>刷新作品</button>
    </div>
    {busy === 'cache' && <p role="status" className="research-muted">正在读取本地记录…</p>}
    {busy === 'refresh' && <p role="status" className="research-muted">正在从易撰刷新作品…</p>}
    {error && <p role="alert" className="research-error">{error}</p>}
    {!view && !busy && !error && <p className="research-muted">暂无本地记录。点击「刷新作品」从易撰获取。</p>}
    {view?.monitorNote && <p className="research-muted">{view.monitorNote}</p>}
    {view && !view.items.length && <p className="research-muted">{sourceLabel}在 {dateTime.format(new Date(view.fetchedAt))} 的查询中未返回可核对的作品。</p>}
    {view && !!view.items.length && <>
      <section className="research-monitor__overview" aria-label="近 7 天概况">
        <div className="research-monitor__heading">
          <h3>近 7 天概况</h3>
          <p className="research-muted">{sourceLabel} · 上次查询 {dateTime.format(new Date(view.fetchedAt))}{view.partial ? ' · 部分作品' : ''}</p>
        </div>
        <div className="feedback-dashboard__cards">
          <div className="feedback-dashboard__stat"><span>作品累计{viewsLabel}</span><strong>{viewCounts.length ? metric(viewCounts.reduce((total, value) => total + value, 0)) : '暂无'}</strong>
            <small>{viewCounts.length ? `${viewCounts.length}／${recent.length} 篇可统计` : '暂无可核对的数据'}</small></div>
          <div className="feedback-dashboard__stat"><span>单篇互动中位数</span><strong>{metric(median)}</strong>
            <small>{engagement.length}／{recent.length} 篇有完整互动</small></div>
          <div className="feedback-dashboard__stat"><span>近 7 天收录</span><strong>{recent.length} 篇</strong><small>前 7 天 {previous} 篇</small></div>
          <div className="feedback-dashboard__stat"><span>最近收录的发布日</span><strong>{view.items[0]?.publishedOn.slice(5) ?? '—'}</strong><small>北京时间</small></div>
        </div>
      </section>
      <div className="research-monitor__charts">
        <section className="feedback-dashboard__chart" aria-label="发布数量趋势">
          <div className="research-monitor__heading"><h3>发布趋势</h3><span className="research-muted">近 7 天与前 7 天</span></div>
          <div className="research-monitor__weeks">
            {[{ title: '前 7 天', days: daily.slice(0, 7) }, { title: '近 7 天', days: daily.slice(7) }].map(week =>
              <div key={week.title} className="research-monitor__week">
                <small>{week.title} · {week.days[0]?.date.slice(5)} 至 {week.days[6]?.date.slice(5)}</small>
                <ol aria-label={week.title + '每日作品数'}>
                  {week.days.map(day => <li key={day.date} aria-label={`${day.date} 收录 ${day.count} 篇`} title={`${day.date} · ${day.count} 篇`}>
                    <span>{day.count}</span><i style={{ height: Math.max(2, day.count / maxDaily * 30) }} /><small>{day.date.slice(8)}</small>
                  </li>)}
                </ol>
              </div>)}
          </div>
        </section>
        <section className="feedback-dashboard__chart" aria-label="近期高表现作品">
          <div className="research-monitor__heading"><h3>近期高表现作品</h3><span className="research-muted">{rankLabel} · 前 3 篇</span></div>
          {ranked.length ? <ol className="feedback-dashboard__bars research-monitor__ranked">
            {ranked.map(({ work, score }) => <li key={work.id}>
              <a href={work.url} target="_blank" rel="noreferrer">{work.title}</a><strong>{metric(score)}</strong>
              <span className="feedback-dashboard__track" aria-hidden="true"><span style={{ width: `${score / Math.max(1, ranked[0]!.score) * 100}%` }} /></span>
            </li>)}
          </ol> : <p className="research-muted">近 7 天暂无可用于排序的作品数据。</p>}
        </section>
      </div>
      <section className="research-analysis research-monitor__analysis" aria-label="可参考的选题">
        <div className="research-monitor__heading">
          <h3>可参考的选题</h3>
          <button className="ghost-button" type="button" disabled={!!busy || !view.items.length} onClick={() => void analyze()}>
            {busy === 'topics' ? '正在分析选题…' : '分析选题'}
          </button>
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
        {topics && <p className="research-muted">按发布周对比篇数和单篇累计互动中位数。互动为点赞、收藏与评论之和，各作品的累计时长随发布时间而异。</p>}
      </section>
      <section className="research-analysis" aria-label="近 7 天作品">
        <h3>近 7 天作品</h3>
        {!recent.length ? <p className="research-muted">易撰本次未返回近 7 天内可核对的作品。</p> :
          <div className="research-table-scroll"><table aria-label="近 7 天作品列表">
            <thead><tr><th>作品</th><th>发布日</th><th>{viewsLabel}</th><th>点赞</th><th>收藏</th><th>评论</th></tr></thead>
            <tbody>{recent.map(item => <tr key={item.id}>
              <td><a href={item.url} target="_blank" rel="noreferrer">{item.title}</a></td>
              <td>{item.publishedOn.slice(5)}</td><td>{metric(availableViews(item))}</td><td>{metric(item.likes)}</td><td>{metric(item.saves)}</td><td>{metric(item.comments)}</td>
            </tr>)}</tbody>
          </table></div>}
      </section>
    </>}
  </>;
}
