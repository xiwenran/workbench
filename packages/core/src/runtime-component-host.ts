import type { RuntimeComponentCatalog, RuntimeComponentId, RuntimeComponentSnapshot, RuntimeComponentsSnapshot, VerifiedRuntimeComponent } from './runtime-component-types.js';

/** 桌面主进程持有下载与信任根，服务只消费固定组件和已验证结果。 */
export interface RuntimeComponentHost {
  mode: 'light';
  resourceRoot: string;
  catalog: RuntimeComponentCatalog;
  binding(id: RuntimeComponentId, key: string): string;
  status(): Promise<RuntimeComponentsSnapshot>;
  prepare(id: RuntimeComponentId): Promise<RuntimeComponentSnapshot>;
  ensure(id: RuntimeComponentId): Promise<VerifiedRuntimeComponent>;
  prepareComputerUse(): Promise<void>;
}
