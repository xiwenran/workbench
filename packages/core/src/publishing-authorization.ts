import { mkdir, open, readFile, rename, unlink } from 'node:fs/promises';
import path from 'node:path';

export type PublishAuthorizationPlatform = 'xiaohongshu' | 'douyin';
export type PublishAuthorizationFile = Partial<Record<PublishAuthorizationPlatform, string[]>>;

const platforms: PublishAuthorizationPlatform[] = ['xiaohongshu', 'douyin'];

export function publishAuthorizationPath(projectRoot: string) {
  return path.join(projectRoot, '.zhifa', 'runtime', 'authorization.json');
}

function normalizeAccount(account: string) {
  return typeof account === 'string' ? account.trim() : '';
}

function invalid(reason: string) {
  return { allowed: false as const, reason, accounts: { xiaohongshu: new Set<string>(), douyin: new Set<string>() } };
}

/** Fail-closed reader shared by 蚁小二 and 比特浏览器 auto-publish. */
export async function readPublishAuthorization(filePath: string) {
  let raw: string;
  try {
    raw = await readFile(filePath, 'utf8');
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return invalid(code === 'ENOENT' ? '账号授权文件不存在' : `账号授权文件无法读取：${(error as Error).message}`);
  }
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch (error) {
    return invalid(`账号授权文件无法解析：${(error as Error).message}`);
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) return invalid('账号授权文件格式无效');
  const accounts = { xiaohongshu: new Set<string>(), douyin: new Set<string>() };
  for (const platform of platforms) {
    const list = (data as PublishAuthorizationFile)[platform];
    if (list === undefined) continue;
    if (!Array.isArray(list)) return invalid(`账号授权文件的 ${platform} 不是数组`);
    for (const name of list) {
      if (typeof name !== 'string' || !name.trim()) return invalid(`账号授权文件的 ${platform} 含非字符串或空白账号`);
      const normalized = name.trim();
      if (accounts[platform].has(normalized)) return invalid(`账号授权文件的 ${platform} 含重复账号`);
      accounts[platform].add(normalized);
    }
  }
  return { allowed: true as const, reason: '', accounts, data: data as PublishAuthorizationFile };
}

export async function isPublishAccountAllowed(projectRoot: string, platform: PublishAuthorizationPlatform, account: string) {
  if (platform !== 'xiaohongshu' && platform !== 'douyin') return { allowed: false as const, reason: '平台无效' };
  const name = normalizeAccount(account);
  if (!name) return { allowed: false as const, reason: '账号名为空' };
  const file = publishAuthorizationPath(projectRoot);
  const authorization = await readPublishAuthorization(file);
  if (!authorization.allowed) return { allowed: false as const, reason: authorization.reason, file };
  const set = authorization.accounts[platform];
  if (!set.size) return { allowed: false as const, reason: `尚未明确授权${platform === 'douyin' ? '抖音' : '小红书'}账号`, file };
  if (!set.has(name)) return { allowed: false as const, reason: `账号白名单未包含「${name}」`, file };
  return { allowed: true as const, reason: '', file };
}

/** Additive merge used when 设置 → 发布账号 registers a binding. Removal stays manual. */
export async function ensurePublishAccountAuthorized(projectRoot: string, platform: PublishAuthorizationPlatform, account: string) {
  if (platform !== 'xiaohongshu' && platform !== 'douyin') throw new Error('平台无效');
  const name = normalizeAccount(account);
  if (!name || name.length > 100) throw new Error('账号名称无效');
  const file = publishAuthorizationPath(projectRoot);
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const existing = await readPublishAuthorization(file);
  const current: PublishAuthorizationFile = { xiaohongshu: [], douyin: [] };
  if (existing.allowed) {
    current.xiaohongshu = [...existing.accounts.xiaohongshu];
    current.douyin = [...existing.accounts.douyin];
  } else if (!existing.reason.includes('不存在')) {
    throw new Error(`无法更新账号白名单：${existing.reason}`);
  }
  const list = [...(current[platform] || [])];
  if (list.includes(name)) return { added: false, accounts: list, file };
  list.push(name);
  current[platform] = list;
  const temporary = `${file}.${process.pid}.${Date.now()}.tmp`;
  const handle = await open(temporary, 'wx', 0o600);
  try {
    await handle.writeFile(`${JSON.stringify(current, null, 2)}\n`, 'utf8');
    await handle.close();
    await rename(temporary, file);
  } catch (error) {
    await handle.close().catch(() => undefined);
    await unlink(temporary).catch(() => undefined);
    throw error;
  }
  return { added: true, accounts: list, file };
}

export function publishAuthorizationRejectionMessage(account: string, reason: string) {
  return `账号白名单拒绝：「${account}」不会自动发布（${reason}）`;
}
