import { useEffect, useState } from 'react';
import { socialResearchApi } from '../lib/social-research-api.js';
import type { ResearchEnvironment } from '@core/social-research/workspace.js';
import { SettingsCard, SettingsRow, SettingsStatus } from './SettingsKit.js';
import { WorkbenchSelect } from './WorkbenchSelect.js';

export function ResearchEnvironmentSettings() {
  const [platform, setPlatform] = useState<'xhs' | 'douyin'>('xhs');
  const [states, setStates] = useState<ResearchEnvironment[]>([]);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false), [revision, setRevision] = useState(0);
  useEffect(() => {
    let stopped = false;
    setBusy(true); setError('');
    void Promise.all([socialResearchApi.environment('xhs'), socialResearchApi.environment('douyin')])
      .then(value => { if (!stopped) setStates(value); })
      .catch(cause => { if (!stopped) setError(cause instanceof Error ? cause.message : '采集状态读取失败'); })
      .finally(() => { if (!stopped) setBusy(false); });
    return () => { stopped = true; };
  }, [revision]);
  const state = states.find(value => value.platform === platform);
  const labels: Record<string, string> = { verified_samples: '支持公开链接', partial: '有限公开样本', unimplemented: '暂不支持', unverified: '暂不支持', manual_samples: '手动检查样本' };
  return <div className="sc">
    {error && <SettingsStatus tone="warn">{error}</SettingsStatus>}
    <SettingsCard title="独立采集环境" description="每次采集使用独立未登录环境，通过研究网络读取公开内容，采集时自动准备。">
      <SettingsRow label="平台"><WorkbenchSelect label="采集平台" value={platform} onChange={value => setPlatform(value as 'xhs' | 'douyin')}
        options={[{ value: 'xhs', label: '小红书' }, { value: 'douyin', label: '抖音' }]} /></SettingsRow>
      <SettingsRow label="组件状态"><span>{busy ? '正在检查…' : state?.available ? '组件已就绪' : '组件尚未就绪'}</span></SettingsRow>
      {state?.message && <p className="sc__hint">{state.message}</p>}
      <SettingsRow label="公开作品"><span>{state?.capabilities ? labels[state.capabilities.detail] : '待检查'}</span></SettingsRow>
      <SettingsRow label="账号主页"><span>{state?.capabilities ? labels[state.capabilities.profile] : '待检查'}</span></SettingsRow>
      <SettingsRow label="主评论"><span>{state?.capabilities ? labels[state.capabilities.comments] : '待检查'}</span></SettingsRow>
      <SettingsRow label="子评论"><span>{state?.capabilities ? labels[state.capabilities.replies] : '待检查'}</span></SettingsRow>
      <SettingsRow label="主页翻页"><span>{state?.capabilities ? labels[state.capabilities.pagination] : '待检查'}</span></SettingsRow>
      <div className="sc-inline"><button type="button" className="ghost-button" disabled={busy} onClick={() => setRevision(value => value + 1)}>重新检查</button></div>
    </SettingsCard>
    <SettingsCard title="采集范围" description="只读取公开内容，不自动切换个人登录态。">
      <p className="sc__hint">作品链接可用于图文和视频下载。账号检查只比较已核验的作品编号，首次取得的作品不等于新发布，样本没有新增也不代表账号未更新。</p>
      <p className="sc__hint">遇到平台限制、数据缺失或网络失败时保留实际状态。停止后已有文件保留，重试会新建任务，仅重新处理未完成项。</p>
    </SettingsCard>
  </div>;
}
