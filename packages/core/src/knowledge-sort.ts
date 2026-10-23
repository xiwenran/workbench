import type { KnowledgeEntry } from './knowledge-library.js';

export type KnowledgeSort = 'name' | 'modified';
const collator = new Intl.Collator('zh-CN', { numeric: true, sensitivity: 'base' });

export function sortKnowledgeEntries(entries: readonly KnowledgeEntry[], order: KnowledgeSort = 'name'): KnowledgeEntry[] {
  return [...entries].sort((a, b) => {
    if (a.type !== b.type) return a.type === 'directory' ? -1 : 1;
    if (order === 'modified' && a.type === 'file') {
      const delta = (Date.parse(b.modifiedAt ?? '') || 0) - (Date.parse(a.modifiedAt ?? '') || 0);
      if (delta) return delta;
    }
    return collator.compare(a.name, b.name) || a.path.localeCompare(b.path);
  });
}
