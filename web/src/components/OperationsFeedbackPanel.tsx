import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import type { FeedbackAccount, FeedbackPlatform } from '@core/operations-feedback.js';
import type { MetricValue } from '@core/operations-feedback-import.js';
import { operationsFeedbackApi as api, FeedbackWriteUnconfirmedError, type FeedbackTopicClassification, type OperationsFeedbackView } from '../lib/operations-feedback-api.js';
import { buildFeedbackAnalytics } from '@core/operations-feedback-analytics.js';
import { WorkbenchSelect, requestShortPopup } from './WorkbenchSelect.js';
import { WorkbenchModal } from './WorkbenchModal.js';
import { FeedbackCollectionControls } from './FeedbackCollectionControls.js';
import { FeedbackDashboard, FeedbackHistoryChart } from './FeedbackDashboard.js';
import { PlatformAccountTrend } from './PlatformAccountTrend.js';
import { operationsFeedbackViewCache } from '../lib/operations-feedback-cache.js';
import { feedbackDateRange, type FeedbackDatePreset } from '@core/operations-feedback-dashboard.js';

const platformLabels = { xhs: '小红书', douyin: '抖音', x: 'X' };
const metric = (m?: MetricValue | null) => m?.value === null || !m ? '未取得' : `${m.exact ? '' : '约 '}${m.value.toLocaleString('zh-CN')}`;
const errorText = (e: unknown) => e instanceof Error ? e.message : '操作未完成';

