const reserved = new Set<string>();
/** 所有宿主知识页写入共用；调用方传入已解析的规范目标路径。 */
export function reserveKnowledgeTargets(paths: string[]): (() => void) | null {
  const keys = [...new Set(paths)];
  if (keys.some(key => reserved.has(key))) return null;
  for (const key of keys) reserved.add(key);
  let released = false;
  return () => { if (released) return; released = true; for (const key of keys) reserved.delete(key); };
}
