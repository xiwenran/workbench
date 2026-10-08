declare module "markdown-it" {
  export default class MarkdownIt {
    constructor(options?: Record<string, unknown>);
    disable(rules: string | string[]): this;
    validateLink: (url: string) => boolean;
    renderer: {
      rules: Record<string, (tokens: { attrSet(name: string, value: string): void }[], index: number, options: unknown, env: unknown, self: { renderToken(tokens: unknown[], index: number, options: unknown): string }) => string>;
    };
    render(markdown: string): string;
  }
}
