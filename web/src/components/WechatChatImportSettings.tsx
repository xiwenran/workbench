import { useEffect, useRef, useState } from 'react';
import type { WechatChatImportStatus } from '@core/wechat-chat-import-types.js';
import { wechatChatImportApi as api } from '../lib/wechat-chat-import-api.js';
import { SettingsActions, SettingsCard, SettingsStatus, SettingsSwitch } from './SettingsKit.js';
import { WorkbenchModal } from './WorkbenchModal.js';

export function WechatChatImportSettings() {
  const [status, setStatus] = useState<WechatChatImportStatus | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [help, setHelp] = useState<'usage' | 'enable' | null>(null);
  const [consent, setConsent] = useState(false);
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    api.status().then(s => { if (mounted.current) setStatus(s); }).catch(e => { if (mounted.current) setError(String(e.message)); });
    return () => { mounted.current = false; };
  }, []);
  async function save(enabled: boolean) {
    if (busy) return; setBusy(true); setError('');
    try { const next = await api.configure(enabled, enabled && consent); if (mounted.current) { setStatus(next); setHelp(null); } }
    catch (e) { if (mounted.current) setError(e instanceof Error ? e.message : '设置保存失败'); }
    finally { if (mounted.current) setBusy(false); }
  }
  return <SettingsCard title="微信聊天导入" description="手动分享聊天记录，在 AI 会话中分析表达风格和思考逻辑。">
    <SettingsStatus tone={error || status?.error ? 'warn' : status?.enabled ? 'ok' : 'off'}>
      {error || status?.error || (!status ? '正在读取接收状态…' : !status.supported ? '需要支持分享接收的 macOS 工作台桌面版' : status.enabled ? '已开启，等待手动分享，无需停留在本页' : '已关闭')}
    </SettingsStatus>
    <SettingsSwitch label="启用微信聊天导入" hint="主动分享的文字会交给工作台内置 Codex 分析并使用相应额度。" checked={status?.enabled ?? false} disabled={!status?.supported || busy}
      onChange={enabled => { if (enabled) { setConsent(false); setHelp('enable'); } else void save(false); }} />
    <SettingsActions><button type="button" className="ghost-button" onClick={() => setHelp('usage')}>使用说明</button></SettingsActions>
    {help && <WorkbenchModal label={help === 'enable' ? '开启微信聊天导入' : '微信聊天导入使用说明'} compact onClose={() => { if (!busy) setHelp(null); }}>
      <ol><li>在微信中手动选择聊天记录，打开系统分享。</li><li>选择「{status?.shareName ?? '交给工作台分析聊天'}」。</li><li>在 AI 会话中回复「我是＋昵称」，确认后继续分析。</li></ol>
      
      {status?.inbox && <p>接收目录：<span style={{ overflowWrap: 'anywhere' }}>{status.inbox}</span></p>}
      
      {help === 'enable' ? <><label><input type="checkbox" checked={consent} onChange={e => setConsent(e.target.checked)} />我同意将之后主动分享的文字交给 AI 分析</label><SettingsActions><button type="button" className="primary-button" disabled={!consent || busy} onClick={() => void save(true)}>{busy ? '正在开启…' : '开启'}</button></SettingsActions></> : <SettingsActions><button type="button" className="primary-button" onClick={() => setHelp(null)}>知道了</button></SettingsActions>}
      {error && <p role="alert">{error}</p>}
    </WorkbenchModal>}
  </SettingsCard>;
}