type AnalyticsMetric = 'views' | 'likes' | 'saves' | 'comments' | 'shares';
type AnalyticsGroup = 'accounts' | 'topics' | 'publishDates' | 'publishHours';
const analyticsMetrics: AnalyticsMetric[] = ['views','likes','saves','comments','shares'];
const analyticsMetricLabel = (key: AnalyticsMetric, platform: FeedbackPlatform | 'all' = 'all') => key === 'views' ? platform === 'douyin' ? '播放量' : platform === 'all' ? '浏览量／播放量' : '浏览量' : ({ likes:'点赞',saves:'收藏',comments:'评论',shares:'分享' })[key];
const numberLabel = (value: number | null, exact = true) => value === null ? '未取得' : `${exact?'':'约 '}${value.toLocaleString('zh-CN',{maximumFractionDigits:2})}`;
const beijingDate = (value: string | number | null) => {
  if(value===null||value==='')return '未取得';
  const parsed=new Date(value);return Number.isFinite(parsed.getTime())?parsed.toLocaleString('zh-CN',{timeZone:'Asia/Shanghai',hour12:false}):'时间无效';
};
function beijingInput(value: string | null) {
  if (!value) return '';
  return new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Shanghai',year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hourCycle:'h23'}).format(new Date(value)).replace(' ','T');
}
function publicationTime(value: string) {
  if (!value) return null;
  const iso = new Date(`${value}:00+08:00`);
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(value) || !Number.isFinite(iso.getTime()) || beijingInput(iso.toISOString()) !== value) throw new Error('请填写有效的北京时间。');
  return iso.toISOString();
}
function AccountMultiSelect({ accounts, selected, disabled, onChange }: { accounts: FeedbackAccount[]; selected: string[]; disabled: boolean; onChange: (ids: string[]) => void }) {
  const [draft, setDraft] = useState<string[] | null>(null);
  const label = !selected.length ? '全部账号' : `已选 ${selected.length} 个账号`;
  return <div className="ops-feedback__account-field">
    <span>账号</span>
    <button type="button" className="workbench-select" aria-label="统计账号" aria-haspopup="dialog" aria-expanded={draft !== null} disabled={disabled || !accounts.length} onClick={() => { requestShortPopup(null, false); setDraft([...selected]); }}>
      <span className="workbench-select__label">{label}</span><svg className="workbench-select__chevron" viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="m4 6 4 4 4-4"/></svg>
    </button>
    {draft && <WorkbenchModal label="选择统计账号" compact onClose={() => setDraft(null)}>
      <p className="research-muted">勾选要比较的账号。没有勾选时，统计当前平台范围内的全部账号。</p>
      <div className="ops-feedback__dialog-actions"><button type="button" className="ghost-button" onClick={() => setDraft(accounts.map(account => account.id))}>全选</button><button type="button" className="ghost-button" onClick={() => setDraft([])}>清空选择</button></div>
      <div className="ops-feedback__account-options">{accounts.map(account => <label className="ops-feedback__check" key={account.id}>
        <input type="checkbox" checked={draft.includes(account.id)} onChange={event => {
          const checked = event.target.checked;
          setDraft(previous => previous && (checked ? [...previous, account.id] : previous.filter(id => id !== account.id)));
        }}/>{platformLabels[account.platform]} · {account.name}
      </label>)}</div>
      <div className="ops-feedback__dialog-actions"><button type="button" className="ghost-button" onClick={() => setDraft(null)}>取消</button><button type="button" className="primary-button" onClick={() => { onChange(accounts.filter(account => draft.includes(account.id)).map(account => account.id)); setDraft(null); }}>应用筛选</button></div>
    </WorkbenchModal>}
  </div>;
}
function FeedbackAnalytics({ view, projectId, onSaved, onRefresh, refreshing }: { view: OperationsFeedbackView; projectId: string; onSaved: () => void; onRefresh: () => void; refreshing: boolean }) {
  const [filters,setFilters] = useState({ platform:'all' as FeedbackPlatform|'all',accountIds:[] as string[],topic:'',keyword:'',publishedFrom:'',publishedTo:'',metric:'views' as AnalyticsMetric,sort:'desc' as 'asc'|'desc' });
  const [datePreset, setDatePreset] = useState<FeedbackDatePreset>('all');
  const detailRef = useRef<HTMLElement>(null);
  const [groupBy,setGroupBy] = useState<AnalyticsGroup>('accounts'), [selectedId,setSelectedId] = useState('');
  const [page,setPage] = useState(1);
  const listScroll = useRef<HTMLDivElement>(null);
  useEffect(()=>{if(listScroll.current)listScroll.current.scrollTop=0;},[page,filters]);
  const [draftTopic,setDraftTopic] = useState(''), [draftPublishedAt,setDraftPublishedAt] = useState('');
  const [saving,setSaving] = useState(false), [saveError,setSaveError] = useState(''), [saveNotice,setSaveNotice] = useState('');
  const scope = useRef({projectId,selectedId,active:true});
  scope.current.projectId = projectId; scope.current.selectedId = selectedId;
  useEffect(()=>{scope.current.active=true;return()=>{scope.current.active=false;};},[]);
  const { analysis,analysisError } = useMemo(()=>{try{return {analysis:buildFeedbackAnalytics(view,filters),analysisError:''};}catch(error){return {analysis:null,analysisError:errorText(error)};}},[view,filters]);
  const dashboard = useMemo(() => analysis ? buildFeedbackAnalytics(view, { ...filters, keyword: '', sort: 'desc' }) : null, [view, filters, analysis]);
  const catalog = useMemo(()=>buildFeedbackAnalytics(view),[view]);
  const pageCount = Math.max(1,Math.ceil((analysis?.rows.length??0)/30)), currentPage = Math.min(page,pageCount);
  const pageRows = analysis?.rows.slice((currentPage-1)*30,currentPage*30)??[];
  const selected = analysis?.rows.find(row=>row.publication.id===selectedId);
  const selectedPublication = selected?.publication;
  const original = useRef({ id:'', topic:'', publishedAt:'' });
  useEffect(()=>{
    const previous = original.current;
    const next = { id:selectedId, topic:selectedPublication?.topic??'', publishedAt:beijingInput(selectedPublication?.publishedAt??null) };
    original.current = next;
    setDraftTopic(draft=>previous.id!==next.id||draft===previous.topic?next.topic:draft);
    setDraftPublishedAt(draft=>previous.id!==next.id||draft===previous.publishedAt?next.publishedAt:draft);
    if(previous.id!==next.id){setSaveError('');setSaveNotice('');}
  },[selectedId,selectedPublication?.topic,selectedPublication?.publishedAt]);
  const topics = [...new Map(catalog.groups.topics.map(group=>[group.filterValue,group.label])).entries()];
  const accountOptions = view.accounts.filter(item=>filters.platform==='all'||item.platform===filters.platform);
  const selectedAccounts = filters.accountIds.length ? accountOptions.filter(account=>filters.accountIds.includes(account.id)) : accountOptions;
  const trendRange = datePreset==='custom'?{publishedFrom:filters.publishedFrom,publishedTo:filters.publishedTo}:feedbackDateRange(datePreset==='all'?'30d':datePreset);
  const grouped = analysis?.groups[groupBy] ?? [];
  const selectedLabel = analyticsMetricLabel(filters.metric,filters.platform);
  const changed = !!selectedPublication && (draftTopic!==selectedPublication.topic || draftPublishedAt!==beijingInput(selectedPublication.publishedAt));
  function filter<K extends keyof typeof filters>(key: K, value: typeof filters[K]) {
    if (key === 'publishedFrom' || key === 'publishedTo') setDatePreset('custom');
    setFilters(previous=>({...previous,[key]:value,...(key==='platform'?{accountIds:[],topic:''}:{})}));if(key!=='metric'&&key!=='sort')setSelectedId('');setPage(1);
  }
  function openPublication(id: string) { setSelectedId(current=>current===id?'':id);setSaveError('');setSaveNotice(''); }
  useEffect(() => { if (selectedId) detailRef.current?.scrollIntoView?.({ block: 'nearest' }); }, [selectedId]);
  async function saveMetadata(event: FormEvent) {
    event.preventDefault(); if(!selectedPublication||!changed||saving)return;
    const origin={projectId,selectedId};
    const current=()=>scope.current.active&&scope.current.projectId===origin.projectId&&scope.current.selectedId===origin.selectedId;
    setSaving(true);setSaveError('');setSaveNotice('');
    try {
      const input: { topic?: string; publishedAt?: string|null } = {};
      if(draftTopic!==selectedPublication.topic)input.topic=draftTopic;
      if(draftPublishedAt!==beijingInput(selectedPublication.publishedAt))input.publishedAt=publicationTime(draftPublishedAt);
      await api.updateMetadata(projectId,selectedPublication.id,input);
      if(current()){setSaveNotice('作品信息已保存。');onSaved();}
    } catch(error) { if(current()){setSaveError(errorText(error));if(error instanceof FeedbackWriteUnconfirmedError)onSaved();} }
    finally { if(current())setSaving(false); }
  }
  function groupStats(groups: ReturnType<typeof buildFeedbackAnalytics>['overview'], title: string) {
    return <div className="research-table-scroll ops-feedback__bounded-table"><table aria-label={title}><thead><tr><th>分组</th><th>平台</th><th>{selectedLabel}合计</th><th>已知／样本</th><th>平均值</th><th>中位数</th></tr></thead><tbody>{groups.map(group=>{const m=group.metrics[filters.metric];return <tr key={group.key}><td>{group.label}</td><td>{platformLabels[group.platform]}</td><td>{numberLabel(m.value,m.exact)}</td><td>{m.known}／{m.total}<small>缺失 {m.total-m.known} 篇</small></td><td>{numberLabel(m.average,m.exact)}</td><td>{numberLabel(m.median,m.exact)}</td></tr>;})}</tbody></table>{!groups.length&&<p className="research-muted">当前筛选没有可统计的作品。</p>}</div>;
  }
  const observed = (analysis?.rows??[]).map(row=>row.sourceObservedAt).filter((value):value is string=>!!value).sort((a,b)=>Date.parse(a)-Date.parse(b));
  return <section className="ops-feedback__analytics" aria-label="统计分析">
    <div className="ops-feedback__filters">
      <label>平台<WorkbenchSelect label="统计平台" value={filters.platform} disabled={saving} options={[{value:'all',label:'全部平台'},...Object.entries(platformLabels).map(([value,label])=>({value,label}))]} onChange={value=>filter('platform',value as typeof filters.platform)}/></label>
      <AccountMultiSelect accounts={accountOptions} selected={filters.accountIds} disabled={saving} onChange={value=>filter('accountIds',value)}/>
      <label>选题<WorkbenchSelect label="统计选题" value={filters.topic} disabled={saving} options={[{value:'',label:'全部选题'},...topics.map(([value,label])=>({value,label}))]} onChange={value=>filter('topic',value)}/></label>
      <label>发布日期<WorkbenchSelect label="统计时间范围" value={datePreset} disabled={saving} options={[{value:'all',label:'全部时间'},{value:'7d',label:'近 7 天'},{value:'30d',label:'近 30 天'},{value:'month',label:'本月'},{value:'custom',label:'自定义'}]} onChange={value=>{setDatePreset(value as FeedbackDatePreset);if(value!=='custom')setFilters(previous=>({...previous,...feedbackDateRange(value as Exclude<FeedbackDatePreset,'custom'>)}));setPage(1);setSelectedId('');}}/></label>
      <label>比较指标<WorkbenchSelect label="统计指标" value={filters.metric} disabled={saving} options={analyticsMetrics.map(value=>({value,label:analyticsMetricLabel(value,filters.platform)}))} onChange={value=>filter('metric',value as AnalyticsMetric)}/></label>
      <button type="button" className="ghost-button ops-feedback__refresh" disabled={saving||refreshing} onClick={onRefresh}>刷新本地记录</button>
    </div>
    <div className="ops-feedback__date-fields" hidden={datePreset!=='custom'}>
      <label>发布起始日<input type="date" aria-label="统计发布起始日" value={filters.publishedFrom} disabled={saving} onChange={event=>filter('publishedFrom',event.target.value)}/></label>
      <label>发布结束日<input type="date" aria-label="统计发布结束日" value={filters.publishedTo} disabled={saving} onChange={event=>filter('publishedTo',event.target.value)}/></label>
    </div>
    <FeedbackCollectionControls projectId={projectId} accounts={selectedAccounts} plans={view.collectionPlans ?? []} onChange={onRefresh} refreshing={refreshing}/>
    <div className="ops-feedback__platform-trends">{(Object.keys(platformLabels) as FeedbackPlatform[]).map(platform => {
      const accounts = selectedAccounts.filter(account => account.platform === platform);
      if (!accounts.length) return null;
      return <PlatformAccountTrend key={platform} projectId={projectId} platform={platform} accountIds={filters.accountIds.length ? accounts.map(account=>account.id) : []}
        accountLabel={!filters.accountIds.length ? `全部 ${accounts.length} 个账号` : accounts.length === 1 ? accounts[0].name : `已选 ${accounts.length} 个账号`}
        metric={filters.metric} dateRange={trendRange}/>;
    })}</div>
    {!analysis ? <p role="alert">{analysisError}</p> : <>
      {dashboard!.excludedUnknownPublishedAt>0&&<p className="research-muted">日期筛选已排除 {dashboard!.excludedUnknownPublishedAt} 篇发布时间未知的作品。</p>}
      {dashboard && <FeedbackDashboard analysis={dashboard} disabled={saving} onOpen={id=>{filter('keyword','');openPublication(id);}}/>}
      <div className="ops-feedback__list-heading"><h3>作品明细</h3><div>
        <input aria-label="统计标题关键字" value={filters.keyword} disabled={saving} onChange={event=>filter('keyword',event.target.value)} placeholder="搜索作品标题、选题或编号"/>
        <WorkbenchSelect label="统计排序" value={filters.sort} disabled={saving} options={[{value:'desc',label:'从高到低'},{value:'asc',label:'从低到高'}]} onChange={value=>filter('sort',value as 'asc'|'desc')}/>
      </div></div>
      <div className="ops-feedback__pagination" aria-label="统计分页"><span>共 {analysis.rows.length} 篇 · 第 {currentPage}／{pageCount} 页 · 每页 30 篇</span><div><button className="ghost-button" disabled={saving||currentPage<=1} onClick={()=>setPage(currentPage-1)}>上一页</button><button className="ghost-button" disabled={saving||currentPage>=pageCount} onClick={()=>setPage(currentPage+1)}>下一页</button></div></div>
      <div ref={listScroll} className="research-table-scroll ops-feedback__bounded-table"><table aria-label="单篇统计列表"><thead><tr><th>作品</th><th>平台与账号</th><th>{selectedLabel}</th><th>可比增长</th><th>发布时间</th><th>数据来源</th></tr></thead><tbody>{pageRows.map(row=><tr key={row.publication.id}><td><button className="ghost-button ops-feedback__post-link" disabled={saving} onClick={()=>openPublication(row.publication.id)}>{row.publication.title}</button><small>{row.publication.topic||'未标记选题'}</small></td><td>{platformLabels[row.platform]} · {row.account.name}<small>{analyticsMetricLabel(filters.metric,row.platform)}</small></td><td>{metric(row.selectedMetric)}</td><td>{row.growth===null?<small>{row.growthReason||'数据不足，暂不比较'}</small>:`${row.growth>=0?'+':''}${numberLabel(row.growth)}`}</td><td>{row.publication.publishedAt?beijingDate(row.publication.publishedAt):'发布时间未知'}</td><td><details className="ops-feedback__source"><summary>数据详情</summary><small>作品编号：{row.publication.platformPostId}</small><small>来源：{row.current?.source.fileName||'尚未采集'}</small><small>取得：{beijingDate(row.sourceObservedAt)}</small><small>平台更新：{row.sourceUpdatedAt===null?'未提供':beijingDate(row.sourceUpdatedAt)}</small></details></td></tr>)}</tbody></table>{!analysis.rows.length&&<p className="research-muted">没有符合条件的作品。可调整筛选，或先登记作品、导入反馈。</p>}</div>
      {selected && <section ref={detailRef} className="ops-feedback__analytics-detail" aria-label="单篇统计详情"><div className="ops-feedback__detail-head"><h4>{selected.publication.title} · {analyticsMetricLabel(filters.metric,selected.platform)}历史变化</h4><button type="button" className="ghost-button" onClick={()=>setSelectedId('')}>收起</button></div>
        <FeedbackHistoryChart row={selected} metric={filters.metric} label={analyticsMetricLabel(filters.metric,selected.platform)}/>
        <p>最新累计：{metric(selected.selectedMetric)} · 可比增长：{selected.growth===null?selected.growthReason||'数据不足':`${selected.growth>=0?'+':''}${numberLabel(selected.growth)}`}</p>
        <div className="research-table-scroll ops-feedback__bounded-table"><table aria-label="累计历史序列"><thead><tr><th>采集时间</th><th>{analyticsMetricLabel(filters.metric,selected.platform)}</th><th>来源</th><th>本地保存时间</th></tr></thead><tbody>{selected.historySeries.map(snapshot=><tr key={snapshot.id}><td>{beijingDate(snapshot.observedAt)}</td><td>{metric(snapshot.metrics[filters.metric])}</td><td>{snapshot.source.fileName}</td><td>{beijingDate(snapshot.importedAt)}</td></tr>)}</tbody></table>{!selected.historySeries.length&&<p className="research-muted">尚无累计记录。</p>}</div>
        <details><summary>期间历史（单独查看）</summary>{selected.publication.history.filter(snapshot=>snapshot.basis==='period').map(snapshot=><p key={snapshot.id}>{beijingDate(snapshot.periodStart)} 至 {beijingDate(snapshot.periodEnd)}：{metric(snapshot.metrics[filters.metric])}<small>采集：{beijingDate(snapshot.observedAt)} · {snapshot.source.fileName}</small></p>)}</details>
        <form className="ops-feedback__form" aria-label="编辑作品信息" onSubmit={event=>void saveMetadata(event)}>
          <label>选题标签<input aria-label="编辑作品选题" value={draftTopic} disabled={saving} maxLength={100} onChange={event=>setDraftTopic(event.target.value)}/><small>可修改 AI 归类结果；清空即为未标记选题。</small></label>
          <label>发布时间（北京时间）<input type="datetime-local" aria-label="编辑作品发布时间" value={draftPublishedAt} disabled={saving} onChange={event=>setDraftPublishedAt(event.target.value)}/><small>按北京时间保存，清空表示发布时间未知。</small></label>
          <button className="primary-button" disabled={saving||!changed}>{saving?'正在保存…':'保存作品信息'}</button>
          {saveError&&<p className="ops-feedback__wide" role="alert">{saveError}</p>}{saveNotice&&<p className="ops-feedback__wide" role="status">{saveNotice}</p>}
        </form>
      </section>}
      <details className="ops-feedback__coverage"><summary>各指标覆盖与样本统计</summary><div className="research-table-scroll ops-feedback__bounded-table"><table aria-label="指标覆盖统计"><thead><tr><th>平台</th><th>指标</th><th>已知合计</th><th>已知／样本</th><th>平均值</th><th>中位数</th></tr></thead><tbody>{analysis.overview.flatMap(group=>analyticsMetrics.map(key=>{const m=group.metrics[key];return <tr key={`${group.key}:${key}`}><td>{platformLabels[group.platform]}</td><td>{analyticsMetricLabel(key,group.platform)}</td><td>{numberLabel(m.value,m.exact)}</td><td>{m.known}／{m.total}<small>缺失 {m.total-m.known} 篇</small></td><td>{numberLabel(m.average,m.exact)}</td><td>{numberLabel(m.median,m.exact)}</td></tr>;}))}</tbody></table></div></details>
      <div className="ops-feedback__group-heading"><h4>分组比较</h4><WorkbenchSelect label="统计分组" value={groupBy} disabled={saving} options={[{value:'accounts',label:'按账号'},{value:'topics',label:'按选题'},{value:'publishDates',label:'按发布日期'},{value:'publishHours',label:'按发布时段'}]} onChange={value=>setGroupBy(value as AnalyticsGroup)}/></div>
      {groupStats(grouped,'分组统计表')}
      <p className="research-muted">纳入样本的采集时间：{observed.length?`${beijingDate(observed[0])} 至 ${beijingDate(observed[observed.length-1])}`:'尚无累计采集记录'}。日期与时段按北京时间划分；发布时间未知、未标记选题单独列出。</p>
    </>}
  </section>;
}

