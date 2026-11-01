import { useEffect, useState } from 'react';
import { socialResearchApi, type ResearchSetup } from '../lib/social-research-api.js';
import { getNativeBridge } from '../lib/native-bridge.js';
import { SettingsCard, SettingsRow, SettingsStatus } from './SettingsKit.js';
import { WorkbenchSelect } from './WorkbenchSelect.js';

export function ResearchEnvironmentSettings() {
  const [setup, setSetup] = useState<ResearchSetup | null>(null);
  const [error, setError] = useState(''), [busy, setBusy] = useState(false), [terms, setTerms] = useState(false);
  const [platform, setPlatform] = useState<'xhs' | 'douyin'>('xhs');
  const [device, setDevice] = useState('尚未检查'), [notice, setNotice] = useState('');
  const [deviceOperation, setDeviceOperation] = useState<'status' | 'start' | 'stop' | null>(null);
  useEffect(() => {
    let stopped = false, timer: ReturnType<typeof setTimeout>;
    const load = async () => {
      try { const value = await socialResearchApi.setup(); if (!stopped) { setSetup(value); if (value.progress.status === 'running') timer = setTimeout(load, 1500); } }
      catch (e) { if (!stopped) setError((e as Error).message); }
    };
    void load(); return () => { stopped = true; clearTimeout(timer); };
  }, [setup?.progress.status]);
  async function run(action: () => Promise<void>) {
    setBusy(true); setError(''); try { await action(); setSetup(await socialResearchApi.setup()); }
    catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  }
  async function directory(existing: boolean) {
    const bridge = getNativeBridge(); if (!bridge) throw new Error('请选择桌面版工作台配置采集环境');
    const root = await bridge.selectDirectory(); if (root) { await socialResearchApi.directory(root, existing); setTerms(false); }
  }
  async function operateDevice(action: 'status' | 'start' | 'stop') {
    setDeviceOperation(action);
    setDevice(action === 'start' ? '正在启动并检查研究网络，首次准备可能需要几分钟，请保持工作台打开' : action === 'status' ? '正在检查设备与研究网络…' : '正在停止设备…');
    try {
      await run(async () => {
        try {
          const result = action === 'status' ? await socialResearchApi.environment(platform) : await socialResearchApi.device(platform, action);
          setDevice(deviceLabels[result.state] ?? '设备状态待确认');
        } catch (e) { setDevice(action === 'start' ? '启动未完成，请查看错误提示' : '操作未完成，请重新检查状态'); throw e; }
      });
    } finally { setDeviceOperation(null); }
  }
  const installing = setup?.progress.status === 'running';
  const disabled = busy || installing;
  const deviceLabels: Record<string, string> = { ready: '已就绪', starting: '正在启动，请稍后检查', network_pending: '研究网络尚未验证，请启动设备完成准备', isolation_unavailable: '设备保护检查未通过，请停止后重新启动', stopped: '未启动', stopping: '正在停止，请稍后检查', unavailable: '环境尚未安装', failed: '设备异常', adb_unavailable: '设备连接异常' };
  return <div className="settings-page-stack">
    {error && <p role="alert" className="sc__alert">{error}</p>}
    {notice && <SettingsStatus tone="ok">{notice}</SettingsStatus>}
    <SettingsCard title="采集环境" description="首次使用需要下载安卓环境。工具、设备和数据独立保存，不包含分享者的账号或设备会话。">
      <SettingsRow label="当前电脑"><span>{setup ? `${setup.platform === 'darwin' ? 'macOS' : setup.platform === 'win32' ? 'Windows' : setup.platform} · ${setup.arch}` : '正在检测…'}</span></SettingsRow>
      {setup && !setup.supported && <SettingsStatus tone="warn">{setup.reason}</SettingsStatus>}
      <SettingsRow label="存放位置" hint="首次下载至少需要 12 GiB。Mac 选择 APFS／Mac OS 扩展磁盘；已有环境不覆盖，切换前需停止设备。">
        <div className="sc-row__stack"><span style={{ overflowWrap: 'anywhere' }}>{setup?.root ?? '正在读取…'}</span><div className="sc-inline">
          <button className="ghost-button" disabled={disabled} onClick={() => void run(() => directory(false))}>选择新文件夹</button>
          <button className="ghost-button" disabled={disabled} onClick={() => void run(() => directory(true))}>使用已有环境</button>
        </div></div>
      </SettingsRow>
      <SettingsRow label="准备状态"><span>{setup?.configured ? '检测到已配置环境' : '尚未配置'} · {setup?.progress.message ?? '读取中'}</span></SettingsRow>
      {installing && <SettingsRow label="当前步骤进度"><span>{setup?.progress.percent !== undefined ? `${setup.progress.percent}%` : setup?.progress.totalBytes ? `${Math.round((setup.progress.downloadedBytes ?? 0) / setup.progress.totalBytes * 100)}%` : '正在准备组件，请保持工作台打开'}</span></SettingsRow>}
      <SettingsRow label="安装许可"><label style={{ display: 'flex', alignItems: 'flex-start', gap: 8 }}><input style={{ width: 16, flex: '0 0 16px', marginTop: 4 }} type="checkbox" checked={terms} disabled={disabled} onChange={e => setTerms(e.target.checked)} /><span>我已阅读并同意 <a href={setup?.termsUrl ?? 'https://developer.android.com/studio/terms'} target="_blank" rel="noreferrer">Android SDK 许可</a>，允许下载组件并在本机安装。</span></label></SettingsRow>
      <div className="sc-inline"><button className="primary-button" disabled={disabled || !setup?.supported || !terms} onClick={() => void run(async () => { await socialResearchApi.installEnvironment(); setNotice('安装已开始'); })}>{installing ? '正在准备…' : '安装／重试采集环境'}</button></div>
      {setup?.platform === 'win32' && <p className="sc__hint">{setup.windowsNotice}</p>}
      
    </SettingsCard>
    <SettingsCard title="官方 App 与设备" description="从平台官方渠道取得安卓 APK。每个平台使用独立虚拟手机，首次进入时可查看并处理正常引导。">
      <SettingsRow label="平台"><WorkbenchSelect label="设备平台" value={platform} disabled={disabled} onChange={v => { setPlatform(v as 'xhs' | 'douyin'); setDevice('尚未检查'); }} options={[{ value: 'xhs', label: '小红书' }, { value: 'douyin', label: '抖音' }]} /></SettingsRow>
      <SettingsRow label="设备状态"><span>{device}</span></SettingsRow>
      <div className="sc-inline">
        <button className="ghost-button" disabled={disabled} onClick={() => void operateDevice('status')}>{deviceOperation === 'status' ? '正在检查…' : '检查状态'}</button>
        {(['start', 'stop'] as const).map(action => <button key={action} className="ghost-button" disabled={disabled || !setup?.configured} onClick={() => void operateDevice(action)}>{deviceOperation === action ? action === 'start' ? '正在启动并检查…' : '正在停止…' : action === 'start' ? '启动设备' : '停止设备'}</button>)}
        <button className="ghost-button" disabled={disabled || !setup?.configured} onClick={() => void run(async () => {
          const native = getNativeBridge(); if (!native?.selectConversationFiles) throw new Error('请在桌面版选择官方 APK');
          const files = await native.selectConversationFiles('files'); if (!files.length) return;
          if (files.length !== 1) throw new Error('每次请选择一个 APK 文件');
          await socialResearchApi.installApp(platform, files[0]!); setNotice(`${platform === 'xhs' ? '小红书' : '抖音'}已安装`);
        })}>选择 APK 安装</button>
      </div>
      
    </SettingsCard>
  </div>;
}
