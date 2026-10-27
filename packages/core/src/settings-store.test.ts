import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { SettingsStore } from "./settings-store.js";

test('SettingsStore 按实际文件路径跨实例串行更新，失败不阻塞后续更新', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'settings-shared-queue-'));
  const a = new SettingsStore({ appDataDir: root }), b = new SettingsStore({ appDataDir: path.join(root, '.') });
  let entered!: () => void, release!: () => void;
  const inside = new Promise<void>(resolve => { entered = resolve; }), gate = new Promise<void>(resolve => { release = resolve; });
  const one = a.update(async current => { entered(); await gate; return { ...current, workspaceName: 'first' }; });
  await inside;
  let observed = false;
  const two = b.update(current => { observed = true; assert.equal(current.workspaceName, 'first'); return { ...current, autoPublish: true }; });
  assert.equal(observed, false); release(); await Promise.all([one, two]);
  assert.equal((await a.load()).workspaceName, 'first'); assert.equal((await a.load()).autoPublish, true);
  await assert.rejects(a.update(() => { throw new Error('fixture rejection'); }));
  await b.update(current => ({ ...current, workspaceName: 'after failure' }));
  assert.equal((await a.load()).workspaceName, 'after failure');
});

test("SettingsStore persists provider setup and extension endpoints", async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "cw-settings-"));
  const store = new SettingsStore({ appDataDir: tempRoot });

  await store.save({
    projectRoot: "/tmp/projects",
    providers: [
      {
        id: "primary-openai",
        kind: "openai-compatible",
        label: "Primary OpenAI",
        endpoint: "https://api.example.com/v1",
        apiKey: "secret"
      }
    ],
    imageProviders: [
      {
        id: "visual-openai",
        kind: "openai-images",
        label: "Visual OpenAI",
        endpoint: "https://api.example.com/v1",
        apiKey: "image-secret",
        model: "gpt-image-1"
      }
    ],
    extensions: [
      {
        url: "http://localhost:4100"
      }
    ]
  });

  const saved = await store.load();
  assert.equal(saved.projectRoot, "/tmp/projects");
  assert.equal(saved.providers[0]?.label, "Primary OpenAI");
  assert.equal(saved.imageProviders[0]?.label, "Visual OpenAI");
  assert.equal(saved.extensions[0]?.url, "http://localhost:4100");
});

test("SettingsStore persists google image provider config", async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "cw-settings-"));
  const store = new SettingsStore({ appDataDir: tempRoot });

  await store.save({
    projectRoot: "/tmp/projects",
    providers: [],
    imageProviders: [
      {
        id: "visual-gemini",
        kind: "google-images",
        label: "Visual Gemini",
        endpoint: "https://generativelanguage.googleapis.com/v1beta",
        apiKey: "google-secret",
        model: "gemini-3-pro-image-preview"
      }
    ],
    extensions: []
  });

  const saved = await store.load();
  assert.equal(saved.imageProviders[0]?.kind, "google-images");
  assert.equal(saved.imageProviders[0]?.model, "gemini-3-pro-image-preview");
});

test("SettingsStore defaults fresh installations to local Codex imaging", async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "cw-settings-"));
  const saved = await new SettingsStore({ appDataDir: tempRoot }).load();
  assert.equal(saved.imageProviders[0]?.kind, "codex-cli");
  assert.equal(saved.defaultImageProviderId, saved.imageProviders[0]?.id);
});

test("SettingsStore keeps selected provider, legacy connections, and preset preferences", async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "cw-settings-"));
  const store = new SettingsStore({ appDataDir: tempRoot });
  await store.save({
    projectRoot: "/tmp/projects",
    providers: [],
    imageProviders: [
      { id: "old-google", kind: "google-images", label: "原有连接", apiKey: "fixture-google-key" },
      { id: "my-api", kind: "openai-images", label: "备用 API", endpoint: "https://example.invalid/v1", apiKey: "fixture-api-key" }
    ],
    defaultImageProviderId: "my-api",
    visualPresetPrefs: {
      "baoyu-cover-image": {
        hiddenBuiltinIds: ["minimal"],
        customPresets: [{ id: "custom-one", label: "我的封面", dimensions: { style: "warm" } }]
      }
    },
    extensions: [],
    skillsRepoUrl: "https://example.invalid/skills",
    autoPublish: true
  });
  const saved = await store.load();
  assert.equal(saved.defaultImageProviderId, "my-api");
  assert.equal(saved.imageProviders[0]?.kind, "google-images");
  assert.equal(saved.imageProviders[0]?.apiKey, "fixture-google-key");
  assert.equal(saved.visualPresetPrefs?.["baoyu-cover-image"]?.customPresets[0]?.label, "我的封面");
  assert.equal(saved.skillsRepoUrl, "https://example.invalid/skills");
  assert.equal(saved.autoPublish, true);
});
