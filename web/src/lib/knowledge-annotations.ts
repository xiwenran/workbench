import type { KnowledgeAnnotation } from './knowledge-api.js';

/** 原位置先核对；正文变化后仅接受带上下文的唯一匹配。 */
export function annotationRange(text: string, item: Pick<KnowledgeAnnotation, 'text' | 'start' | 'end' | 'prefix' | 'suffix'>, sourceUnchanged = true): { start: number; end: number } | null {
  const matches = (start: number) => text.slice(start, start + item.text.length) === item.text &&
    (!item.prefix || text.slice(Math.max(0, start - item.prefix.length), start) === item.prefix) &&
    (!item.suffix || text.slice(start + item.text.length, start + item.text.length + item.suffix.length) === item.suffix);
  if (sourceUnchanged && item.end - item.start === item.text.length && matches(item.start)) return { start: item.start, end: item.end };
  const candidates: number[] = [];
  for (let at = text.indexOf(item.text); at >= 0 && item.text; at = text.indexOf(item.text, at + 1)) {
    if (matches(at)) candidates.push(at);
    if (candidates.length > 1) return null;
  }
  return candidates.length === 1 ? { start: candidates[0]!, end: candidates[0]! + item.text.length } : null;
}

export function paintAnnotations(root: HTMLElement, items: KnowledgeAnnotation[], sourceSha256: string): string[] {
  const text = root.textContent ?? '', missing: string[] = [];
  const ranges = items.map(item => ({ item, range: annotationRange(text, item, item.sourceSha256 === sourceSha256) }));
  for (const { item, range } of ranges) {
    if (!range) { missing.push(item.id); continue; }
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    const nodes: { node: Text; start: number; end: number }[] = []; let offset = 0;
    while (walker.nextNode()) { const node = walker.currentNode as Text; nodes.push({ node, start: offset, end: offset + node.length }); offset += node.length; }
    // 每个文本节点单独包裹，保留链接、表格与段落结构。
    for (const entry of nodes.reverse()) {
      const start = Math.max(range.start, entry.start) - entry.start, end = Math.min(range.end, entry.end) - entry.start;
      if (end <= start) continue;
      const part = document.createRange(); part.setStart(entry.node, start); part.setEnd(entry.node, end);
      const mark = document.createElement('mark'); mark.className = `knowledge-mark knowledge-mark--${item.color}`;
      mark.dataset.annotation = item.id; mark.title = item.note || '荧光笔标注'; part.surroundContents(mark);
    }
  }
  return missing;
}
