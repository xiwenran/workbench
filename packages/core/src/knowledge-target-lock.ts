const reserved = new Map<string, object>();
const leases = new WeakSet<object>();
/** 宿主私有能力：不序列化，不接受 HTTP 请求传入的对象。 */
export type KnowledgeTargetLease = object;
export function leaseKnowledgeTargets(paths: string[]): { lease: KnowledgeTargetLease; release: () => void } | null {
  const lease = Object.freeze({}); const release = acquire(paths, lease);
  if (!release) return null;
  leases.add(lease);
  return { lease, release: () => { leases.delete(lease); release(); } };
}
/** 所有宿主知识页写入共用；调用方传入已解析的规范目标路径。 */
export function reserveKnowledgeTargets(paths: string[], lease?: KnowledgeTargetLease): (() => void) | null {
  const keys = [...new Set(paths)];
  if (lease) return leases.has(lease) && keys.every(key => reserved.get(key) === lease) ? () => {} : null;
  return acquire(keys, Object.freeze({}));
}
function acquire(paths: string[], owner: object): (() => void) | null {
  const keys = [...new Set(paths)];
  if (keys.some(key => reserved.has(key))) return null;
  for (const key of keys) reserved.set(key, owner);
  let released = false;
  return () => { if (released) return; released = true; for (const key of keys) if (reserved.get(key) === owner) reserved.delete(key); };
}
