import { useEffect, useMemo, useState } from 'react';
import {
  socialResearchApi,
  type TopicRadarSnapshot,
  type TopicRadarWork,
} from '../lib/social-research-api.js';
import { workbenchApi } from '../lib/workbench-api.js';
import { WorkbenchModal } from './WorkbenchModal.js';

type TopicSortKey = 'median' | 'count';
type WorksSortKey = 'interaction' | 'date';

const integer = (value: number) => Number(value || 0).toLocaleString('zh-CN');
const compact = (value: number) =>
  value >= 10000 ? `${(value / 10000).toFixed(1)}万` : integer(value);

function formatPublishedDate(raw?: string): string {
  const value = String(raw ?? '').trim();
  if (!value) return '';
  if (/^\d{10}$/.test(value)) {
    const date = new Date(Number(value) * 1000);
    return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
  }
  if (/^\d{13}$/.test(value)) {
    const date = new Date(Number(value));
    return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
  }
  return value.slice(0, 10);
}

function openExternalUrl(url: string) {
  void workbenchApi.openExternal(url).catch(() => {
    window.open(url, '_blank', 'noopener,noreferrer');
  });
}

function WorkRow({
  work,
  platformLabel,
  showTopic = false,
}: {
  work: TopicRadarWork;
  platformLabel: (id: string) => string;
  showTopic?: boolean;
}) {
  const [copied, setCopied] = useState(false);
  const metrics = work.metrics ?? {};
  const likes = metrics.likes ?? 0;
  const favorites = metrics.favorites ?? 0;
  const comments = metrics.comments ?? 0;
  const hasBreakdown = likes + favorites + comments > 0;
  const dateText = formatPublishedDate(work.publishedAt);

  function handleCopy(event: React.MouseEvent) {
    event.stopPropagation();
    if (!work.url) return;
    void navigator.clipboard?.writeText(work.url).then(() => {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1600);
    }).catch(() => {});
  }

  return (
    <div
      className={`topic-radar__work${work.url ? ' is-clickable' : ''}`}
      onClick={() => {
        if (work.url) openExternalUrl(work.url);
      }}
    >
      <span className="topic-radar__plat-tag">{platformLabel(work.platform)}</span>
      <div className="topic-radar__work-main">
        {work.url ? (
          <a
            className="topic-radar__work-title"
            href={work.url}
            target="_blank"
            rel="noreferrer"
            title={work.title}
            onClick={event => {
              event.preventDefault();
              event.stopPropagation();
              openExternalUrl(work.url!);
            }}
          >
            {work.title}
          </a>
        ) : (
          <span className="topic-radar__work-title" title={work.title}>
            {work.title}
          </span>
        )}
        <div className="topic-radar__work-sub">
          <span className="topic-radar__work-author">{work.author || '未知作者'}</span>
          {showTopic && work.topic && <span className="topic-radar__topic-pill">{work.topic}</span>}
          {dateText && <span>{dateText}</span>}
          <span>
            {hasBreakdown
              ? `赞 ${compact(likes)} · 藏 ${compact(favorites)} · 评 ${compact(comments)}`
              : `阅读 / 综合热度 ${compact(work.interaction)}`}
          </span>
        </div>
      </div>
      <div className="topic-radar__work-right">
        {work.url && (
          <div className="topic-radar__work-ops">
            <button
              type="button"
              className="topic-radar__mini-btn"
              onClick={event => {
                event.stopPropagation();
                openExternalUrl(work.url!);
              }}
            >
              浏览器打开
            </button>
            <button
              type="button"
              className="topic-radar__mini-btn"
              onClick={handleCopy}
            >
              {copied ? '已复制' : '复制链接'}
            </button>
          </div>
        )}
        <div className="topic-radar__work-score">
          <strong>{compact(work.interaction)}</strong>
          <span>总互动</span>
        </div>
      </div>
    </div>
  );
}

