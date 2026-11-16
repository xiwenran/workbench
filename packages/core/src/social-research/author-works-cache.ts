import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, readdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { AuthorWorks, AuthorWorksResponse } from './author-works.js';
import type { ResearchAccount } from './workspace.js';

const snapshotName = /^(\d{13})-([a-f0-9-]{36})\.json$/;
const missing = (error: unknown) => (error as NodeJS.ErrnoException).code === 'ENOENT';

export class AuthorWorksCache {
  constructor(private readonly root: string) {}

  key(account: ResearchAccount) {
    return createHash('sha256').update(JSON.stringify([account.projectId, account.id, account.platform, account.url])).digest('hex');
  }

  private async location(account: ResearchAccount) {
    const directory = path.join(this.root, this.key(account));
    try {
      for (const folder of [this.root, directory]) {
        if (!(await lstat(folder)).isDirectory()) throw new Error('近期作品缓存目录异常。');
      }
      const entries = await readdir(directory);
      return { directory, latest: entries.filter(name => snapshotName.test(name)).sort().at(-1) };
    } catch (error) {
      if (missing(error)) return { directory, latest: undefined };
      throw new Error('本机近期作品缓存暂时无法读取。');
    }
  }

  async read(account: ResearchAccount): Promise<AuthorWorksResponse | null> {
    const { directory, latest } = await this.location(account);
    if (!latest) return null;
    const file = path.join(directory, latest);
    try {
      const info = await lstat(file);
      if (!info.isFile() || info.size > 1_048_576) throw new Error();
      const saved = JSON.parse(await readFile(file, 'utf8')) as AuthorWorksResponse;
      if (saved.accountId !== account.id || saved.sampleId !== snapshotName.exec(latest)?.[2] ||
          !Number.isFinite(Date.parse(saved.fetchedAt)) || typeof saved.partial !== 'boolean' ||
          saved.source !== undefined && saved.source !== 'monitor' && saved.source !== 'library' ||
          saved.monitorNote !== undefined && (typeof saved.monitorNote !== 'string' || saved.monitorNote.length > 500) ||
          !Array.isArray(saved.days) || saved.days.length !== 14 || saved.days.some(day => !/^\d{4}-\d{2}-\d{2}$/.test(day)) ||
          !Array.isArray(saved.items) || saved.items.length > 80 || saved.items.some(item => !item || typeof item.title !== 'string' ||
            typeof item.id !== 'string' || typeof item.url !== 'string' || !item.url.startsWith('https://') || !saved.days.includes(item.publishedOn) ||
            [item.views, item.likes, item.saves, item.comments].some(value => value !== null && (!Number.isSafeInteger(value) || value < 0)))) throw new Error();
      return saved;
    } catch {
      throw new Error('本机近期作品缓存格式异常，请点击「刷新作品」重新获取。');
    }
  }

  async save(account: ResearchAccount, works: AuthorWorks): Promise<AuthorWorksResponse> {
    const { directory, latest } = await this.location(account);
    const saved = { ...works, sampleId: randomUUID() };
    const stamp = Math.max(Date.now(), Number(latest?.slice(0, 13) ?? 0) + 1);
    const file = path.join(directory, `${stamp}-${saved.sampleId}.json`);
    const pending = file + '.pending';
    try {
      for (const folder of [this.root, directory]) {
        await mkdir(folder, { mode: 0o700 }).catch(error => { if (error.code !== 'EEXIST') throw error; });
        if (!(await lstat(folder)).isDirectory()) throw new Error();
      }
      await writeFile(pending, JSON.stringify(saved), { flag: 'wx', mode: 0o600 });
      await rename(pending, file);
      return saved;
    } catch {
      await unlink(pending).catch(() => {});
      throw new Error('本机近期作品缓存未能保存。');
    }
  }
}
