declare module "markdown-it" {
  export default class MarkdownIt {
    constructor(options?: Record<string, unknown>);
    disable(rules: string | string[]): this;
    validateLink: (url: string) => boolean;
    renderer: {
      rules: Record<string, (tokens: MarkdownToken[], index: number, options: unknown, env: { fileLinks?: boolean }, self: { renderToken(tokens: unknown[], index: number, options: unknown): string }) => string>;
    };
    render(markdown: string, env?: { fileLinks?: boolean }): string;
    utils: { escapeHtml(value: string): string };
  }
}
interface MarkdownToken { type: string; content: string; info: string; children?: MarkdownToken[]; attrSet(name: string, value: string): void; attrGet(name: string): string | null }
