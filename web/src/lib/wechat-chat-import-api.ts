import type { WechatChatImportStatus } from '@core/wechat-chat-import-types.js';
import { isTauriRuntime, tauriInvoke } from './tauri-bridge.js';
async function request(action: string, body?: unknown): Promise<WechatChatImportStatus> {
  const result = await fetch(`/api/wechat-chat-import/${action}`, { method: body === undefined ? 'GET' : 'POST', credentials: 'same-origin', cache: 'no-store',
    ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }) });
  if (!result.ok) { const value = await result.json().catch(() => null); throw new Error(value?.error ?? '聊天导入状态读取失败'); }
  return result.json();
}
export const wechatChatImportApi = {
  status: () => request('status'),
  async configure(enabled: boolean, consent: boolean) {
    if (!isTauriRuntime()) return request('configure', { enabled, consent });
    if (enabled && !consent) throw new Error('请先确认将主动分享的聊天交给 AI 分析');
    const saved = await tauriInvoke<WechatChatImportStatus | null>('workbench_configure_wechat_receiver', { enabled });
    return saved ?? request('status');
  },
  retry: (id: string) => request('retry', { id }),
  acknowledge: (id: string, state: string) => request('acknowledge', { id, state }),
};
