import { access } from 'node:fs/promises';
import { constants } from 'node:fs';

export interface FeedbackSourceStatus { source: 'bitbrowser' | 'yixiaoer'; state: 'reachable' | 'detected' | 'missing' | 'blocked' | 'failed'; message: string; dataVerified: false }
/** This module exposes environment checks only; no browser navigation, posting or credential reads. */
export async function checkFeedbackSource(input: { source: 'bitbrowser' | 'yixiaoer'; url?: string }): Promise<FeedbackSourceStatus> {
  if (input.source === 'bitbrowser') {
    let address: URL;
    try { address = new URL(input.url || 'http://127.0.0.1:54345'); } catch { throw new Error('浏览器连接地址无效'); }
    if (address.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(address.hostname) || !address.port || address.username || address.password || address.pathname !== '/' || address.search || address.hash) throw new Error('浏览器连接只接受带端口的本机地址');
    try {
      const response = await fetch(new URL('/health', address), { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}', redirect: 'error', signal: AbortSignal.timeout(5000) });
      if (response.status === 401 || response.status === 403) return { source: input.source, state: 'blocked', message: '比特服务要求授权，请在浏览器自身设置中确认；尚未读取账号。', dataVerified: false };
      if (!response.ok) throw new Error('unexpected status');
      const body = await response.text(); if (body.length > 10_000) throw new Error('unexpected response');
      const result = JSON.parse(body);
      if (result?.success !== true) return { source: input.source, state: 'blocked', message: '比特服务已响应，但未确认连接可用，请检查其本地接口设置。', dataVerified: false };
      return { source: input.source, state: 'reachable', message: '比特本地接口可连接，本次未打开账号页面。小红书登录与统计字段尚未验证，请通过取数预览核验；X 取数尚未接入。', dataVerified: false };
    } catch { return { source: input.source, state: 'failed', message: '未能确认比特本地接口，请检查应用是否运行、端口及接口授权。', dataVerified: false }; }
  }
  if (input.source === 'yixiaoer') {
    for (const executable of ['/opt/homebrew/bin/yxer','/usr/local/bin/yxer','/usr/bin/yxer']) {
      try { await access(executable,constants.X_OK); }
      catch (e) { if (['ENOENT','EACCES'].includes((e as NodeJS.ErrnoException).code || '')) continue; return {source:input.source,state:'failed',message:'无法检查蚁小二命令入口，请检查本机文件访问权限。',dataVerified:false}; }
      return { source:input.source,state:'detected',message:'已发现蚁小二命令入口，本次未运行它。账号授权、作品字段与历史范围仍待验证，可先导入已取得的数据文件。',dataVerified:false };
    }
    return { source:input.source,state:'missing',message:'尚未在受控位置发现蚁小二命令入口。工作台不会自动安装或登录，可先使用文件导入。',dataVerified:false };
  }
  throw new Error('数据来源无效');
}