function TopicRadarWorksModal({
  trackId,
  trackLabel,
  initialTopic,
  initialPlatform,
  platforms,
  platformLabel,
  onClose,
}: {
  trackId: string;
  trackLabel: string;
  initialTopic: string | null;
  initialPlatform: string;
  platforms: string[];
  platformLabel: (id: string) => string;
  onClose: () => void;
}) {
  const [topic, setTopic] = useState<string | null>(initialTopic);
  const [platform, setPlatform] = useState(initialPlatform);
  const [sortBy, setSortBy] = useState<WorksSortKey>('interaction');
  const [keyword, setKeyword] = useState('');
  const [items, setItems] = useState<TopicRadarWork[]>([]);
  const [total, setTotal] = useState(0);
  const [hasMore, setHasMore] = useState(false);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setError('');
    void socialResearchApi
      .radarWorks(
        {
          track: trackId,
          topic: topic ?? undefined,
          platform,
          q: keyword,
          sort: sortBy,
          limit: 60,
          offset: 0,
        },
        controller.signal,
      )
      .then(page => {
        if (controller.signal.aborted) return;
        setItems(page.items);
        setTotal(page.total);
        setHasMore(page.hasMore);
        setLoading(false);
      })
      .catch(cause => {
        if (controller.signal.aborted) return;
        setError(cause instanceof Error ? cause.message : '读取作品明细失败');
        setLoading(false);
      });
    return () => controller.abort();
  }, [trackId, topic, platform, sortBy, keyword]);

  async function loadMore() {
    if (loadingMore || !hasMore) return;
    setLoadingMore(true);
    try {
      const page = await socialResearchApi.radarWorks({
        track: trackId,
        topic: topic ?? undefined,
        platform,
        q: keyword,
        sort: sortBy,
        limit: 60,
        offset: items.length,
      });
      setItems(current => {
        const seen = new Set(current.map(item => item.work_uid));
        return [...current, ...page.items.filter(item => !seen.has(item.work_uid))];
      });
      setTotal(page.total);
      setHasMore(page.hasMore);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '加载更多作品失败');
    } finally {
      setLoadingMore(false);
    }
  }

  const title = topic ? `${trackLabel} · ${topic}（${integer(total)} 篇）` : `${trackLabel} · 全部作品（${integer(total)} 篇）`;

  return (
    <WorkbenchModal label={title} onClose={onClose}>
      <div className="topic-radar-modal">
        <div className="topic-radar-modal__bar">
          <input
            type="search"
            className="topic-radar-modal__search"
            data-modal-initial-focus
            value={keyword}
            onChange={event => setKeyword(event.target.value)}
            placeholder="搜索标题、作者或关键词…"
            aria-label="搜索作品"
          />
          <div className="topic-radar__chips" role="group" aria-label="弹窗平台筛选">
            {['all', ...platforms].map(item => (
              <button
                key={item}
                type="button"
                className={`topic-radar__chip${platform === item ? ' is-active' : ''}`}
                aria-pressed={platform === item}
                onClick={() => setPlatform(item)}
              >
                {item === 'all' ? '全部平台' : platformLabel(item)}
              </button>
            ))}
          </div>
          <div className="topic-radar__seg" role="group" aria-label="弹窗排序">
            <button
              type="button"
              className={sortBy === 'interaction' ? 'is-active' : ''}
              aria-pressed={sortBy === 'interaction'}
              onClick={() => setSortBy('interaction')}
            >
              按总互动
            </button>
            <button
              type="button"
              className={sortBy === 'date' ? 'is-active' : ''}
              aria-pressed={sortBy === 'date'}
              onClick={() => setSortBy('date')}
            >
              按最新时间
            </button>
          </div>
          {topic && (
            <button
              type="button"
              className="topic-radar__btn topic-radar__btn--sm"
              onClick={() => setTopic(null)}
            >
              看本赛道全部
            </button>
          )}
        </div>

        {error && <p className="topic-radar__error" role="alert">{error}</p>}

        <div className="topic-radar-modal__list">
          {loading ? (
            <div className="topic-radar__panel-meta">正在读取全量作品…</div>
          ) : items.length ? (
            <div className="topic-radar__works">
              {items.map(work => (
                <WorkRow
                  key={work.work_uid}
                  work={work}
                  platformLabel={platformLabel}
                  showTopic={!topic}
                />
              ))}
            </div>
          ) : (
            <div className="topic-radar__panel-meta">当前筛选条件下没有匹配的作品。</div>
          )}
        </div>

        <div className="topic-radar-modal__foot">
          <span className="topic-radar__panel-meta">
            已显示 {integer(items.length)} / {integer(total)} 篇 · 点击标题或「浏览器打开」直达原文
          </span>
          {hasMore && (
            <button
              type="button"
              className="topic-radar__btn"
              disabled={loadingMore}
              onClick={() => void loadMore()}
            >
              {loadingMore ? '加载中…' : `加载更多（剩余 ${integer(total - items.length)} 篇）`}
            </button>
          )}
        </div>
      </div>
    </WorkbenchModal>
  );
}

