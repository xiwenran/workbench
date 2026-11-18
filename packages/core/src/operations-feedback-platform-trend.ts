export interface PlatformTrendInput { platform: 'xhs'|'douyin'; startDate: string; endDate: string; accountName?: string; signal?: AbortSignal }
export function feedbackAccountIds(input: { accountId?: string; accountIds?: string[] }): string[] {
  if (input.accountId !== undefined && input.accountIds !== undefined) throw new Error('账号筛选不能同时传入单个账号和账号列表');
  const ids = input.accountIds === undefined ? (input.accountId === undefined || input.accountId === '' ? [] : [input.accountId]) : input.accountIds;
  if (!Array.isArray(ids) || ids.length > 100 || ids.some(id => typeof id !== 'string' || !id || id.length > 128 || /[\x00-\x20\x7f]/.test(id)) || new Set(ids).size !== ids.length) throw new Error('账号筛选无效');
  return ids;
}

export function waitForFeedback<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    if (signal.aborted) abort();
    else signal.addEventListener('abort', abort, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}
export interface PlatformTrendPoint { date: string; views: number|null; likes: number|null; saves: number|null; comments: number|null; followers: number|null; publications: number|null }
export interface PlatformTrend { startDate: string; endDate: string; accounts: Array<{id:string;name:string}>; points: PlatformTrendPoint[]; observedAt: string }
export function platformTrendRange(input: PlatformTrendInput) {
  if(!['xhs','douyin'].includes(input.platform))throw new Error('请选择小红书或抖音');
  const times=[input.startDate,input.endDate].map(value=>{
    if(typeof value!=='string'||!/^\d{4}-\d{2}-\d{2}$/.test(value))throw new Error('趋势日期格式无效');
    const time=Date.parse(value+'T00:00:00+08:00');
    if(!Number.isFinite(time)||new Date(time+8*3600_000).toISOString().slice(0,10)!==value)throw new Error('趋势日期无效');
    return time;
  });
  if(times[0]!>times[1]!||times[1]!-times[0]!>90*86400_000)throw new Error('请选择不超过 91 天的有效日期范围');
  return {startTime:times[0]!,endTime:times[1]!+86400_000-1};
}
export function parsePlatformTrend(value: unknown,input:PlatformTrendInput):PlatformTrend {
  platformTrendRange(input);
  const data=value as {accounts?:unknown;trends?:unknown};
  if(!data||!Array.isArray(data.accounts)||!Array.isArray(data.trends))throw new Error('平台历史字段尚未识别，未将累计数据替代日趋势');
  const accounts=data.accounts.map((a:any)=>{
    if(!a||typeof a.platformAccountId!=='string'||typeof a.platformAccountName!=='string')throw new Error('平台历史账号归属无法确认');
    return {id:a.platformAccountId,name:a.platformAccountName};
  });
  const dates=new Set<string>();
  const points=data.trends.map((row:any)=>{
    if(!row||typeof row.date!=='string')throw new Error('平台历史日期缺失');
    platformTrendRange({...input,startDate:row.date,endDate:row.date});
    if(row.date<input.startDate||row.date>input.endDate||dates.has(row.date))throw new Error('平台历史日期重复或超出查询范围');
    dates.add(row.date);
    const field=(key:string,signed=false)=>{
      const v=row[key];if(v===null||v===undefined)return null;
      if(typeof v!=='number'||!Number.isFinite(v)||(!signed&&v<0))throw new Error('平台历史指标格式无效');
      return v;
    };
    return {date:row.date,views:field('playTotal'),likes:field('likesTotal'),saves:field('favoritesTotal'),comments:field('commentsTotal'),followers:field('fansTotal',true),publications:field('publishTotal')};
  }).sort((a,b)=>a.date.localeCompare(b.date));
  return {startDate:input.startDate,endDate:input.endDate,accounts,points,observedAt:new Date().toISOString()};
}
