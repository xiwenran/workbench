import test from "node:test";
import assert from "node:assert/strict";

import {
  createDraftImageProviderId,
  createDraftProviderId,
  formatLanguageLabel
} from "./studio-copy.js";

test("formatLanguageLabel maps locale codes to plain Chinese labels", () => {
  assert.equal(formatLanguageLabel("zh-CN"), "中文");
  assert.equal(formatLanguageLabel("en-US"), "英文");
  assert.equal(formatLanguageLabel("ja-JP"), "ja-JP");
});

test("draft provider ids use stable prefixes without hardcoded provider-1", () => {
  const providerId = createDraftProviderId();
  const imageProviderId = createDraftImageProviderId();

  assert.match(providerId, /^provider-/);
  assert.match(imageProviderId, /^image-provider-/);
  assert.notEqual(providerId, "provider-1");
  assert.notEqual(imageProviderId, "image-provider-1");
});
