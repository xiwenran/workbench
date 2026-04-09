declare module "markdown-it" {
  export default class MarkdownIt {
    constructor(options?: Record<string, unknown>);
    render(markdown: string): string;
  }
}

declare module "turndown" {
  export default class TurndownService {
    constructor(options?: Record<string, unknown>);
    use(plugin: unknown): void;
    turndown(input: string): string;
  }
}

declare module "turndown-plugin-gfm" {
  export const gfm: unknown;
}
