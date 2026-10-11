import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { WechatService, wechatWorkerEnvironment } from "./wechat-service.js";
import type { ConversationService } from "./conversation-service.js";

test("通信环境不继承其他客户端账号、运行目录或私有通信参数", () => {
  const env = wechatWorkerEnvironment("/isolated/wechat", { PATH: "/usr/bin", HOME: "/home/user", WECHAT_BRIDGE_HOME: "/other", WECHAT_MEDIA_LIMIT_MB: "99999",
    CLAUDE_CONFIG_DIR: "/other-client", CODEX_HOME: "/other-codex", TUYAN_SESSION_TOKEN: "fixture-private", TUYAN_WECHAT_DATA_DIR: "/wrong" });
  assert.deepEqual(env, { PATH: "/usr/bin", HOME: "/home/user", TUYAN_WECHAT_DATA_DIR: "/isolated/wechat", ELECTRON_RUN_AS_NODE: "1" });
});

test("独立通信进程仅在明确操作后启动，未绑定时不读原桥账号或发送网络消息", async () => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "tuyan-wechat-worker-")));
  let nativeCalls = 0;
  const conversations = { async readPage() { nativeCalls++; throw new Error("不应调用原生会话"); } } as unknown as ConversationService;
  const worker = process.env.TUYAN_WECHAT_TEST_WORKER ?? fileURLToPath(new URL("../../../server/src/wechat-worker.ts", import.meta.url));
  const service = new WechatService(root, conversations, worker);
  try {
    assert.equal(service.status().loggedIn, false);
    assert.deepEqual(await fs.readdir(root), []);
    const status = await service.refresh();
    assert.equal(status.loggedIn, false); assert.equal(status.connected, false); assert.equal(status.available, true);
    assert.equal(nativeCalls, 0);
    await assert.rejects(service.connect("owned"), /先扫码绑定/);
    assert.equal(nativeCalls, 0);
    assert.equal((await fs.stat(path.join(root, "wechat"))).mode & 0o777, 0o700);
    await assert.rejects(fs.stat(path.join(root, "wechat", "account.json")), /ENOENT/);
    assert.equal("senderId" in status, false);
    assert.equal("token" in status, false);
  } finally { service.dispose(); }
});
