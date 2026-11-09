import { createHash, randomUUID } from 'node:crypto';
import { readFile, rename, writeFile } from 'node:fs/promises';

const WINDOW_MS = 10 * 60_000;
const DELAY_MS = 30 * 60_000;

interface AccountCadence {
  submissions: number[];
  inFlightAt?: number;
  delayedUntil?: number;
}

export type CadenceReservation =
  | { allowed: false; retryAt?: number }
  | { allowed: true; finish(mayHaveSubmitted: boolean): Promise<void> };

/** 两个自动发布渠道在本机共用。人工立即补发仍由现有入口负责。 */
export class PublishingAccountCadence {
  private readonly activeAccounts = new Set<string>();
  private pending: Promise<unknown> = Promise.resolve();

  constructor(private readonly file: string, private readonly now = Date.now) {}

  private serial<T>(action: () => Promise<T>): Promise<T> {
    const result = this.pending.then(action);
    this.pending = result.catch(() => undefined);
    return result;
  }

  private async read(): Promise<Record<string, AccountCadence>> {
    let source: string;
    try { source = await readFile(this.file, 'utf8'); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {};
      throw error;
    }
    const state = JSON.parse(source) as Record<string, AccountCadence>;
    if (!state || typeof state !== 'object' || Array.isArray(state) || Object.entries(state).some(([key, value]) =>
      !/^[a-f0-9]{64}$/.test(key) || !value || !Array.isArray(value.submissions) || !value.submissions.every(Number.isFinite)
      || (value.inFlightAt !== undefined && !Number.isFinite(value.inFlightAt))
      || (value.delayedUntil !== undefined && !Number.isFinite(value.delayedUntil)))) {
      throw new Error('账号发布间隔记录格式无效');
    }
    return state;
  }

  private async save(state: Record<string, AccountCadence>) {
    const temporary = this.file + '.' + randomUUID() + '.tmp';
    await writeFile(temporary, JSON.stringify(state), { flag: 'wx', mode: 0o600 });
    await rename(temporary, this.file);
  }

  acquire(account: string): Promise<CadenceReservation> {
    // 两条渠道以飞书的小红书账号选项关联，同名选项共用一个计数。
    const name = account.normalize('NFC').trim();
    if (!name) throw new Error('缺少用于自动发布限频的小红书账号');
    const key = createHash('sha256').update(name).digest('hex');
    return this.serial(async () => {
      if (this.activeAccounts.has(key)) return { allowed: false };
      const now = this.now();
      const state = await this.read();
      const entry = state[key] ??= { submissions: [] };
      if (entry.delayedUntil !== undefined && entry.delayedUntil > now) return { allowed: false, retryAt: entry.delayedUntil };
      delete entry.delayedUntil;
      // 退出前可能刚刚提交，恢复时才开始计算这次未知结果的间隔。
      if (entry.inFlightAt !== undefined) entry.submissions.push(now);
      delete entry.inFlightAt;
      entry.submissions = entry.submissions.filter(at => now - at < WINDOW_MS);
      if (entry.submissions.length >= 2) {
        entry.delayedUntil = now + DELAY_MS;
        await this.save(state);
        return { allowed: false, retryAt: entry.delayedUntil };
      }
      entry.inFlightAt = now;
      await this.save(state);
      this.activeAccounts.add(key);
      let completion: Promise<void> | undefined;
      return {
        allowed: true,
        finish: mayHaveSubmitted => completion ??= this.serial(async () => {
          try {
            const current = await this.read();
            const active = current[key];
            if (!active || active.inFlightAt !== now) throw new Error('原账号发布占用已变化');
            delete active.inFlightAt;
            if (mayHaveSubmitted) active.submissions.push(this.now());
            await this.save(current);
          } finally {
            this.activeAccounts.delete(key);
          }
        }),
      };
    });
  }
}
