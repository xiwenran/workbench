import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test, { mock } from "node:test";

import { resolveCodexBin } from "./codex-cli-provider.js";

const fixtureRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../tests/fixtures/codex-cli");
const broken = path.join(fixtureRoot, "broken-path", "codex");
const working = path.join(fixtureRoot, "home", ".local", "bin", "codex");

test("skips a broken PATH launcher after --version fails and uses a working local Codex CLI", () => {
  const previous = { PATH: process.env.PATH, CODEX_CLI_PATH: process.env.CODEX_CLI_PATH };
  try {
    process.env.PATH = `${path.dirname(broken)}:/usr/bin:/bin`;
    mock.method(os, "homedir", () => path.join(fixtureRoot, "home"));
    delete process.env.CODEX_CLI_PATH;
    assert.equal(resolveCodexBin(), working);
  } finally {
    mock.restoreAll();
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test("does not silently replace an invalid explicit CODEX_CLI_PATH", () => {
  const previous = process.env.CODEX_CLI_PATH;
  try {
    process.env.CODEX_CLI_PATH = broken;
    assert.throws(() => resolveCodexBin(), /CODEX_CLI_PATH 指向的 Codex CLI 无法启动/);
  } finally {
    if (previous === undefined) delete process.env.CODEX_CLI_PATH;
    else process.env.CODEX_CLI_PATH = previous;
  }
});
