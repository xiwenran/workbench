import { useState } from 'react';
import type { FeedbackAnalyticsRow, FeedbackAnalyticsMetric } from '@core/operations-feedback-analytics.js';
import { feedbackTopicGroups, feedbackTopicBatches } from '@core/operations-feedback-dashboard.js';

type TopicPaneTab = 'works' | 'weeks';

export function FeedbackTopics({ rows, metric, label, onOpen, disabled }: { rows: FeedbackAnalyticsRow[]; metric: FeedbackAnalyticsMetric; label: string; onOpen: (id: string) => void; disabled: boolean }) {
  const [selected, setSelected] = useState('');
  const [paneTab, setPaneTab] = useState<TopicPaneTab>('works');
  const groups = feedbackTopicGroups(rows, metric, 'tag');
  const current = groups.find(g => g.name === selected) ?? groups[0];
  const max = Math.max(1, ...groups.map(g => g.median ?? 0));
  const batches = feedbackTopicBatches(current?.rows ?? [], metric);
  const batchMax = Math.max(1, ...batches.map(b => b.median ?? 0));
  const formatMedian = (value: number | null, exact: boolean) =>
    value === null ? '—' : `${exact ? '' : '约 '}${value.toLocaleString('zh-CN')}`;

  return (
    <section className="feedback-dashboard__chart feedback-dashboard__wide feedback-master-detail" aria-label="选题运营">
      <div className="feedback-master-detail__side">
        <div className="feedback-master-detail__head">
          <div className="feedback-master-detail__title">
            <h3>选题表现</h3>
            <span className="feedback-master-detail__sub">按单篇{label}中位数排序 · 共 {groups.length} 个选题</span>
          </div>
        </div>
        {groups.length ? (
          <ul className="feedback-dashboard__bars feedback-topics__list feedback-master-detail__list">
            {groups.map((group, index) => {
              const active = current?.name === group.name;
              return (
                <li key={group.name} className={active ? 'is-active' : undefined}>
                  <button type="button" aria-pressed={active} disabled={disabled} onClick={() => setSelected(group.name)}>
                    <span className="feedback-master-detail__row-title">
                      <span className="feedback-master-detail__index">{String(index + 1).padStart(2, '0')}</span>
                      <span className="feedback-master-detail__name">{group.name}</span>
                    </span>
                    <small>{group.known}/{group.rows.length} 篇</small>
                  </button>
                  <strong>{formatMedian(group.median, group.exact)}</strong>
                  <span className="feedback-dashboard__track">
                    <span style={{ width: `${(group.median ?? 0) / max * 100}%` }} />
                  </span>
                </li>
              );
            })}
          </ul>
        ) : (
          <p className="feedback-dashboard__empty">当前筛选范围暂无选题数据</p>
        )}
      </div>

      <div className="feedback-master-detail__main">
        {current ? (
          <>
            <div className="feedback-master-detail__head">
              <div className="feedback-master-detail__title">
                <h4>{current.name}</h4>
                <span className="feedback-master-detail__sub">
                  共 {current.rows.length} 篇 · 中位数 {formatMedian(current.median, current.exact)}
                </span>
              </div>
              <div className="feedback-pane-seg" role="tablist" aria-label="选题详情视角">
                <button
                  type="button"
                  role="tab"
                  aria-selected={paneTab === 'works'}
                  className={paneTab === 'works' ? 'is-active' : undefined}
                  onClick={() => setPaneTab('works')}
                >
                  代表作品
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={paneTab === 'weeks'}
                  className={paneTab === 'weeks' ? 'is-active' : undefined}
                  onClick={() => setPaneTab('weeks')}
                >
                  按周回看
                </button>
              </div>
            </div>

            {paneTab === 'works' ? (
              <ol className="feedback-topics__works feedback-topics__works--lined">
                {current.rows.slice(0, 6).map((row, idx) => (
                  <li key={row.publication.id}>
                    <span className={`feedback-topics__rank${idx < 3 ? ' is-top' : ''}`}>{idx + 1}</span>
                    <div className="feedback-topics__work-body">
                      <button type="button" disabled={disabled} onClick={() => onOpen(row.publication.id)} title={row.publication.title}>
                        {row.publication.title}
                      </button>
                      <small>{row.account.name} · {row.publishDate ?? '时间未知'}</small>
                    </div>
                    <div className="feedback-topics__work-metric">
                      <strong>{row.selectedMetric?.value == null ? '—' : `${row.selectedMetric.exact ? '' : '约 '}${row.selectedMetric.value.toLocaleString('zh-CN')}`}</strong>
                      <span>{label}</span>
                    </div>
                  </li>
                ))}
              </ol>
            ) : (
              <div className="feedback-topics__weeks">
                <p className="feedback-topics__weeks-note">按发布周回看单篇{label}中位数（累计口径，仅作节奏参考）</p>
                <ul className="feedback-dashboard__bars" aria-label="选题发布批次">
                  {batches.map(batch => (
                    <li key={batch.date}>
                      <span>{batch.date} 当周<small>{batch.known}/{batch.count} 篇</small></span>
                      <strong>{formatMedian(batch.median, batch.exact)}</strong>
                      <span className="feedback-dashboard__track">
                        <span style={{ width: `${(batch.median ?? 0) / batchMax * 100}%` }} />
                      </span>
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </>
        ) : (
          <p className="feedback-dashboard__empty">请选择左侧选题查看对应作品表现</p>
        )}
      </div>
    </section>
  );
}
