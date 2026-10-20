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

test("macOS 默认识别已安装的 Chrome", { skip: process.platform !== "darwin" }, async () => {
  const snapshot = await inspectEnvironment();
  assert.equal(snapshot.tools.chrome.installed, true);
  assert.match(snapshot.tools.chrome.path ?? "", /Google Chrome\.app\/Contents\/MacOS\/Google Chrome$/);
});

test("打包环境实际启动托管 Node，缺少 PATH node 时仍按版本探针就绪，失败不回退开发候选", async () => {
  const prior = { CONTENT_WORKBENCH_PACKAGED: process.env["CONTENT_WORKBENCH_PACKAGED"], CONTENT_WORKBENCH_NODE_PATH: process.env["CONTENT_WORKBENCH_NODE_PATH"], PATH: process.env["PATH"] };
  try {
    process.env["CONTENT_WORKBENCH_PACKAGED"] = "1";
    process.env["CONTENT_WORKBENCH_NODE_PATH"] = process.execPath;
    process.env["PATH"] = "/no-system-runtime";
    const installed = await inspectEnvironment();
    assert.equal(installed.tools.node.installed, true);
    assert.equal(installed.tools.node.path, process.execPath);
    process.env["CONTENT_WORKBENCH_NODE_PATH"] = "/missing-managed-runtime";
    const missing = await inspectEnvironment({ candidates: { node: [process.execPath] } });
    assert.equal(missing.tools.node.installed, false);
    assert.equal(missing.tools.node.path, undefined);
    delete process.env["CONTENT_WORKBENCH_NODE_PATH"];
    assert.equal((await inspectEnvironment({ candidates: { node: [process.execPath] } })).tools.node.installed, false);
  } finally {
    for (const [key, value] of Object.entries(prior)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
});
