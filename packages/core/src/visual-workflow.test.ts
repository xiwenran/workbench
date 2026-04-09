import test from "node:test";
import assert from "node:assert/strict";

import { buildVisualPrompt } from "./visual-workflow.js";

test("buildVisualPrompt creates a cover prompt with article context", () => {
  const prompt = buildVisualPrompt({
    kind: "cover",
    title: "AI Weekly",
    summary: "A practical roundup of tools and workflows.",
    body: "Tooling, workflow, and publishing notes.",
    options: {
      mood: "bold"
    }
  });

  assert.match(prompt, /AI Weekly/);
  assert.match(prompt, /cover image/i);
  assert.match(prompt, /bold/i);
});

test("buildVisualPrompt creates an xhs storyboard prompt with slide count", () => {
  const prompt = buildVisualPrompt({
    kind: "xhs",
    title: "Content Engine",
    summary: "How to turn one post into many assets.",
    body: "Markdown to visuals pipeline.",
    options: {
      style: "notion",
      cardCount: 6
    }
  });

  assert.match(prompt, /6-card/i);
  assert.match(prompt, /notion/i);
  assert.match(prompt, /xiaohongshu/i);
});