export function TopicRadarDashboardPanel({ refreshToken = 0 }: { refreshToken?: number }) {
  const [snapshot, setSnapshot] = useState<TopicRadarSnapshot | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState('');
  const [trackId, setTrackId] = useState('teacher');
  const [platform, setPlatform] = useState('all');
  const [sortBy, setSortBy] = useState<TopicSortKey>('median');
  const [selectedTopic, setSelectedTopic] = useState<string | null>(null);
  const [errorsExpanded, setErrorsExpanded] = useState(false);
  const [modalScope, setModalScope] = useState<{ topic: string | null } | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    setLoading(current => (snapshot ? current : true));
    setError('');
    void socialResearchApi
      .radarDashboard(controller.signal)
      .then(value => {
        if (!controller.signal.aborted) {
          setSnapshot(value);
          setRefreshing(Boolean(value.refreshing));
          setLoading(false);
        }
      })
      .catch(cause => {
        if (!controller.signal.aborted) {
          setError(cause instanceof Error ? cause.message : '读取选题监控数据失败，请重试。');
          setLoading(false);
        }
      });
    return () => controller.abort();
  }, [refreshToken]);

  const dashboard = snapshot?.dashboard ?? null;
  const trackEntries = useMemo(() => Object.entries(dashboard?.tracks ?? {}), [dashboard]);

  useEffect(() => {
    if (!trackEntries.length) return;
    if (!trackEntries.some(([id]) => id === trackId)) {
      setTrackId(trackEntries[0]![0]);
    }
  }, [trackEntries, trackId]);

  const activeTrack = dashboard?.tracks?.[trackId] ?? trackEntries[0]?.[1] ?? null;
  const platformLabels = dashboard?.platformLabels ?? {};
  const platformLabel = (id: string) => platformLabels[id] ?? id;

  const trackPlatforms = useMemo(() => activeTrack?.platforms ?? [], [activeTrack]);
  useEffect(() => {
    if (platform !== 'all' && !trackPlatforms.includes(platform)) {
      setPlatform('all');
    }
  }, [trackPlatforms, platform]);

  const sortedTopics = useMemo(() => {
    const base = (activeTrack?.topics ?? []).filter(
      item => platform === 'all' || (item.platforms ?? []).includes(platform),
    );
    return [...base]
      .sort((a, b) =>
        sortBy === 'median'
          ? b.medianInteraction - a.medianInteraction || b.count - a.count
          : b.count - a.count || b.medianInteraction - a.medianInteraction,
      )
      .slice(0, 10);
  }, [activeTrack, platform, sortBy]);

  useEffect(() => {
    if (!sortedTopics.length) {
      setSelectedTopic(null);
      return;
    }
    if (!selectedTopic || !sortedTopics.some(item => item.topic === selectedTopic)) {
      setSelectedTopic(sortedTopics[0]!.topic);
    }
  }, [sortedTopics, selectedTopic]);

  async function handleRefresh() {
    if (refreshing) return;
    setRefreshing(true);
    setError('');
    try {
      const next = await socialResearchApi.refreshRadarDashboard();
      setSnapshot(next);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '选题采集刷新失败，请稍后重试。');
    } finally {
      setRefreshing(false);
    }
  }

  if (loading) {
    return (
      <div className="topic-radar">
        <div className="topic-radar__empty">正在读取选题监控数据…</div>
      </div>
    );
  }

  if (!dashboard || !activeTrack) {
    return (
      <div className="topic-radar">
        {error && <p className="topic-radar__error" role="alert">{error}</p>}
        <div className="topic-radar__empty">
          <strong>暂无选题监控聚合数据</strong>
          <span>
            未检测到本地看板文件（{snapshot?.dataDir ?? '选题监控/aggregated-dashboard.json'}）。
            {snapshot?.scriptAvailable ? '可点击下方按钮立即拉取一轮双赛道数据。' : '请先确认易撰同步脚本已就位。'}
          </span>
          <div>
            <button
              type="button"
              className="topic-radar__btn topic-radar__btn--primary"
              disabled={refreshing || snapshot?.scriptAvailable === false}
              onClick={() => void handleRefresh()}
            >
              {refreshing ? '正在采集…' : '立即采集'}
            </button>
          </div>
        </div>
      </div>
    );
  }

  const runState = snapshot?.runState ?? dashboard.runStatus ?? {};
  const runErrors = runState.errors ?? [];
  const zeroPlatforms = runState.zero_platforms ?? [];
  const hasIssue = runState.status !== 'ok' || runErrors.length > 0 || zeroPlatforms.length > 0;
  const scheduleText = snapshot?.schedule?.label ?? '未配置定时采集';
  const updatedText = dashboard.updatedAt || formatPublishedDate(runState.last_run_at) || '未知时间';

  const kpi = activeTrack.kpi;
  const platformSummary = Object.entries(kpi.byPlatform ?? {})
    .map(([id, count]) => `${platformLabel(id)} ${integer(count)}`)
    .join(' · ');

  const maxTopicMetric = Math.max(
    1,
    ...sortedTopics.map(item => (sortBy === 'median' ? item.medianInteraction : item.count)),
  );
  const currentTopicGroup = sortedTopics.find(item => item.topic === selectedTopic) ?? null;
  const drilldownWorks = (currentTopicGroup?.representatives ?? [])
    .filter(work => platform === 'all' || work.platform === platform)
    .slice(0, 4);

  const cadence = activeTrack.cadence ?? [];
  const cadenceMax = Math.max(1, ...cadence.map(item => item.count));
  const cadenceTotal = cadence.reduce((sum, item) => sum + item.count, 0);

  const top5 = (activeTrack.top5 ?? []).filter(
    work => platform === 'all' || work.platform === platform,
  );
  const hotItems = snapshot?.hotTopics?.items ?? [];

  return (
    <div className="topic-radar">
      {error && <p className="topic-radar__error" role="alert">{error}</p>}

      <div className="topic-radar__toolbar">
        <div className="topic-radar__controls">
          <div className="topic-radar__seg" role="tablist" aria-label="赛道切换">
            {trackEntries.map(([id, track]) => (
              <button
                key={id}
                type="button"
                role="tab"
                aria-selected={id === trackId}
                className={id === trackId ? 'is-active' : ''}
                onClick={() => {
                  setTrackId(id);
                  setPlatform('all');
                  setSelectedTopic(null);
                }}
              >
                {track.label}
              </button>
            ))}
          </div>

          <span className="topic-radar__divider" aria-hidden="true" />

          <div className="topic-radar__chips" role="group" aria-label="平台筛选">
            {['all', ...trackPlatforms].map(item => (
              <button
                key={item}
                type="button"
                className={`topic-radar__chip${platform === item ? ' is-active' : ''}`}
                aria-pressed={platform === item}
                onClick={() => setPlatform(item)}
              >
                {item === 'all' ? '全部平台' : platformLabel(item)}
              </button>
            ))}
          </div>
        </div>

        <div className="topic-radar__actions">
          <button
            type="button"
            className={`topic-radar__status${hasIssue ? ' is-clickable' : ''}`}
            aria-expanded={hasIssue ? errorsExpanded : undefined}
            onClick={() => {
              if (hasIssue) setErrorsExpanded(open => !open);
            }}
          >
            <i
              className={`topic-radar__dot ${
                refreshing
                  ? 'topic-radar__dot--busy'
                  : hasIssue
                    ? 'topic-radar__dot--warn'
                    : 'topic-radar__dot--ok'
              }`}
            />
            <span>
              {refreshing
                ? '正在更新双赛道数据…'
                : hasIssue
                  ? `上次更新 ${updatedText} · 含 ${runErrors.length + zeroPlatforms.length} 项异常 · ${scheduleText}`
                  : `上次更新 ${updatedText} · 健康 · ${scheduleText}`}
            </span>
          </button>

          <button
            type="button"
            className="topic-radar__btn"
            onClick={() => setModalScope({ topic: null })}
          >
            查看全部作品
          </button>

          <button
            type="button"
            className="topic-radar__btn topic-radar__btn--primary"
            disabled={refreshing || snapshot?.scriptAvailable === false}
            onClick={() => void handleRefresh()}
          >
            {refreshing ? '采集中…' : '立即刷新'}
          </button>
        </div>
      </div>

      {hasIssue && errorsExpanded && (
        <div className="topic-radar__alert" role="status">
          <strong>最近一轮抓数存在异常（已保留其余平台正常落盘结果）：</strong>
          <ul>
            {zeroPlatforms.map(item => (
              <li key={`zero:${item}`}>空返回平台：{item}</li>
            ))}
            {runErrors.map((item, idx) => (
              <li key={`err:${idx}`}>{item}</li>
            ))}
          </ul>
        </div>
      )}

      <section className="topic-radar__kpis" aria-label="选题概览指标">
        <div className="topic-radar__kpi">
          <span className="topic-radar__kpi-label">累计入库作品</span>
          <strong className="topic-radar__kpi-value">{integer(kpi.totalWorks)}</strong>
          <span className="topic-radar__kpi-sub">{platformSummary || '暂无平台分布'}</span>
        </div>
        <div className="topic-radar__kpi">
          <span className="topic-radar__kpi-label">覆盖作者数</span>
          <strong className="topic-radar__kpi-value">{integer(kpi.monitoredAuthors)}</strong>
          <span className="topic-radar__kpi-sub">已去噪有效样本</span>
        </div>
        <div className="topic-radar__kpi">
          <span className="topic-radar__kpi-label">近 7 天新增</span>
          <strong className="topic-radar__kpi-value">{integer(kpi.recent7dWorks)}</strong>
          <span className="topic-radar__kpi-sub">本轮调用 {integer(runState.api_calls ?? 0)} 次</span>
        </div>
        <div className="topic-radar__kpi">
          <span className="topic-radar__kpi-label">互动中位数</span>
          <strong className="topic-radar__kpi-value">{integer(kpi.medianInteraction)}</strong>
          <span className="topic-radar__kpi-sub">
            本轮过滤噪音 {integer(runState.filtered_noise_count ?? 0)} 篇
          </span>
        </div>
      </section>

      <section className="topic-radar__panel">
        <div className="topic-radar__panel-head">
          <h3>热门选题分组</h3>
          <div className="topic-radar__panel-right">
            <span className="topic-radar__panel-meta">点击任意分组查看代表作或展开全量</span>
            <div className="topic-radar__seg" role="group" aria-label="选题排序">
              <button
                type="button"
                className={sortBy === 'median' ? 'is-active' : ''}
                aria-pressed={sortBy === 'median'}
                onClick={() => setSortBy('median')}
              >
                按互动中位
              </button>
              <button
                type="button"
                className={sortBy === 'count' ? 'is-active' : ''}
                aria-pressed={sortBy === 'count'}
                onClick={() => setSortBy('count')}
              >
                按作品数
              </button>
            </div>
          </div>
        </div>

        {sortedTopics.length ? (
          <ul className="topic-radar__bars">
            {sortedTopics.map(item => {
              const metric = sortBy === 'median' ? item.medianInteraction : item.count;
              const width = Math.max(4, Math.round((metric / maxTopicMetric) * 100));
              const active = item.topic === selectedTopic;
              return (
                <li key={item.topic} className="topic-radar__bar-item">
                  <button
                    type="button"
                    className="topic-radar__bar-btn"
                    aria-pressed={active}
                    onClick={() => setSelectedTopic(item.topic)}
                  >
                    <span className="topic-radar__bar-title">
                      <span>{item.topic}</span>
                      <span className="topic-radar__bar-plats">
                        {(item.platforms ?? []).map(platformLabel).join('/')}
                      </span>
                    </span>
                    <span className="topic-radar__bar-meta">
                      {integer(item.count)} 篇 · 中位 <strong>{compact(item.medianInteraction)}</strong>
                    </span>
                    <span className="topic-radar__bar-track" aria-hidden="true">
                      <i style={{ width: `${width}%` }} />
                    </span>
                  </button>
                </li>
              );
            })}
          </ul>
        ) : (
          <div className="topic-radar__panel-meta">当前平台筛选下暂无选题分组。</div>
        )}

        {currentTopicGroup && drilldownWorks.length > 0 && (
          <div className="topic-radar__drilldown">
            <div className="topic-radar__drilldown-head">
              <span>
                当前选题 <strong>{currentTopicGroup.topic}</strong> 代表作（共 {integer(currentTopicGroup.count)} 篇，互动中位 {integer(currentTopicGroup.medianInteraction)}）
              </span>
              <button
                type="button"
                className="topic-radar__btn topic-radar__btn--sm"
                onClick={() => setModalScope({ topic: currentTopicGroup.topic })}
              >
                查看全部 {integer(currentTopicGroup.count)} 篇
              </button>
            </div>
            <div className="topic-radar__works">
              {drilldownWorks.map(work => (
                <WorkRow key={work.work_uid} work={work} platformLabel={platformLabel} />
              ))}
            </div>
          </div>
        )}
      </section>

      <section className="topic-radar__two-col">
        <div className="topic-radar__panel">
          <div className="topic-radar__panel-head">
            <h3>近 14 天发文节奏</h3>
            <span className="topic-radar__panel-meta">14 天共 {integer(cadenceTotal)} 篇</span>
          </div>
          {cadence.length ? (
            <div className="topic-radar__cadence" aria-label="近14天发文节奏">
              {cadence.map((point, index) => {
                const height = point.count > 0 ? Math.max(4, Math.round((point.count / cadenceMax) * 100)) : 0;
                return (
                  <div
                    key={point.date}
                    className="topic-radar__col"
                    title={`${point.date}：${point.count} 篇`}
                  >
                    <span className="topic-radar__col-num">{point.count || ''}</span>
                    <span className="topic-radar__col-track">
                      <i style={{ height: `${height}%` }} />
                    </span>
                    <span className="topic-radar__col-date">
                      {index % 2 === 0 ? point.date.slice(5) : ''}
                    </span>
                  </div>
                );
              })}
            </div>
          ) : (
            <div className="topic-radar__panel-meta">暂无近 14 天发文统计。</div>
          )}
        </div>

        <div className="topic-radar__panel">
          <div className="topic-radar__panel-head">
            <h3>高互动代表作 Top 5</h3>
            <span className="topic-radar__panel-meta">互动 = 赞 + 藏×2 + 评×3 + 转×2</span>
          </div>
          {top5.length ? (
            <div className="topic-radar__works">
              {top5.map(work => (
                <WorkRow key={work.work_uid} work={work} platformLabel={platformLabel} />
              ))}
            </div>
          ) : (
            <div className="topic-radar__panel-meta">当前筛选平台暂无 Top 5 代表作。</div>
          )}
        </div>
      </section>

      {hotItems.length > 0 && (
        <details className="topic-radar__hot">
          <summary>
            <span>抖音当日热榜速览（{hotItems.length} 条 · 随本轮采集附带）</span>
            <span className="topic-radar__panel-meta">展开 / 收起</span>
          </summary>
          <div className="topic-radar__hot-grid">
            {hotItems.slice(0, 14).map(item => (
              <div key={item.id ?? `${item.rank}-${item.title}`} className="topic-radar__hot-item">
                <span className="topic-radar__hot-rank">{item.rank}</span>
                {item.url ? (
                  <a
                    href={item.url}
                    target="_blank"
                    rel="noreferrer"
                    title={item.title}
                    onClick={event => {
                      event.preventDefault();
                      openExternalUrl(item.url!);
                    }}
                  >
                    {item.title}
                  </a>
                ) : (
                  <span title={item.title}>{item.title}</span>
                )}
                <span className="topic-radar__hot-val">{compact(item.hot)}</span>
              </div>
            ))}
          </div>
        </details>
      )}

      {modalScope && (
        <TopicRadarWorksModal
          trackId={trackId}
          trackLabel={activeTrack.label}
          initialTopic={modalScope.topic}
          initialPlatform={platform}
          platforms={trackPlatforms}
          platformLabel={platformLabel}
          onClose={() => setModalScope(null)}
        />
      )}
    </div>
  );
}
