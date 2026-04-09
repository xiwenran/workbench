import { Readability } from "@mozilla/readability";
import { parseHTML } from "linkedom";
import MarkdownIt from "markdown-it";
import TurndownService from "turndown";
import { gfm } from "turndown-plugin-gfm";

interface NormalizeMarkdownInput {
  content: string;
  fallbackSlug: string;
}

function extractTitle(content: string) {
  const match = content.match(/^#{1,6}\s+(.+)$/m);
  return match?.[1]?.trim() ?? "Untitled";
}

function buildSummary(content: string) {
  const plain = content.replace(/^#+\s+/gm, "").replace(/\s+/g, " ").trim();
  return plain.slice(0, 80) || "New project content.";
}

function normalizeBodyHeading(content: string, title: string) {
  const trimmed = content.trim();

  if (!trimmed) {
    return `# ${title}`;
  }

  if (/^#{1,6}\s+/.test(trimmed)) {
    return trimmed.replace(/^#{1,6}\s+(.+)$/m, (_match, heading) => `# ${heading.trim()}`);
  }

  return `# ${title}\n\n${trimmed}`;
}

export function htmlToMarkdown(html: string) {
  const { document } = parseHTML(html);
  const article = new Readability(document).parse();
  const source = article?.content ?? html;
  const turndown = new TurndownService({
    headingStyle: "atx",
    bulletListMarker: "-"
  });
  turndown.use(gfm);
  return turndown.turndown(source).trim();
}

export function normalizeMarkdown(input: NormalizeMarkdownInput) {
  const title = extractTitle(input.content);
  const summary = buildSummary(input.content);
  const body = normalizeBodyHeading(input.content, title);

  return [
    "---",
    `title: ${title}`,
    `slug: ${input.fallbackSlug}`,
    `summary: ${summary}`,
    "---",
    "",
    body,
    ""
  ].join("\n");
}

export function markdownToHtml(markdown: string) {
  const md = new MarkdownIt({
    html: true,
    linkify: true,
    breaks: true
  });
  return md.render(stripFrontmatter(markdown));
}

export function stripFrontmatter(markdown: string) {
  return markdown.replace(/^---\n[\s\S]*?\n---\n?/m, "").trim();
}
