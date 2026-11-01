import { useEffect, useState } from 'react';
import { getNativeBridge } from '../lib/native-bridge.js';
import { SettingsActions, SettingsCard, SettingsStatus } from './SettingsKit.js';

export function CredentialMigrationNotice() {
  const native = getNativeBridge();
  const [pending, setPending] = useState<Array<{ id: string; label: string }>>([]);
  const [busy, setBusy] = useState(false), [error, setError] = useState(''), [message, setMessage] = useState('');
  useEffect(() => {
    let active = true;
    void native?.credentialMigrationStatus?.().then(value => { if (active) setPending(value.pending); }, () => { if (active) setError('登录信息保护状态读取失败，请重试。'); });
    return () => { active = false; };
  }, [native]);
  if (!native?.migrateCredentials || !native.credentialMigrationStatus || !pending.length && !error && !message) return null;
  async function act(migrate: boolean) {
    setBusy(true); setError(''); setMessage('');
    try {
      if (migrate) {
        const result = await native!.migrateCredentials!();
        if (result.cancelled) setMessage('已取消，本次未迁移。');
        else {
          setMessage(`已迁移 ${result.migrated.length} 项${result.skipped.length ? `，${result.skipped.length} 项已变化，未覆盖` : ''}。旧文件保留，重新打开相应设置页后可继续使用。`);
          setError(result.failed.map(item => `${item.label}：${item.error}`).join('；'));
        }
      }
      setPending((await native!.credentialMigrationStatus!()).pending);
    } catch { setError('登录信息保护操作未完成，请重试查询状态。'); }
    finally { setBusy(false); }
  }
  return <SettingsCard title="登录信息保存">
    <p>旧登录信息可迁移到本机保存。读取旧加密记录可能需要钥匙串授权，迁移后不再通过钥匙串读取。同一账户下有读取权限的程序也可能取得这些信息。</p>
    {pending.length > 0 && <SettingsStatus tone="warn">待迁移：{pending.map(item => item.label).join('、')}</SettingsStatus>}
    {message && <p role="status">{message}</p>}
    {error && <p className="sc__alert" role="alert">{error}</p>}
    <SettingsActions>{pending.length > 0 && <button className="primary-button" disabled={busy} onClick={() => void act(true)}>{busy ? '正在处理…' : '迁移到本机保存'}</button>}
      <button className="ghost-button" disabled={busy} onClick={() => void act(false)}>刷新状态</button></SettingsActions>
  </SettingsCard>;
}
