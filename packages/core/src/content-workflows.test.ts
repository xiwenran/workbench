import test from "node:test";
import assert from "node:assert/strict";

import { htmlToMarkdown, normalizeMarkdown } from "./content-workflows.js";

test("htmlToMarkdown extracts article content from HTML", () => {
  const markdown = htmlToMarkdown(`
    <html>
      <body>
        <article>
          <h1>Readable Title</h1>
          <p>This is the lead paragraph.</p>
          <ul><li>Point A</li><li>Point B</li></ul>
        </article>
      </body>
    </html>
  `);

  assert.match(markdown, /Readable Title/);
  assert.match(markdown, /Point A/);
  assert.doesNotMatch(markdown, /undefined/);
});

test("normalizeMarkdown ensures frontmatter and preserves body content", () => {
  const normalized = normalizeMarkdown({
    content: "# Hello World\n\nThis is a draft.",
    fallbackSlug: "hello-world"
  });

  assert.match(normalized, /^---/);
  assert.match(normalized, /title: Hello World/);
  assert.match(normalized, /slug: hello-world/);
  assert.match(normalized, /This is a draft\./);
});

test("normalizeMarkdown promotes the first heading to a canonical h1", () => {
  const normalized = normalizeMarkdown({
    content: "## Weekly Note\n\nHello workbench.",
    fallbackSlug: "weekly-note"
  });

  assert.match(normalized, /\n# Weekly Note\n/);
  assert.doesNotMatch(normalized, /\n## Weekly Note\n/);
});
