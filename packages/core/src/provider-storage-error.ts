/** Fixed public errors only: native exception messages never cross IPC or HTTP. */
export const storageMessages = {
  STORAGE_MIGRATION_REQUIRED: '旧登录信息需要迁移到本机保存，请在设置中确认迁移，或重新登录、填写密钥。',
  STORAGE_UNAVAILABLE: '系统安全存储暂不可用，请解锁钥匙串后重试。',
  STORAGE_ACCESS_DENIED: '系统未允许访问钥匙串，请在系统授权窗口中允许工作台访问后重试。',
  STORAGE_DECRYPT_FAILED: '已保存的凭据无法解密。请先确认钥匙串已解锁并允许访问，再重试；仍失败时重新保存凭据。',
  STORAGE_INVALID_DATA: '已保存的凭据格式异常，请重新配置。',
  STORAGE_READ_FAILED: '凭据文件读取失败，请检查工作台私有目录的访问权限。',
  STORAGE_WRITE_FAILED: '凭据保存失败，请检查工作台私有目录的访问权限。',
  STORAGE_TIMEOUT: '凭据操作超时，请重试。',
  STORAGE_FAILED: '凭据操作失败，请重试。'
} as const;
export type ProviderStorageCode = keyof typeof storageMessages;
export function storageCode(value: unknown): ProviderStorageCode {
  return typeof value === 'string' && Object.hasOwn(storageMessages, value) ? value as ProviderStorageCode : 'STORAGE_FAILED';
}
export class ProviderStorageError extends Error {
  readonly code: ProviderStorageCode;
  constructor(code: unknown) { const safe = storageCode(code); super(storageMessages[safe]); this.code = safe; }
}
export function storageError(error: unknown): ProviderStorageError {
  return new ProviderStorageError(error && typeof error === 'object' && 'code' in error ? error.code : undefined);
}