export function OperationsFeedbackPanel({ projectId }: { projectId: string }) {
  return <ProjectFeedbackPanel key={projectId} projectId={projectId} />;
}
function ProjectFeedbackPanel({ projectId }: { projectId: string }) {
  const [data,setData] = useState<OperationsFeedbackView | null>(() => operationsFeedbackViewCache.peek(projectId) ?? null), [dataProject,setDataProject] = useState(projectId), [error,setError] = useState('');
  const [loading,setLoading] = useState(() => !operationsFeedbackViewCache.peek(projectId)), [refreshing,setRefreshing] = useState(false), [revision,setRevision] = useState(0);
  const [classifying,setClassifying] = useState(false), [classificationError,setClassificationError] = useState('');
  const [submittedClassification,setSubmittedClassification] = useState<FeedbackTopicClassification | null>(null);
  const [background,setBackground] = useState(false);
  const active = useRef(true), attempted = useRef(''), classifyingRequest = useRef(false);
  useEffect(() => { active.current=true; return () => { active.current=false; }; }, []);
  useEffect(() => {
    let canceled = false;
    const cached = operationsFeedbackViewCache.peek(projectId);
    setLoading(!cached); setRefreshing(Boolean(cached)); setError('');
    operationsFeedbackViewCache.read(projectId, revision > 0 || Boolean(cached)).then(value => {
      if (!canceled) {
        setData(value); setDataProject(projectId); setSubmittedClassification(null);
        if (value.topicClassification?.state === 'running' || value.topicClassification?.state === 'success') setClassificationError('');
      }
    }).catch(e => { if (!canceled) setError(`${cached ? '读取未完成，仍显示上次本地数据：' : ''}${errorText(e)}`); })
      .finally(() => { if (!canceled) { setLoading(false); setRefreshing(false); } });
    return () => { canceled = true; };
  }, [projectId, revision]);
  function refreshData(quiet = false) { setBackground(quiet); operationsFeedbackViewCache.invalidate(projectId); setRevision(value => value + 1); }
  const classification = submittedClassification ?? data?.topicClassification;
  const processing = classification?.state === 'running' || Boolean(data?.collectionPlans?.some(plan => plan.state === 'running'));
  useEffect(() => {
    if (!processing || refreshing) return;
    const timer = setTimeout(() => refreshData(true), 2_500);
    return () => clearTimeout(timer);
  }, [processing, refreshing, projectId, revision]);
  async function classify(retry: boolean) {
    if (classifyingRequest.current || classification?.retryBlocked) return;
    classifyingRequest.current = true;
    setClassifying(true);setClassificationError('');
    try {
      const status = await api.classifyTopics(projectId,retry);
      if (active.current) {
        if (status.state === 'running' || status.state === 'success') attempted.current = '';
        setSubmittedClassification(status);
      }
    } catch (e) {
      if (active.current) setClassificationError(errorText(e));
    } finally {
      classifyingRequest.current = false;
      if (active.current) { setClassifying(false); refreshData(true); }
    }
  }
  useEffect(() => {
    if (loading || refreshing || error || classification?.state !== 'idle' || !classification.pendingCount) return;
    const input = JSON.stringify([classification.updatedAt,classification.pendingCount]);
    if (attempted.current === input) return;
    attempted.current = input;
    void classify(false);
  }, [classification, loading, refreshing, error, projectId]);
  const latest = data?.publications.reduce((latest, publication) => {
    const observed = Date.parse(publication.history.at(-1)?.observedAt ?? publication.latest?.observedAt ?? '');
    return Number.isFinite(observed) ? Math.max(observed, latest) : latest;
  }, -Infinity) ?? -Infinity;
  const plans = data?.collectionPlans ?? [];
  const off = plans.filter(plan => !plan.enabled).length;
  const pending = classification?.pendingCount ?? 0;
  return <section className="ops-feedback" aria-label="我的发布数据">
    {!(data && dataProject===projectId) && !loading && <div className="ops-feedback__toolbar"><button className="ghost-button" disabled={refreshing} onClick={()=>refreshData()}>刷新本地记录</button></div>}
    {error && <p role="alert" className="research-error">{error}</p>}
    {loading && <p role="status">正在读取运营数据…</p>}
    {refreshing && data && !background && <p role="status">先显示上次本地数据，正在读取最新本地记录。</p>}
    {data && dataProject===projectId && <>
      <div className="ops-feedback__status">
        <p>最新采集：{Number.isFinite(latest) ? beijingDate(latest) : '暂无采集记录'}。{plans.length ? ` ${off}／${plans.length} 个计划已关闭自动更新。` : ' 尚未配置自动更新计划。'}</p>
        {data.storage?.nearLimit && <p role="status">已保存 {data.storage.snapshotCount.toLocaleString('zh-CN')} 条反馈，接近 {data.storage.snapshotLimit.toLocaleString('zh-CN')} 条上限。</p>}
        {(classifying || classification?.state === 'running') && <p role="status">{classification?.state === 'running' && classification.message ? classification.message : 'AI 正在归类选题'}{pending ? `，待处理 ${pending} 篇` : ''}。</p>}
        {!classifying && classification?.state !== 'running' && (classificationError || classification?.state === 'failed') && <div className="ops-feedback__status-actions">
          <p role="alert">AI 选题归类未完成：{classificationError || classification?.message || '没有取得归类结果。'} 已保存的选题可继续使用。</p>
          {pending > 0 && !classification?.retryBlocked && <button type="button" className="ghost-button" onClick={() => void classify(true)}>重试 AI 归类</button>}
        </div>}
        {!classificationError && classification?.state === 'success' && classification.message && <p role="status">{classification.message}</p>}
      </div>
      <FeedbackAnalytics key={projectId} view={data} projectId={projectId} onSaved={()=>refreshData()} onRefresh={()=>refreshData()} refreshing={refreshing && !background}/>
    </>}
  </section>;
}
