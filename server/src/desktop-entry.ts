import { startLocalService } from "./local-service.js";
import { localServiceOptionsFromEnvironment } from "./service-options.js";
import { ProviderStorageError } from '../../packages/core/src/provider-storage-error.js';
import { randomUUID } from 'node:crypto';
import type { IntegrationRuntimePurpose, IntegrationRuntimeSecrets } from '../../packages/core/src/integration-settings.js';
import type { ComputerUseMcpConnection } from '../../packages/core/src/computer-use-types.js';
import { createRuntimeComponentClient } from './runtime-component-client.js';

interface ParentPort {
  postMessage(message: unknown): void;
  on(event: "message", listener: (event: { data: unknown }) => void): void;
  on(event: "close", listener: () => void): void;
}

const parentPort = (process as NodeJS.Process & { parentPort?: ParentPort }).parentPort;
if (!parentPort) throw new Error("桌面服务必须由宿主启动");
let service: Awaited<ReturnType<typeof startLocalService>> | undefined;
let startup: Promise<Awaited<ReturnType<typeof startLocalService>>> | undefined;
let stopping = false;
let runtimeComponents: Awaited<ReturnType<typeof createRuntimeComponentClient>>;
const vaultRequests = new Map<string,{resolve:(value:any)=>void;reject:(error:Error)=>void;timer:NodeJS.Timeout}>();
function vaultRequest(action:'read'|'write'|'has'|'remembered',key?:string|null,workbuddy=false,remember?:boolean):Promise<any>{const id=randomUUID();return new Promise((resolve,reject)=>{const timer=setTimeout(()=>{vaultRequests.delete(id);reject(new ProviderStorageError('STORAGE_TIMEOUT'));},10000);vaultRequests.set(id,{resolve,reject,timer});parentPort!.postMessage({type:workbuddy?'workbuddy-secret':'ai-provider-secret',id,action,...(action==='write'?{key,remember}:{})});});}
function integrationRequest(action: "available" | "has" | "write", name?: string, key?: string | null, remember?: boolean, purpose?: IntegrationRuntimePurpose): Promise<any> {
  const id = randomUUID();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { vaultRequests.delete(id); reject(new ProviderStorageError("STORAGE_TIMEOUT")); }, 10000);
    vaultRequests.set(id, { resolve, reject, timer });
    parentPort!.postMessage({ type: "integration-secret", id, action, name, ...(action === "available" ? { purpose } : {}), ...(action === "write" ? { key, remember } : {}) });
  });
}
function runtimeCredentialsRequest<P extends IntegrationRuntimePurpose>(purpose: P): Promise<IntegrationRuntimeSecrets[P]> {
  const id = randomUUID();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { vaultRequests.delete(id); reject(new ProviderStorageError("STORAGE_TIMEOUT")); }, 10000);
    vaultRequests.set(id, { resolve, reject, timer });
    parentPort!.postMessage({ type: "integration-runtime-credentials", id, purpose });
  });
}
async function stop() {
  if (stopping) return;
  stopping = true;
  runtimeComponents?.close();
  try {
    const running = await startup;
    await running?.stop();
    parentPort!.postMessage({ type: "stopped" });
    process.exit(0);
  } catch (error) {
    parentPort!.postMessage({ type: "error", message: error instanceof Error ? error.message : String(error) });
    process.exit(1);
  }
}
try {
  runtimeComponents = await createRuntimeComponentClient(process.env, message => parentPort.postMessage(message));
  parentPort.on("message", ({ data }) => {
    if (runtimeComponents?.receive(data)) return;
    if (data && typeof data === "object" && "type" in data && data.type === "computer-use-configure") {
      const input = data as { id?: unknown; connection?: ComputerUseMcpConnection | null };
      if (typeof input.id !== "string" || !/^[a-f0-9-]{36}$/.test(input.id)) return;
      const id = input.id;
      void Promise.resolve().then(async () => {
        const running = await startup;
        if (!running || stopping || input.connection === undefined) throw new Error("工作台本地服务尚未就绪");
        await running.configureComputerUse(input.connection);
        parentPort.postMessage({ type: "computer-use-configure-result", id });
      }).catch(error => parentPort.postMessage({ type: "computer-use-configure-result", id, error: error instanceof Error ? error.message : String(error) }));
      return;
    }
    if(data && typeof data==='object' && 'type' in data && (data.type==='ai-provider-secret-result' || data.type==='integration-secret-result' || data.type==='integration-runtime-credentials-result')){
      const result=data as {id?:unknown;error?:unknown;errorCode?:unknown;value?:unknown};const pending=typeof result.id==='string'?vaultRequests.get(result.id):undefined;
      if(pending){clearTimeout(pending.timer);vaultRequests.delete(result.id as string);result.error?pending.reject(new ProviderStorageError(result.errorCode)):pending.resolve(result.value);}
      return;
    }
    if (data && typeof data === "object" && "type" in data && data.type === "stop") void stop();
  });
  parentPort.on("close", () => { void stop(); });
  process.once("SIGINT", () => { void stop(); });
  process.once("SIGTERM", () => { void stop(); });
  process.once("disconnect", () => { void stop(); });
  startup = startLocalService({
    ...localServiceOptionsFromEnvironment(),
    performance: event => {
      try {
        parentPort.postMessage({
          type: "performance", action: event.action, id: event.id, role: event.role,
          pid: event.pid, spawned: event.spawned, status: event.status
        });
      } catch { /* Diagnostics never interrupt the service. */ }
    },
    runtimeComponents: runtimeComponents?.host,
    workbuddyVault: {
      read: () => vaultRequest('read', undefined, true),
      has: () => vaultRequest('has', undefined, true),
      remembered: () => vaultRequest('remembered', undefined, true),
      write: (key, remember) => vaultRequest('write', key, true, remember)
    },
    providerVault: {
      read: () => vaultRequest('read'), has: () => vaultRequest('has'),
      write: (key, remember) => vaultRequest('write', key, false, remember)
    },
    integrationVault: {
      available: purpose => integrationRequest("available", undefined, undefined, undefined, purpose),
      has: name => integrationRequest("has", name),
      write: (name, key, remember) => integrationRequest("write", name, key, remember),
      readRuntime: runtimeCredentialsRequest
    }
  });
  service = await startup;
  if (!stopping) parentPort.postMessage({ type: "ready", origin: service.origin, sessionToken: service.sessionToken });
} catch (error) {
  parentPort.postMessage({ type: "error", message: error instanceof Error ? error.message : String(error) });
  process.exit(1);
}
