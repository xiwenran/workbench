import assert from "node:assert/strict";
import test from "node:test";
import { preparationConfig, ingestInstructions, preparationInstructions, CAPTURE_SUGGESTION_TOOL, captureRecordSuggestion, KNOWLEDGE_CURRENT_READ_TOOL, KNOWLEDGE_MAINTENANCE_TOOLS } from "./knowledge-preparation.js";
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

test("capture AI建议schema与原流程说明只在能力登记后可用，参数不含路径正文来源", () => {
  assert.deepEqual(Object.keys(CAPTURE_SUGGESTION_TOOL.inputSchema.properties).sort(), ["concepts", "planCategory", "recordType", "title"]);
  const input = { recordType: "plan", title: "完整方案", planCategory: "engineering_project", concepts: [{ name: "结构化建议", reason: "保留人工确认" }] };
  assert.deepEqual(captureRecordSuggestion(input), input);
  assert.throws(() => captureRecordSuggestion({ ...input, path: "目标.md" }), /只接受/);
  const binding = { captureSuggestionTools: 1, rule: { path: "fixture-skill", sha256: "a".repeat(64) }, companion: { path: "fixture-writing", sha256: "b".repeat(64), bytes: 1 } } as import("./conversation-types.js").KnowledgePreparationBinding;
  assert.match(preparationInstructions(binding, "原规则", "写作规则"), /suggest_capture_record/);
  assert.doesNotMatch(preparationInstructions({ ...binding, captureSuggestionTools: undefined }, "原规则", "写作规则"), /suggest_capture_record/);
});

test("capture 当前读取说明只随能力登记，默认current与互斥选择，无unknown全文回退", () => {
  assert.deepEqual(Object.keys(KNOWLEDGE_CURRENT_READ_TOOL.inputSchema.properties).sort(), ["path", "roadmap", "section", "zone"]);
  const binding = { currentReadTools: 1, rule: { path: "fixture-skill", sha256: "a".repeat(64) }, companion: { path: "fixture-writing", sha256: "b".repeat(64), bytes: 1 } } as import("./conversation-types.js").KnowledgePreparationBinding;
  const instructions = preparationInstructions(binding, "规则", "写作");
  assert.match(instructions, /优先调用 knowledge_read_current/); assert.match(instructions, /默认读取current/); assert.match(instructions, /zone、section、roadmap:true三选一/); assert.match(instructions, /不改为全文读取/);
  assert.doesNotMatch(preparationInstructions({ ...binding, currentReadTools: undefined }, "规则", "写作"), /knowledge_read_current/);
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

 test("个人资料准备工具只声明项目表格维护", () => {
  const tool = KNOWLEDGE_MAINTENANCE_TOOLS.find(tool => tool.name === "prepare_knowledge_maintenance")!;
  assert.doesNotMatch(JSON.stringify(tool), /task_move|itemId|checked/);
  assert.match(JSON.stringify(tool), /table_update/);
});
