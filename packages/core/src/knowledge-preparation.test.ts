import assert from "node:assert/strict";
import test from "node:test";
import { preparationConfig } from "./knowledge-preparation.js";

test("关闭精确声明MCP/plugin且保留Echo hooks，无法判断元数据时拒绝", () => {
  const config = preparationConfig({ mcp_servers: { "fixture.name": {} }, plugins: { "fixture@market": {} } });
  assert.equal(config['mcp_servers."fixture.name".enabled'], false);
  assert.equal(config['plugins."fixture@market".enabled'], false);
  assert.equal(config["features.image_generation"], false);
  assert.equal(config["features.hooks"], undefined);
  assert.equal(config["features.codex_hooks"], undefined);
  assert.throws(() => preparationConfig({ plugins: [] }), /工具边界/);
});
