import fs from 'node:fs/promises';
import path from 'node:path';
import { RuntimeComponentManager } from '../../../packages/core/src/runtime-component-manager.js';
import { RUNTIME_COMPONENT_IDS, type RuntimeComponentId, type RuntimeComponentsSnapshot } from '../../../packages/core/src/runtime-component-types.js';

/** 信任锚只取随主程序封装的 build-info，renderer 无法指定下载源或缓存目录。 */
export async function loadDesktopComponents(options: {
  buildInfo: Record<string, unknown> | undefined; bundledResourceRoot: string; appDataDir: string;
  onChange(snapshot: RuntimeComponentsSnapshot): void;
  fetch?: typeof globalThis.fetch;
}): Promise<RuntimeComponentManager | undefined> {
  const metadata = options.buildInfo?.runtimeComponents;
  if (metadata === undefined) return undefined;
  const anchor = metadata as Record<string, unknown>;
  if (!anchor || anchor.schemaVersion !== 1 || anchor.catalogPath !== 'runtime-components/catalog.json' ||
      typeof anchor.catalogSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(anchor.catalogSha256) ||
      typeof anchor.sourceCommit !== 'string' || !/^[a-f0-9]{40}$/.test(anchor.sourceCommit) ||
      anchor.target !== `${process.platform}-${process.arch}` || anchor.channel !== options.buildInfo?.channel) throw new Error('组件发行信息无效');
  const manager = new RuntimeComponentManager({
    catalogBytes: await fs.readFile(path.join(options.bundledResourceRoot, anchor.catalogPath)),
    expectedCatalogSha256: anchor.catalogSha256, bundledResourceRoot: options.bundledResourceRoot,
    appDataDir: options.appDataDir, onChange: options.onChange, fetch: options.fetch
  });
  if (manager.catalog.sourceCommit !== anchor.sourceCommit) throw new Error('组件与固定发行版本不匹配');
  await manager.initializeBase();
  return manager;
}

/** 可选电脑工具失败时先撤销旧连接，普通 AI 仍可继续；撤销失败必须明确阻断。 */
export async function prepareOptionalComputerUse(options: {
  ensure(): Promise<unknown>; prepare(): Promise<{ enabled: boolean; state: string }>;
  revoke(): Promise<void>; report(): void;
}): Promise<void> {
  let ready = false;
  try { await options.ensure(); const status = await options.prepare(); ready = status.enabled && status.state !== 'error'; }
  catch { /* 组件管理器和电脑操作对象分别保留其真实失败状态。 */ }
  if (!ready) { await options.revoke(); options.report(); }
}

export async function dispatchRuntimeComponentRequest(manager: RuntimeComponentManager | undefined, input: unknown, prepareComputerUse: () => Promise<void>): Promise<unknown> {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('组件请求无效');
  const request = input as Record<string, unknown>;
  if (!manager || request.type !== 'runtime-component-request' || typeof request.id !== 'string' || !/^[a-f0-9-]{36}$/.test(request.id) ||
      Object.keys(request).some(key => !['type', 'id', 'action', 'component'].includes(key))) throw new Error('组件请求无效');
  if (request.action === 'status' && request.component === undefined) return manager.status();
  if (request.action === 'computer-use' && request.component === undefined) { await prepareComputerUse(); return null; }
  if (typeof request.component !== 'string' || !RUNTIME_COMPONENT_IDS.includes(request.component as RuntimeComponentId)) throw new Error('未知组件');
  if (request.action === 'prepare') return manager.prepare(request.component as RuntimeComponentId);
  if (request.action === 'ensure') return manager.ensure(request.component as RuntimeComponentId);
  throw new Error('组件操作无效');
}
