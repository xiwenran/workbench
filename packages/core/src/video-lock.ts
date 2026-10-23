import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { randomUUID } from 'node:crypto';

/** A live local owner is never displaced, regardless of elapsed time. */
export async function acquireVideoLock(root: string, name: '.write-lock' | '.execution-lock') {
  const file = path.join(root, name);
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const handle = await fs.open(file, 'wx', 0o600);
      const owner = { pid: process.pid, host: os.hostname(), nonce: randomUUID() };
      try { await handle.writeFile(JSON.stringify(owner)); } finally { await handle.close(); }
      return async () => {
        const current = JSON.parse(await fs.readFile(file, 'utf8'));
        if (current.nonce !== owner.nonce) throw new Error('视频执行锁归属已变化');
        await fs.unlink(file);
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      // Serialize stale-owner reclamation, so a second reaper cannot unlink a
      // freshly acquired lock. An interrupted reaper is conservatively blocked.
      const guardPath = `${file}.recovery`;
      const guard = await fs.open(guardPath, 'wx', 0o600).catch(e => { if (e.code === 'EEXIST') throw new Error('视频占用正在核对，请检查原执行端'); throw e; });
      try {
        const stat = await fs.lstat(file).catch(e => { if (e.code === 'ENOENT') return undefined; throw e; });
        if (!stat) continue;
        if (stat.isSymbolicLink() || !stat.isFile()) throw new Error('视频执行锁无效');
        let owner: { pid?: number; host?: string };
        try { owner = JSON.parse(await fs.readFile(file, 'utf8')); }
        catch { throw new Error('视频执行锁尚未登记完整，请核对原执行端'); }
        if (owner.host !== os.hostname() || !Number.isSafeInteger(owner.pid) || owner.pid! <= 0) throw new Error('视频执行锁归属待核对');
        try { process.kill(owner.pid!, 0); }
        catch (probe) {
          if ((probe as NodeJS.ErrnoException).code !== 'ESRCH') throw probe;
          await fs.unlink(file);
          continue;
        }
        throw new Error('视频项目正在被另一执行端使用，请先结束原任务');
      } finally { await guard.close(); await fs.unlink(guardPath); }
    }
  }
  throw new Error('视频项目占用发生变化，请刷新后重试');
}
