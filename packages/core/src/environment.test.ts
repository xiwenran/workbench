import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";

import { inspectEnvironment } from "./environment.js";

test("inspectEnvironment reports tool and provider readiness", async () => {
  const snapshot = await inspectEnvironment({
    candidates: {
      bun: ["/missing/bun"],
      node: ["/opt/homebrew/bin/node"],
      chrome: [
        "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
        "/Applications/Chromium.app/Contents/MacOS/Chromium"
      ]
    },
    providers: [
      { id: "openai-compatible", kind: "openai-compatible", hasCredential: true },
      { id: "anthropic", kind: "anthropic", hasCredential: false }
    ],
    imageProviders: [
      { id: "openai-images", kind: "openai-images", hasCredential: true }
    ]
  });

  assert.equal(snapshot.tools.node.installed, true);
  assert.equal(snapshot.tools.bun.installed, false);
  assert.equal(typeof snapshot.tools.chrome.path, "string");
  assert.equal(snapshot.providers.readyCount, 1);
  assert.equal(snapshot.imageProviders.readyCount, 1);
  assert.equal(snapshot.overall.readyForOnboarding, true);
  assert.equal(path.isAbsolute(snapshot.tools.node.path ?? ""), true);
});

test("inspectEnvironment does not require bun when node is installed", async () => {
  const snapshot = await inspectEnvironment({
    candidates: {
      bun: ["/missing/bun"],
      node: ["/opt/homebrew/bin/node"],
      chrome: ["/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"]
    },
    providers: [{ id: "gemini", kind: "gemini", hasCredential: true }],
    imageProviders: [{ id: "visual-gemini", kind: "google-images", hasCredential: true }]
  });

  assert.equal(snapshot.tools.bun.installed, false);
  assert.equal(snapshot.tools.node.installed, true);
  assert.equal(snapshot.overall.readyForOnboarding, true);
});
