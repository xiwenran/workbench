import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { parseRuntimeComponentCatalog } from '../../packages/core/src/runtime-component-catalog.js';
import type { RuntimeComponentHost } from '../../packages/core/src/runtime-component-host.js';

export async function createRuntimeComponentClient(env: NodeJS.ProcessEnv, post: (message: unknown) => void) {
  const catalogPath = env.CONTENT_WORKBENCH_COMPONENT_CATALOG;
  if (!catalogPath) return undefined;
  const catalog = parseRuntimeComponentCatalog(await fs.readFile(catalogPath), env.CONTENT_WORKBENCH_COMPONENT_CATALOG_SHA256 ?? '');
  const resourceRoot = env.CONTENT_WORKBENCH_CODEX_RESOURCE_ROOT;
  if (!resourceRoot) throw new Error('缺少组件缓存目录');
  const pending = new Map<string, { resolve(value: unknown): void; reject(error: Error): void; timer: NodeJS.Timeout }>();
  function request<T>(action: string, component?: string): Promise<T> {
    const id = randomUUID();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { pending.delete(id); reject(new Error('组件准备超时，请检查网络后重试')); }, 1800000);
      pending.set(id, { resolve: value => resolve(value as T), reject, timer });
      try { post({ type: 'runtime-component-request', id, action, ...(component ? { component } : {}) }); }
      catch (error) { clearTimeout(timer); pending.delete(id); reject(error); }
    });
  }
  const host: RuntimeComponentHost = {
    mode: 'light', catalog, resourceRoot,
    binding(id, key) {
      const relative = catalog.components.find(entry => entry.id === id)?.bindings?.[key];
      if (!relative) throw new Error('组件路径未登记');
      return path.join(resourceRoot, relative);
    },
    status: () => request('status'), prepare: id => request('prepare', id), ensure: id => request('ensure', id),
    prepareComputerUse: () => request('computer-use')
  };
  return {
    host,
    receive(input: unknown) {
      if (!input || typeof input !== 'object' || !('type' in input) || input.type !== 'runtime-component-result') return false;
      const value = input as { id?: unknown; error?: unknown; value?: unknown };
      const job = typeof value.id === 'string' ? pending.get(value.id) : undefined;
      if (job) { clearTimeout(job.timer); pending.delete(value.id as string); value.error ? job.reject(new Error('组件准备失败，请在软件准备中查看并重试')) : job.resolve(value.value); }
      return true;
    },
    close() { for (const job of pending.values()) { clearTimeout(job.timer); job.reject(new Error('组件宿主已退出')); } pending.clear(); }
  };
}
