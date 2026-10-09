import assert from "node:assert/strict";
import test from "node:test";
import { preparationConfig, ingestInstructions } from "./knowledge-preparation.js";
import { KnowledgeIngestService } from "./knowledge-ingest-service.js";
import type { KnowledgeIngestContext, KnowledgeIngestStoredRun, KnowledgeIngestSuggestion } from "./knowledge-ingest-types.js";

test("关闭精确声明MCP/plugin且保留Echo hooks，无法判断元数据时拒绝", () => {
  const config = preparationConfig({ mcp_servers: { "fixture.name": {} }, plugins: { "fixture@market": {} } });
  assert.equal(config['mcp_servers."fixture.name".enabled'], false);
  assert.equal(config['plugins."fixture@market".enabled'], false);
  assert.equal(config["features.image_generation"], false);
  assert.equal(config["features.hooks"], undefined);
  assert.equal(config["features.codex_hooks"], undefined);
  assert.throws(() => preparationConfig({ plugins: [] }), /工具边界/);
});

test("宿主建议prompt合同直接通过核心parsePlan，输入与输出使用同一inboxSha256字段", () => {
  const context: KnowledgeIngestContext = {
    binding: { runId: "contract-run", projectId: "contract-project" },
    connection: { root: "/tmp/contract-vault", allowedDirectories: ["收件箱"], enabled: true, readonly: true },
    inboxPath: "收件箱/合同.md", inboxSha256: "a".repeat(64),
    entries: [{ id: "entry-1", title: "合同条目", body: "临时提醒", url: null, startLine: 1, endLine: 2, sha256: "b".repeat(64) }], references: []
  };
  const prompt = ingestInstructions(context);
  const supplied = JSON.parse(prompt.split("\n\n").at(-1)!);
  // 从宿主实际输出合同提取示例，替换类型占位值；不另写一份字段清单。
  const declared = prompt.split("其他文字：")[1]!.split("。runId")[0]!;
  const example = JSON.parse(declared.replace(/string\|null/g, "null")
    .replace(/"create"\|"append"\|"link_only"\|"discard"/g, '"discard"')
    .replace(/:string/g, ':""'));
  for (const key of Object.keys(example)) if (key !== "decisions") example[key] = supplied[key];
  example.decisions[0].entryId = supplied.checkedEntries[0].entryId;
  example.decisions[0].reason = "临时提醒无需长期沉淀";
  const record = { run: { id: context.binding.runId, inboxSha256: context.inboxSha256, entries: context.entries, referencePaths: [] } } as unknown as KnowledgeIngestStoredRun;
  const parser = KnowledgeIngestService.prototype as unknown as { parsePlan(text: string, record: KnowledgeIngestStoredRun): KnowledgeIngestSuggestion[] };
  assert.deepEqual(parser.parsePlan(JSON.stringify(example), record), example.decisions);
  assert.equal(supplied.inboxSha256, context.inboxSha256);
  assert.doesNotMatch(prompt, /\binboxSha\b/);
});
