import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { parseHTML } from "linkedom";
import { AgentGuideSettings, type AgentGuideSnapshot } from "./AgentGuideSettings.js";

const SAMPLE_SNAPSHOT: AgentGuideSnapshot = {
  platform: "macos",
  platformNote: "当前为 macOS 环境，全部 6 项业务能力均已内置",
  readyCount: 5,
  totalCount: 6,
  paths: {
    appBundle: "/Applications/工作台.app",
    executable: "/Applications/工作台.app/Contents/MacOS/workbench-desktop",
    resources: "/Applications/工作台.app/Contents/Resources",
    appData: "~/.config/content-workbench",
    bundledNode: "/Applications/工作台.app/Contents/Resources/wechat-runtime/bin/node",
    radarDataDir: "~/Documents/内容工作台/业务资料/选题监控",
  },
  mcpConfigJson: '{\n  "mcpServers": {\n    "workbench_baidu_netdisk": {}\n  }\n}',
  mcpConfigToml: '[mcp_servers.workbench_baidu_netdisk]\nenabled = true',
  doctor: [
    { id: "workbench-socket", label: "工作台运行状态", ok: true, detail: "工作台正在运行" },
    { id: "baidu-netdisk", label: "百度网盘授权", ok: true, detail: "已完成授权" },
    { id: "yizhuan-cli", label: "选题采集工具", ok: false, detail: "未检测到采集工具" },
  ],
  skills: [
    {
      id: "xiaohongshu-product-upload",
      name: "千帆商品上传",
      category: "商品与店铺",
      summary: "创建草稿与批量上传规格。",
      platformSupport: "支持 macOS / Windows",
      ready: true,
      readyLabel: "已就绪",
      missingHints: [],
      skillDir: "/Applications/工作台.app/Contents/Resources/product-workspace/skills/xiaohongshu-product-upload",
      skillFile: "/Applications/工作台.app/Contents/Resources/product-workspace/skills/xiaohongshu-product-upload/SKILL.md",
      verifyCommand: "python3 upload.py doctor",
      agentPrompt: "接入千帆商品上传指引",
      markdown: "# 千帆商品上传\n通用流程",
    },
    {
      id: "topic-radar",
      name: "选题监控",
      category: "运营数据",
      summary: "多赛道采集与本地检索。",
      platformSupport: "支持 macOS / Linux",
      ready: false,
      readyLabel: "待配置",
      missingHints: ["未检测到选题采集工具"],
      skillDir: "/Applications/工作台.app/Contents/Resources/agent-skills/topic-radar",
      skillFile: "/Applications/工作台.app/Contents/Resources/agent-skills/topic-radar/SKILL.md",
      verifyCommand: "python3 yizhuan_radar_sync.py doctor",
      agentPrompt: "接入选题监控指引",
      markdown: "# 选题监控\n通用流程",
    },
  ],
  masterPrompt: "完整 6 项能力接入指引",
};

test("AgentGuideSettings 渲染体检、复制接入指引、查看说明与打开目录，且不再包含导出分享包入口", async () => {
  const { window } = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
  const copied: string[] = [];
  Object.assign(globalThis, {
    React,
    window,
    document: window.document,
    HTMLElement: window.HTMLElement,
    Node: window.Node,
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: { userAgent: "node", clipboard: { writeText: async (text: string) => { copied.push(text); } } },
  });

  const { createRoot } = await import("react-dom/client");
  const revealed: unknown[] = [];
  let syncedCalls = 0;
  const client = {
    snapshot: async () => SAMPLE_SNAPSHOT,
    reveal: async (input: { kind: "skill"; skillId: string }) => {
      revealed.push(input);
      return { ok: true, path: "/tmp/opened" };
    },
    syncLocal: async () => {
      syncedCalls += 1;
      return {
        ok: true,
        syncedSkills: 6,
        mcpSynced: true,
        targets: ["/tmp/.codex/skills", "/tmp/.agents/skills"],
        message: "已同步 6 项内置能力至本机技能目录",
      };
    },
  };

  const host = window.document.getElementById("root")!;
  const root = createRoot(host);
  await act(async () => {
    root.render(React.createElement(AgentGuideSettings, { client }));
  });

  const text = host.textContent ?? "";
  assert.match(text, /5\/6 项能力已就绪/);
  assert.match(text, /百度网盘授权/);
  assert.match(text, /千帆商品上传/);
  assert.match(text, /选题监控/);
  assert.doesNotMatch(text, /导出脱敏分享包|脱敏|Claude Code|Codex|Cursor/);

  const buttons = [...host.querySelectorAll("button")];
  const syncBtn = buttons.find(b => b.textContent?.trim() === "同步到本机技能目录")!;
  await act(async () => { syncBtn.click(); });
  assert.equal(syncedCalls, 1);
  assert.match(host.textContent ?? "", /已同步 6 项内置能力至本机技能目录/);

  const copyMaster = buttons.find(b => b.textContent?.trim() === "复制接入指引")!;
  await act(async () => { copyMaster.click(); });
  assert.equal(copied[0], "完整 6 项能力接入指引");

  const viewBtn = [...host.querySelectorAll("button")].find(b => b.textContent === "查看说明")!;
  await act(async () => { viewBtn.click(); });
  const dialog = window.document.querySelector('[role="dialog"]')!;
  assert.ok(dialog);
  assert.match(dialog.textContent ?? "", /千帆商品上传/);
  assert.match(dialog.textContent ?? "", /快速校验命令/);
  assert.match(dialog.textContent ?? "", /# 千帆商品上传/);

  const openDirBtn = [...host.querySelectorAll("button")].find(b => b.textContent === "打开目录")!;
  await act(async () => { openDirBtn.click(); });
  assert.deepEqual(revealed[0], { kind: "skill", skillId: "xiaohongshu-product-upload" });

  await act(async () => { root.unmount(); });
});
