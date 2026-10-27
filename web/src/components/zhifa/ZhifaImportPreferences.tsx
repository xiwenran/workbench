import { useEffect, useRef, useState } from 'react';
import { createZhifaWorkspace, ZHIFA_WORKSPACE_RESTORED } from './zhifa-workspace-types.js';
import { getWorkbenchApi } from '../../lib/workbench-api.js';
import { WorkbenchSelect } from '../WorkbenchSelect.js';

/** 导入排期偏好与原项目草稿共用存储，不改变发布主机的调度窗口。 */
export function ZhifaImportPreferences({ projectId }: { projectId: string | null }) {
  const [state, setState] = useState(createZhifaWorkspace);
  const [ready, setReady] = useState(false), [busy, setBusy] = useState(false), [error, setError] = useState(''), [notice, setNotice] = useState('');
  const currentProject = useRef(projectId); currentProject.current = projectId;
  const update = (patch: Partial<typeof state>) => { setState(current => ({ ...current, ...patch })); setNotice(''); };
  useEffect(() => { let live = true; setReady(false); setError(''); setNotice('');
    if (projectId) void getWorkbenchApi().getZhifaWorkspaceState(projectId).then(value => { if (live) { setState(value.state ?? createZhifaWorkspace()); setReady(true); } }).catch(cause => { if (live) setError(String(cause)); });
    return () => { live = false; };
  }, [projectId]);
  async function save() {
    if (!projectId) return;
    const owner = projectId; setBusy(true); setError('');
    try {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(state.startDate) || !state.windows.length || state.windows.some(period => !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(period.start) || !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(period.end) || period.start >= period.end)) throw new Error('请填写有效日期和时间窗口');
      const api = getWorkbenchApi(), latest = await api.getZhifaWorkspaceState(owner);
      const result = await api.saveZhifaWorkspaceState(owner, latest.revision, { ...(latest.state ?? createZhifaWorkspace()), windows: state.windows, intervalMin: state.intervalMin, startDate: state.startDate });
      window.dispatchEvent(new CustomEvent(ZHIFA_WORKSPACE_RESTORED, { detail: { projectId: owner, revision: result.revision } }));
      if (owner === currentProject.current) setNotice('导入排期已保存');
    } catch (cause) { if (owner === currentProject.current) setError(cause instanceof Error ? cause.message : String(cause)); }
    finally { if (owner === currentProject.current) setBusy(false); }
  }
  const { windows, intervalMin, startDate } = state;
  return <section className="settings-card zf-settings-card"><h3>批量导入排期</h3>
    <p className="zf-intro">用于导入页的批量排期。已有发布任务保持原定时间。</p>
    {!projectId && <p>请先选择项目。</p>}
    {error && <p role="alert">{error}</p>}
    <fieldset disabled={!projectId || !ready || busy}>
      <label className="zf-field">起始日期<input type="date" value={startDate} onChange={event => update({ startDate: event.target.value })} /></label>
      <WorkbenchSelect label="发布间隔" value={String(intervalMin)} options={[5, 10, 15, 20, 30, 45, 60, 90, 120].map(value => ({ value: String(value), label: `${value} 分钟` }))} onChange={value => update({ intervalMin: Number(value) })} />
      <h4>时间窗口</h4>{windows.map((period, index) => <div className="zf-time-window" key={index}>
        <input type="time" aria-label={`导入窗口${index + 1}开始`} value={period.start} onChange={event => update({ windows: windows.map((value, i) => i === index ? { ...value, start: event.target.value } : value) })} /><span>—</span>
        <input type="time" aria-label={`导入窗口${index + 1}结束`} value={period.end} onChange={event => update({ windows: windows.map((value, i) => i === index ? { ...value, end: event.target.value } : value) })} />
        <button type="button" disabled={windows.length <= 1} aria-label={`移除导入窗口${index + 1}`} onClick={() => update({ windows: windows.filter((_, i) => i !== index) })}>移除</button>
      </div>)}<button type="button" disabled={windows.length >= 24} onClick={() => update({ windows: [...windows, { start: '09:00', end: '10:00' }] })}>添加时间段</button>
    <button type="button" disabled={busy} onClick={() => void save()}>保存导入排期</button></fieldset><p role="status">{notice}</p>
  </section>;
}
