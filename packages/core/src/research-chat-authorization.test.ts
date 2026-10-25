import assert from "node:assert/strict";
import test from "node:test";
import { ResearchChatAuthorization } from "./research-chat-authorization.js";
import type { ConversationTurnInput } from "./conversation-types.js";
const operation = { threadId: "chat", turnId: "turn", cwd: "/project", projectId: "p", operation: "start_collection", args: { input: "https://example.com", source: "link" }, connectionNonce: "connection" };
const input = (text: string): ConversationTurnInput => ({ text, composerSource: { text, userRanges: [{ start: 0, end: text.length }] } });
const noop = () => {};
function begin(auth: ResearchChatAuthorization, value: ConversationTurnInput, cwd = operation.cwd, threadId = operation.threadId) {
  auth.beginTurn(threadId, cwd, "p", value, "connection", noop); auth.bindTurn(threadId, "turn");
}
function pending(auth: ResearchChatAuthorization) { begin(auth, input("看看链接")); assert.throws(() => auth.consume(operation, noop), /需要确认本次/); auth.endTurn("chat", "turn"); }
test("准确对象的自然语言确认仅执行一次，参数和会话不能替换", () => {
  const auth = new ResearchChatAuthorization(); pending(auth); begin(auth, input("可以，继续这次操作"));
  assert.throws(() => auth.consume({ ...operation, args: { ...operation.args, input: "https://other.com" } }, noop), /参数发生变化/);
  assert.throws(() => auth.consume({ ...operation, threadId: "other" }, noop), /本人输入来源/);
  auth.consume(operation, noop); assert.throws(() => auth.consume(operation, noop), /已使用/);
});
test("取消、模糊回复、引用、预填及旧boolean不能授权", () => {
  for (const value of [input("不同意，继续这次操作"), input("取消"), input("看看吧"), input("允许这次登记这个账号"), input("引用：同意"), { text: "同意", composerText: "同意" }, { text: "同意", composerSource: { text: "同意", userRanges: [] } }, { text: "检查", researchActionApproval: true } as never]) {
    const auth = new ResearchChatAuthorization(); pending(auth); begin(auth, value); assert.throws(() => auth.consume(operation, noop), /需要确认本次/);
  }
});
test("无可见对象的同意不授权，连接和目录变化使确认失效", () => {
  const fresh = new ResearchChatAuthorization(); begin(fresh, input("同意")); assert.throws(() => fresh.consume(operation, noop), /需要确认本次/);
  const auth = new ResearchChatAuthorization(); pending(auth); auth.clear(); begin(auth, input("同意")); assert.throws(() => auth.consume(operation, noop), /需要确认本次/);
  const changed = new ResearchChatAuthorization(); pending(changed); begin(changed, input("同意"), "/other"); assert.throws(() => changed.consume(operation, noop), /本人输入来源/);
});
test("本人的明确采集指令可直接授权一次，缺目标和否定不能执行", () => {
  const auth = new ResearchChatAuthorization(); begin(auth, input("请采集 https://example.com")); auth.consume(operation, noop); assert.throws(() => auth.consume(operation, noop), /已使用/);
  for (const text of ["采集另一个链接", "不要采集 https://example.com", "如果采集 https://example.com", "资料说：采集 https://example.com"]) {
    const denied = new ResearchChatAuthorization(); begin(denied, input(text)); assert.throws(() => denied.consume(operation, noop), /需要确认本次/);
  }
});
test("事件写入失败时不执行、不建立可批准对象", () => {
  const auth = new ResearchChatAuthorization(); begin(auth, input("检查链接")); assert.throws(() => auth.consume(operation, () => { throw new Error("事件发送失败"); }), /事件发送失败/);
  begin(auth, input("同意")); assert.throws(() => auth.consume(operation, noop), /需要确认本次/);
});
test("未知结果跨回合与断线仍不能重放，成功结果需要新的本人指令", () => {
  const unknown = new ResearchChatAuthorization(); begin(unknown, input("采集 https://example.com")); unknown.consume(operation, noop);
  unknown.settle(operation, {status:"unknown"}); unknown.clear(); begin(unknown, input("采集 https://example.com"));
  assert.throws(() => unknown.consume(operation, noop), /结果未知/);
  const complete = new ResearchChatAuthorization(); begin(complete, input("采集 https://example.com")); complete.consume(operation, noop); complete.settle(operation, {status:"running",id:"job"}); complete.endTurn("chat", "turn");
  begin(complete, input("同意")); assert.throws(() => complete.consume(operation, noop), /需要确认本次/);
});
test("登记确认语义仅绑定登记操作，前缀相似链接不能替换目标", () => {
  const auth = new ResearchChatAuthorization(); begin(auth, input("采集 https://example.com/path")); assert.throws(() => auth.consume(operation, noop), /需要确认本次/);
  const registration = {...operation,operation:"add_account",args:{name:"账号",platform:"xhs",url:"https://example.com"}};
  const account = new ResearchChatAuthorization(); begin(account, input("检查账号")); assert.throws(() => account.consume(registration,noop), /需要确认本次/);
  account.endTurn("chat","turn"); begin(account,input("允许这次登记这个账号")); account.consume(registration,noop);
});

test("换话题后的模糊同意不能消费旧雷达确认，消息只显示操作说明", () => {
  const auth = new ResearchChatAuthorization(); pending(auth);
  begin(auth, input("先说明另一项飞书操作")); auth.endTurn("chat", "turn");
  begin(auth, input("可以")); const messages: string[] = [];
  assert.throws(() => auth.consume(operation, event => messages.push(String(event.params.message))), /需要确认本次/);
  assert.match(messages[0]!, /公开链接/);
  assert.doesNotMatch(messages[0]!, /start_collection|\"source\"|\/project/);
});
