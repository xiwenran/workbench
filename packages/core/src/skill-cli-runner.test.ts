import test from "node:test";
import assert from "node:assert/strict";
import { shellQuote, joinCommand } from "./skill-cli-runner.js";

test("本地命令引用保持空格、引号和元字符为单个参数", () => {
  assert.equal(shellQuote("a b"), "'a b'");
  assert.equal(shellQuote("a'\n$(echo injected)"), "'a'\\''\n$(echo injected)'");
  assert.equal(shellQuote("a\0b"), "'ab'");
  assert.equal(joinCommand("/usr/bin/sips", ["-Z", "1200", "a b.png"]), "'/usr/bin/sips' '-Z' '1200' 'a b.png'");
});
