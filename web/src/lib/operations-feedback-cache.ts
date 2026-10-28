import { operationsFeedbackApi, type OperationsFeedbackView } from './operations-feedback-api.js';

interface Entry<T> { value?: T; updatedAt: number; epoch: number; pending?: Promise<T> }
/** 仅缓存本地视图；不调用平台采集。失效后保留旧值，失败不会覆盖最近一次成功数据。 */
export class OperationsFeedbackCache<T> {
  private entries = new Map<string, Entry<T>>();
  private readonly capacity: number;
  private readonly ttlMs: number;
  private readonly timeoutMs: number;
  private readonly now: () => number;
  constructor(private reader: (projectId: string) => Promise<T>, options: { capacity?: number; ttlMs?: number; timeoutMs?: number; now?: () => number } = {}) {
    this.capacity = options.capacity ?? 8; this.ttlMs = options.ttlMs ?? 3_000; this.timeoutMs = options.timeoutMs ?? 10_000; this.now = options.now ?? Date.now;
  }
  get size() { return this.entries.size; }
  peek(projectId: string): T | undefined {
    const entry = this.entries.get(projectId);
    if (entry) { this.entries.delete(projectId); this.entries.set(projectId, entry); }
    return entry?.value;
  }
  read(projectId: string, force = false): Promise<T> {
    let entry = this.entries.get(projectId);
    if (entry?.pending) return entry.pending;
    if (entry?.value !== undefined && !force && this.now() - entry.updatedAt < this.ttlMs) return Promise.resolve(this.peek(projectId)!);
    if (!entry) {
      if (this.entries.size >= this.capacity) {
        const candidate = [...this.entries].find(([, value]) => !value.pending);
        if (!candidate) return Promise.reject(new Error('正在读取的项目较多，请稍后重试。'));
        this.entries.delete(candidate[0]);
      }
      entry = { updatedAt: -Infinity, epoch: 0 }; this.entries.set(projectId, entry);
    }
    const target = entry, epoch = entry.epoch;
    let timer: ReturnType<typeof setTimeout>;
    const deadline = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('读取本地运营数据超时，请点击刷新重试。')), this.timeoutMs); });
    const operation = Promise.race([Promise.resolve().then(() => this.reader(projectId)), deadline]);
    const pending: Promise<T> = operation.then(value => {
      if (this.entries.get(projectId) === target && target.epoch === epoch) { target.value = value; target.updatedAt = this.now(); this.entries.delete(projectId); this.entries.set(projectId, target); }
      return value;
    }).finally(() => { clearTimeout(timer!); if (target.pending === pending) target.pending = undefined; });
    target.pending = pending;
    return pending;
  }
  invalidate(projectId: string) { const entry = this.entries.get(projectId); if (entry) { entry.epoch++; entry.updatedAt = -Infinity; entry.pending = undefined; } }
  clear() { this.entries.clear(); }
}

export const operationsFeedbackViewCache = new OperationsFeedbackCache<OperationsFeedbackView>(project => operationsFeedbackApi.view(project));
