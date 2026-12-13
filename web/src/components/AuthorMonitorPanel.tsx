import { useEffect, useRef, useState } from 'react';
import type { ResearchAccount } from '@core/social-research/workspace.js';
import type { AuthorWork, AuthorWorksResponse } from '@core/social-research/author-works.js';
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

export function AuthorMonitorPanel({ account, refreshToken = 0 }: { account: ResearchAccount; refreshToken?: number }) {
  const [view, setView] = useState<AuthorWorksResponse | null>(null);
  const [busy, setBusy] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState('');
  const request = useRef<AbortController | null>(null);

  function loadWorks(refresh: boolean) {
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    setError('');
    if (refresh) setRefreshing(true);
    else setBusy(true);
    void socialResearchApi.authorWorks(account.projectId, account.id, refresh, controller.signal)
      .then(data => {
        if (controller.signal.aborted) return;
        if (data && data.accountId !== account.id) throw new Error('返回作品与所选账号不一致。');
        setView(data);
      })
      .catch(cause => {
        if (controller.signal.aborted) return;
        const raw = cause instanceof Error ? cause.message : '作品读取失败。';
        if (raw.includes('请求的功能不可用')) {
          setView(null);
          return;
        }
        setError(raw);
      })
      .finally(() => {
        if (!controller.signal.aborted) {
          setBusy(false);
          setRefreshing(false);
        }
      });
    return controller;
  }

  useEffect(() => {
    const controller = loadWorks(false);
    return () => controller.abort();
  }, [account.projectId, account.id, refreshToken]);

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
      <button type="button" className="ghost-button" disabled={busy || refreshing} onClick={() => { loadWorks(true); }}>
        {refreshing ? '正在更新…' : '更新数据'}
      </button>
    </div>
    {busy && !view && <p role="status" className="research-muted">正在读取本地记录…</p>}
    {error && <p role="alert" className="research-error">{error}</p>}
    {!view && !busy && !error && <div className="research-monitor__empty">
      <p className="research-monitor__empty-title">暂无本地记录</p>
      <span>请在下方对话框让 AI 拉取该账号作品并自动聚合，或点击右上角「更新数据」</span>
    </div>}
    {view?.monitorNote && <p className="research-muted">{view.monitorNote}</p>}
    {view && !view.items.length && <p className="research-muted">{sourceLabel}在 {dateTime.format(new Date(view.fetchedAt))} 的查询中未返回可核对的作品；可在下方对话框指定抓取或粘贴作品链接分析。</p>}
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
      <section className="research-analysis" aria-label="近 7 天作品">
        <h3>近 7 天作品</h3>
        {!recent.length ? <p className="research-muted">暂未收录近 7 天内可核对的作品。</p> :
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
