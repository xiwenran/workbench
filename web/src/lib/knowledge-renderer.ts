import MarkdownIt from 'markdown-it';

const escape = (s: string) => s.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));
/** 将库内相对引用归一到根目录；外部地址和越界引用由调用方单独处理。 */
export function knowledgeRelativePath(document: string, reference: string): string | null {
  if (!reference || /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(reference) || reference.includes('\\') || reference.includes('\0')) return null;
  let decoded: string;
  try { decoded = decodeURIComponent(reference.split('#')[0]!); } catch { return null; }
  if (decoded.startsWith('/')) return null;
  const parts = document.split('/').slice(0, -1);
  for (const p of decoded.split('/')) {
    if (!p || p === '.') continue;
    if (p === '..') { if (!parts.length) return null; parts.pop(); }
    else parts.push(p);
  }
  return parts.length ? parts.join('/') : null;
}

export function renderKnowledgeMarkdown(content: string, document: string, scopeKey?: string): { html: string; headings: { id: string; text: string; level: number }[] } {
  const md = new MarkdownIt({ html: false, linkify: false, breaks: false });
  const headings: { id: string; text: string; level: number }[] = [];
  const assetUrl = (file: string) => `/api/knowledge/asset?path=${encodeURIComponent(file)}${scopeKey ? '&amp;scope=' + encodeURIComponent(scopeKey) : ''}`;
  const body = content.replace(/^\uFEFF?---\r?\n[\s\S]*?\r?\n(?:---|\.\.\.)(?:\r?\n|$)/, '');
  let n = 0;
  md.renderer.rules.heading_open = (tokens, i, options, env, renderer) => {
    const t = tokens[i]!; const id = 'knowledge-heading-' + (++n); t.attrSet('id', id);
    headings.push({ id, text: tokens[i + 1]?.content ?? '', level: Number((t as unknown as { tag: string }).tag.slice(1)) });
    return renderer.renderToken(tokens, i, options);
  };
  md.renderer.rules.image = (items: any[], i: number) => {
    const token = items[i], source = token.attrGet('src') ?? '', label = token.content || '文章图片';
    const relative = knowledgeRelativePath(document, source);
    if (!relative) return `<span class="knowledge-reader__image-unavailable">${escape(label)}（外部图片未自动加载）</span>`;
    return `<img loading="lazy" alt="${escape(label)}" src="${assetUrl(relative)}">`;
  };
  const openLink = md.renderer.rules.link_open ?? ((items, i, options, env, renderer) => renderer.renderToken(items, i, options));
  md.renderer.rules.link_open = (items, i, options, env, renderer) => {
    const token = items[i], href = token.attrGet('href') ?? '';
    if (!href.startsWith('#')) {
      const relative = knowledgeRelativePath(document, href);
      if (relative) { token.attrSet('data-knowledge-path', relative); token.attrSet('href', '#'); }
      else { token.attrSet('target', '_blank'); token.attrSet('rel', 'noopener noreferrer'); }
    }
    return openLink(items, i, options, env, renderer);
  };
  const text = md.renderer.rules.text ?? ((items: any[], i: number) => escape(items[i].content));
  md.renderer.rules.text = (items, i, options, env, renderer) => {
    const value: string = items[i].content;
    if (!value.includes('[[')) return text(items, i, options, env, renderer);
    let output = '', offset = 0;
    for (const match of value.matchAll(/(!?)\[\[([^\]\n]+)\]\]/g)) {
      output += escape(value.slice(offset, match.index));
      const [target, label] = match[2]!.split('|');
      if (match[1]) {
        const file = target!.startsWith(document.split('/')[0] + '/') ? target! : knowledgeRelativePath(document, target!);
        output += file && /\.(?:png|jpe?g|gif|webp)$/i.test(file) ? `<img loading="lazy" alt="${escape(target!)}" src="${assetUrl(file)}">` : `<span class="knowledge-reader__image-unavailable">${escape(target!)}（附件）</span>`;
      } else output += `<a href="#" data-knowledge-wiki="${escape(target!)}">${escape(label || target!)}</a>`;
      offset = match.index! + match[0].length;
    }
    return output + escape(value.slice(offset));
  };
  const html = md.render(body);
  return { html, headings };
}
