const guards = new Set<() => Promise<void>>();
export function registerKnowledgeConnectionGuard(guard: () => Promise<void>) { guards.add(guard); return () => { guards.delete(guard); }; }
export async function beforeKnowledgeConnectionChange() { for (const guard of [...guards]) await guard(); }
